/**
 * xlsx.js —— 零第三方依赖的 XLSX 生成器（qrpdf 云函数内部模块）
 *
 * 职责：把结构化工作表（含下拉数据验证）打包成标准 .xlsx（OOXML + ZIP store）。
 * 为什么自己写：qrpdf 既定架构是「零第三方依赖」，且 SheetJS 社区版写侧不保证
 *   输出 dataValidation；这里需要「导出即带下拉」以支撑全 Excel 闭环。
 *
 * 设计口径：
 *   1. 所有单元格写为 inlineStr 文本，保证 '01' / '02' 前导零不被数字类型吞掉；
 *   2. 下拉默认 errorStyle="stop"，可按校验项指定 warning / information（如允许手输新增）；
 *      校验项可给 list（内联字面量）或 formula（引用定义名 / INDIRECT 跨表联动）；
 *   3. 工作簿支持 definedNames（2026-12-28：两表版空表的清单与联动由定义名承载）；
 *   4. 仅用于生成模板/空表/清单，不读取用户上传文件（读侧在 datahub）。
 */
const zlib = require('zlib');

const CRC_TABLE = (function () {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function colName(n) {
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function safeSheetName(name, idx) {
  let s = String(name || ('Sheet' + (idx + 1))).replace(/[\\/?*[\]:]/g, '_').slice(0, 31);
  return s || ('Sheet' + (idx + 1));
}

function zipStore(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  files.forEach(function (f) {
    const name = Buffer.from(f.name, 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034B50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);   // UTF-8 文件名
    local.writeUInt16LE(0, 8);        // store
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014B50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += local.length + name.length + data.length;
  });
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054B50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat(chunks.concat([cdBuf, eocd]));
}

function sheetXml(sheet, idx) {
  const rows = Array.isArray(sheet.rows) ? sheet.rows : [];
  let maxCol = 1;
  rows.forEach(function (r) { if (Array.isArray(r) && r.length > maxCol) maxCol = r.length; });
  const dimension = 'A1:' + colName(maxCol) + Math.max(1, rows.length);
  const body = rows.map(function (r, ri) {
    const cells = (r || []).map(function (v, ci) {
      const ref = colName(ci + 1) + (ri + 1);
      if (v == null || v === '') return '';
      return '<c r="' + ref + '" t="inlineStr"><is><t xml:space="preserve">' + esc(v) + '</t></is></c>';
    }).join('');
    return '<row r="' + (ri + 1) + '">' + cells + '</row>';
  }).join('');
  const vs = (sheet.validations || []).map(function (v) {
    if (!v || !v.range) return '';
    const style = (v.errorStyle === 'warning' || v.errorStyle === 'information') ? v.errorStyle : 'stop';
    let formula = '';
    if (typeof v.formula === 'string' && v.formula.trim()) {
      formula = v.formula.trim();
    } else if (Array.isArray(v.list) && v.list.length) {
      formula = '"' + v.list.map(function (x) { return String(x).replace(/"/g, '""'); }).join(',').slice(0, 250) + '"';
    }
    if (!formula) return '';
    return '<dataValidation type="list" errorStyle="' + style + '" allowBlank="1" showErrorMessage="1" sqref="' +
      esc(v.range) + '"><formula1>' + esc(formula) + '</formula1></dataValidation>';
  }).filter(function (x) { return !!x; });
  let vxml = '';
  if (vs.length) vxml = '<dataValidations count="' + vs.length + '">' + vs.join('') + '</dataValidations>';
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<dimension ref="' + dimension + '"/>' +
    '<sheetViews><sheetView workbookViewId="0"/></sheetViews>' +
    '<sheetData>' + body + '</sheetData>' + vxml + '</worksheet>';
}

function buildXlsx(sheets, opts) {
  const list = Array.isArray(sheets) && sheets.length ? sheets : [{ name: 'Sheet1', rows: [] }];
  const names = list.map(function (s, i) { return safeSheetName(s && s.name, i); });
  const dns = (opts && Array.isArray(opts.definedNames) ? opts.definedNames : []).filter(function (d) {
    return d && d.name && typeof d.value === 'string' && d.value;
  });
  const files = [];
  files.push({
    name: '[Content_Types].xml',
    data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      list.map(function (_, i) {
        return '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>';
      }).join('') + '</Types>'
  });
  files.push({
    name: '_rels/.rels',
    data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>'
  });
  files.push({
    name: 'xl/workbook.xml',
    data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
      names.map(function (n, i) {
        return '<sheet name="' + esc(n) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>';
      }).join('') + '</sheets>' +
      (dns.length ? '<definedNames>' + dns.map(function (d) {
        return '<definedName name="' + esc(d.name) + '">' + esc(d.value) + '</definedName>';
      }).join('') + '</definedNames>' : '') + '</workbook>'
  });
  files.push({
    name: 'xl/_rels/workbook.xml.rels',
    data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      names.map(function (_, i) {
        return '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>';
      }).join('') + '</Relationships>'
  });
  list.forEach(function (s, i) { files.push({ name: 'xl/worksheets/sheet' + (i + 1) + '.xml', data: sheetXml(s, i) }); });
  return zipStore(files);
}

module.exports = { buildXlsx: buildXlsx };
