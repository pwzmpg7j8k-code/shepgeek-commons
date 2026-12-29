/* 类别属性附表云端解析（datahub 独立部署单元，不能 require 主包 utils）
   与 utils/attr-schema.js 的列顺序、枚举、校验规则保持逐项一致；
   仅做「只补空字段」的存量回填与新增点位属性写入，不覆盖已有值、不改编号。 */
'use strict';

const FIRE_SHEET_NAME = '消防规格与台账';
const FIRE_HEADERS = [
  '点位编号', '二维码编号', '类别', '干粉35KG', '干粉4KG', '水基3KG', '水枪',
  '钢印号/器身编号', '生产日期', '上次换药/检验', '下次应检', '压力表指针',
  '瓶体与喷管', '保险销与铅封', '被遮挡圈占', '核对结论', '照片序号', '备注'
];
const FIRE_ENUMS = {
  '类别': ['消火栓', '灭火器', '水炮控制面板'],
  '压力表指针': ['正常', '黄区', '红区', '无压力表'],
  '瓶体与喷管': ['正常', '轻微锈蚀', '明显锈蚀', '喷管龟裂', '缺失'],
  '保险销与铅封': ['正常', '铅封断', '保险销缺失'],
  '被遮挡圈占': ['否', '是'],
  '核对结论': ['相符', '数量不符', '缺件', '已失效超期', '需维修', '未找到', '待补录']
};
const SPEC_COLS = { '干粉35KG': 'g35', '干粉4KG': 'g4', '水基3KG': 'w3', '水枪': 'gun' };
const ATTR_COLS = {
  '钢印号/器身编号': 'stamp', '生产日期': 'prod', '上次换药/检验': 'lastCheck',
  '下次应检': 'nextDue', '压力表指针': 'pressure', '瓶体与喷管': 'body',
  '保险销与铅封': 'seal', '被遮挡圈占': 'blocked', '核对结论': 'conclusion',
  '照片序号': 'photo', '备注': 'remark'
};
const KNOWN_SHEETS = [FIRE_SHEET_NAME];

function parseAttach(attach) {
  const out = { patches: {}, errors: [], sheet: '' };
  if (!attach || typeof attach !== 'object') return out;
  const sheet = String(attach.sheet || '').trim();
  if (KNOWN_SHEETS.indexOf(sheet) < 0) {
    out.errors.push('未知属性附表「' + sheet + '」，已拒绝');
    return out;
  }
  out.sheet = sheet;
  const rows = Array.isArray(attach.rows) ? attach.rows : [];
  if (!rows.length) return out;
  const head = (rows[0] || []).map(function (c) { return String(c == null ? '' : c).trim(); });
  const map = {};
  FIRE_HEADERS.forEach(function (h) { map[h] = head.indexOf(h); });
  const missing = FIRE_HEADERS.filter(function (h) { return map[h] < 0; });
  if (missing.length) {
    out.errors.push('附表缺少列：' + missing.join('、'));
    return out;
  }
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const get = function (h) { return String(r[map[h]] == null ? '' : r[map[h]]).trim(); };
    const code = get('二维码编号').toUpperCase();
    if (!code) continue;                       // 预留空行，跳过
    const cat = get('类别');
    if (FIRE_ENUMS['类别'].indexOf(cat) < 0) {
      out.errors.push('附表第' + (i + 1) + '行类别「' + cat + '」不在消防三类内');
      continue;
    }
    const std = cat === '消火栓' ? '402' : (cat === '灭火器' ? '403' : '406');
    const spec = {}, patch = { code: code, std: std, pn: get('点位编号'), spec: spec };
    let bad = false;
    Object.keys(SPEC_COLS).forEach(function (h) {
      const raw = get(h), k = SPEC_COLS[h];
      if (std === '402') {
        if (h === '水枪') {
          if (raw !== '' && raw !== '1') { out.errors.push('附表第' + (i + 1) + '行消火栓水枪须为 1'); bad = true; }
          else if (raw === '1') spec.gun = 1;
        } else if (raw !== '') { out.errors.push('附表第' + (i + 1) + '行消火栓不得填灭火器规格列「' + h + '」'); bad = true; }
      } else if (std === '403') {
        if (h === '水枪') {
          if (raw !== '') { out.errors.push('附表第' + (i + 1) + '行灭火器不得填水枪列'); bad = true; }
        } else if (raw !== '') {
          if (!/^\d+$/.test(raw)) { out.errors.push('附表第' + (i + 1) + '行「' + h + '」须填非负整数'); bad = true; }
          else spec[k] = Number(raw);
        }
      } else if (raw !== '') {
        out.errors.push('附表第' + (i + 1) + '行水炮控制面板规格四列须留空'); bad = true;
      }
    });
    Object.keys(FIRE_ENUMS).forEach(function (h) {
      if (h === '类别') return;
      const raw = get(h);
      if (raw && FIRE_ENUMS[h].indexOf(raw) < 0) {
        out.errors.push('附表第' + (i + 1) + '行「' + h + '」取值不在下拉枚举内'); bad = true;
      }
    });
    if (bad) continue;
    Object.keys(ATTR_COLS).forEach(function (h) { patch[ATTR_COLS[h]] = get(h); });
    out.patches[code] = patch;
  }
  return out;
}

/* 只补空字段：spec 各键与台账字段在旧点位为空时才写，已有值一律保留 */
function mergePatch(point, patch) {
  const next = Object.assign({}, point || {});
  let filled = false;
  const spec = Object.assign({}, (next && next.spec) || {});
  Object.keys(patch.spec || {}).forEach(function (k) {
    const v = patch.spec[k];
    if ((spec[k] == null || spec[k] === '') && v != null && v !== '') { spec[k] = v; filled = true; }
  });
  if (filled) { next.spec = spec; }
  Object.keys(ATTR_COLS).forEach(function (h) {
    const k = ATTR_COLS[h], v = patch[k];
    if (v && (next[k] == null || next[k] === '')) { next[k] = v; filled = true; }
  });
  return { point: next, filled: filled };
}

module.exports = {
  FIRE_SHEET_NAME: FIRE_SHEET_NAME,
  FIRE_HEADERS: FIRE_HEADERS,
  FIRE_ENUMS: FIRE_ENUMS,
  KNOWN_SHEETS: KNOWN_SHEETS,
  parseAttach: parseAttach,
  mergePatch: mergePatch
};
