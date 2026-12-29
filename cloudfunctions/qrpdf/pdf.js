/* 纯 JS PDF 生成器（零 npm 依赖）——点位二维码标牌 / A4 多页 / 矢量二维码。
   中文用 PDF 预定义 CJK 字体 STSong-Light（Adobe-GB1，UniGB-UCS2-H），不嵌入字体文件，
   微信 openDocument、浏览器、打印店均可用；二维码用矢量矩形绘制，放大不糊。
   本文件只被 qrpdf 云函数在服务端调用，不依赖小程序环境。
   版式对齐现场实体标牌（2026-12-17 初版，2026-12-22 按 07_办公区_8枚.html 全量统一）：
   深蓝顶带「湖北汽车运输有限公司蔡甸分公司」+编号+码区+「<区域名> <点位短名>」+红底带；
   A4 页边距 13.5/15mm，180×270mm 内 2×2 紧贴，单枚 90×135mm。
   2026-12-22 字号整体 +2pt；标牌可见文字中的 - / . / · 一律以空格替代（二维码编码仍用原始 code）。 */
(function () {
  var PAGE_W = 595.28, PAGE_H = 841.89; // A4 纵向，单位 pt

  // 二维码生成：统一走工程 qrcode.js（优先取 277 枚实体标牌权威矩阵表，表外编号算法兜底）。
  function qrFor(code) {
    var r = require('./qrcode.js').generate(code);
    return { size: r.size, modules: r.modules };
  }

  // 把字符串编码成 PDF hex string（UCS-2 BE）。hex 串全是 ASCII，天然规避括号/反斜杠转义。
  function hexUcs2(s) {
    s = String(s == null ? '' : s);
    var out = '';
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i) & 0xFFFF;
      out += ('0000' + c.toString(16)).slice(-4).toUpperCase();
    }
    return '<' + out + '>';
  }
  // STSong-Light 默认字宽：ASCII 半角 0.5em，其余 1em。用于文字居中估算。
  function textWidth(s, size) {
    s = String(s == null ? '' : s);
    var w = 0;
    for (var i = 0; i < s.length; i++) w += (s.charCodeAt(i) < 128 ? 0.5 : 1);
    return w * size;
  }
  function n(v) { return Math.round(v * 100) / 100; }

  function PdfDoc() {
    this.objs = []; // { id, body: string|Buffer }
  }
  PdfDoc.prototype.add = function (body) {
    var id = this.objs.length + 1;
    this.objs.push({ id: id, body: body == null ? '' : body });
    return id;
  };
  PdfDoc.prototype.set = function (id, body) { this.objs[id - 1].body = body; };
  PdfDoc.prototype.build = function () {
    var chunks = [], pos = 0, offsets = [0];
    function push(buf) { chunks.push(buf); pos += buf.length; }
    push(Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'binary'));
    this.objs.forEach(function (o) {
      offsets[o.id] = pos;
      push(Buffer.from(o.id + ' 0 obj\n', 'ascii'));
      push(Buffer.isBuffer(o.body) ? o.body : Buffer.from(o.body, 'latin1'));
      push(Buffer.from('\nendobj\n', 'ascii'));
    });
    var xrefPos = pos;
    var xref = 'xref\n0 ' + (this.objs.length + 1) + '\n';
    xref += '0000000000 65535 f \n';
    for (var i = 1; i <= this.objs.length; i++) {
      xref += ('0000000000' + offsets[i]).slice(-10) + ' 00000 n \n';
    }
    xref += 'trailer\n<< /Size ' + (this.objs.length + 1) + ' /Root 1 0 R >>\n';
    xref += 'startxref\n' + xrefPos + '\n%%EOF\n';
    push(Buffer.from(xref, 'ascii'));
    return Buffer.concat(chunks);
  };

  // 现场实体标牌版式（2026-12-11 定稿 HTML 口径）：A4 页边距 15 / 13.5mm，
  // 180×270mm 内 2×2 紧贴，单枚 90×135mm，顶带与底带各 11mm。
  var LBL_W = 255.12, LBL_H = 382.68;   // 90mm / 135mm，单位 pt
  var MARGIN_X = 42.52, MARGIN_Y = 38.27; // 15mm / 13.5mm，单位 pt
  var BAND_H = 31.18;                    // 11mm
  var C_NAVY = '0.063 0.251 0.565';      // #104090 深蓝顶带
  var C_RED  = '0.784 0.094 0.114';      // #c8161d 红底带
  var C_CODE = '0.063 0.251 0.565';      // 编号蓝
  var C_NAME = '0.353 0.392 0.447';      // #5a6472 名称灰
  // 字号（2026-12-22 全体 +2pt）：顶带 13→15、编号 13→15、名称 12→14、底带 10→12
  var FS_BAND = 15, FS_CODE = 15, FS_NAME = 14, FS_BOT = 12;

  // 区位码 → 区域名：与 12 月 11 日 8 个分库 HTML 一一对应，并由云端 277 点位全量核对。
  // 2026-12-22 11:34 用户最终口径：顶带用工商全称（由服务端 parkId 映射），不附加区域名；
  // 名称行保留区域前缀「<区域名> <点位短名>」，标点一律以空格替代，便于现场区分同园区不同库区。
  // 表外编号（新增园区/非 CD-01..08）顶带回落 opt.bandText，名称不重复加前缀。
  var AREA_BY_SEQ = {
    '01': '1号库', '02': '2号库', '03': '3号库', '04': '4号库', '05': '5号库',
    '06': '门房', '07': '办公区', '08': '车棚'
  };
  var BRAND_SHORT = '湖北汽车运输有限公司蔡甸分公司';
  function areaOf(code) {
    var parts = String(code || '').split('-');
    return AREA_BY_SEQ[parts[1]] || '';
  }
  function bandOf(code, fallback) {
    return fallback || BRAND_SHORT;
  }
  function nameOf(code, name) {
    var a = areaOf(code);
    var s = String(name == null ? '' : name).trim();
    if (!a) return s;
    var p = a + ' ';
    return s.indexOf(p) === 0 ? s : (s ? p + s : a);
  }
  // 标牌可见文字：- / . / · / 全角点一律删掉换成空格，并合并连续空格。
  // 仅作用于印刷文字，绝不改二维码编码原文（code 仍为 CD-07-O-403-01）。
  function displayText(s) {
    return String(s == null ? '' : s).replace(/[\s\-.·．]+/g, ' ').trim();
  }

  // 严格居中排版：逐字符按固定步进单独定位（汉字 1em、ASCII 0.5em，与 STSong-Light 宽度一致），
  // 避免不同 PDF 阅读器替换字体后整串宽度估算偏差导致文字偏左/偏右。
  function centeredText(c, s, cx, width, y, size, color) {
    var text = String(s == null ? '' : s);
    if (!text) return;
    var total = 0, i, ch, adv;
    for (i = 0; i < text.length; i++) {
      total += (text.charCodeAt(i) < 128 ? 0.5 : 1) * size;
    }
    var x = cx + (width - total) / 2;
    c.push(color + ' rg');
    for (i = 0; i < text.length; i++) {
      ch = text.charAt(i);
      adv = (ch.charCodeAt(0) < 128 ? 0.5 : 1) * size;
      if (ch !== ' ') c.push('BT /F1 ' + size + ' Tf ' + n(x) + ' ' + n(y) + ' Td ' + hexUcs2(ch) + ' Tj ET');
      x += adv;
    }
  }

  // 生成一页的内容流指令
  function pageCommands(rows, opt, pageNo, totalPages) {
    var c = [];
    var cols = opt.cols || 2, rowCount = opt.rows || 2;

    rows.forEach(function (r, idx) {
      var col = idx % cols, row = Math.floor(idx / rowCount);
      // 卡片左下角（PDF 坐标左下原点）；紧贴排布，无卡片间隙
      var cx = MARGIN_X + col * LBL_W;
      var cy = PAGE_H - MARGIN_Y - (row + 1) * LBL_H;

      var code = String(r.code || '').trim();
      var name = nameOf(code, r.name);
      var bandTop = cy + LBL_H - BAND_H;   // 顶带下沿 y

      // 外框（0.2mm 细灰边，对齐 HTML .label）
      c.push('0.886 0.902 0.925 RG 0.57 w');
      c.push(n(cx) + ' ' + n(cy) + ' ' + n(LBL_W) + ' ' + n(LBL_H) + ' re S');
      // 白色底
      c.push('1 1 1 rg');
      c.push(n(cx) + ' ' + n(cy) + ' ' + n(LBL_W) + ' ' + n(LBL_H) + ' re f');

      // 顶带（深蓝） + 下沿 0.5mm 红线
      c.push(C_NAVY + ' rg');
      c.push(n(cx) + ' ' + n(bandTop) + ' ' + n(LBL_W) + ' ' + n(BAND_H) + ' re f');
      c.push(C_RED + ' rg');
      c.push(n(cx) + ' ' + n(bandTop) + ' ' + n(LBL_W) + ' ' + n(1.42) + ' re f');
      // 顶带文字：只保留单位名称（由服务端 parkId 映射），不附加区域名
      var bandText = displayText(bandOf(code, opt.bandText));
      centeredText(c, bandText, cx, LBL_W, bandTop + 9, FS_BAND, '1 1 1');

      // 二维码：工程 qrcode.js（优先 277 枚权威矩阵表），quiet=4 格（viewBox 29），88×88mm
      var qr = qrFor(code);
      var quiet = 4;
      var totalMod = qr.size + quiet * 2;
      var qrArea = 249.45;                 // 88mm
      var cell = qrArea / totalMod;
      var side = cell * totalMod;
      var qx = cx + (LBL_W - side) / 2;
      var qy = cy + 66.1;                  // 对齐 HTML .qrbox 下沿（距卡片底 23.32mm）
      // 白底
      c.push('1 1 1 rg');
      c.push(n(qx - 2) + ' ' + n(qy - 2) + ' ' + n(side + 4) + ' ' + n(side + 4) + ' re f');
      c.push('0 0 0 rg');
      for (var y = 0; y < qr.size; y++) {
        for (var x = 0; x < qr.size; x++) {
          if (qr.modules[y][x]) {
            var bx = n(qx + (x + quiet) * cell);
            var by = n(qy + (qr.size - 1 - y + quiet) * cell);
            c.push(bx + ' ' + by + ' ' + n(cell) + ' ' + n(cell) + ' re f');
          }
        }
      }

      // 编号（点位码显示为空格分隔，蓝色 15pt，位于顶带与二维码之间；二维码仍编码原始 code）
      centeredText(c, displayText(code), cx, LBL_W, cy + 330.2, FS_CODE, C_CODE);
      // 名称（灰色 14pt，紧贴二维码下方；超宽截断）
      var nm = displayText(name), nfs = FS_NAME, maxW = LBL_W - 20;
      while (nm.length && textWidth(nm, nfs) > maxW) nm = nm.slice(0, -1);
      centeredText(c, nm, cx, LBL_W, cy + 59.5, nfs, C_NAME);

      // 底带（红） + 固定文字
      c.push(C_RED + ' rg');
      c.push(n(cx) + ' ' + n(cy) + ' ' + n(LBL_W) + ' ' + n(BAND_H) + ' re f');
      centeredText(c, displayText('微信扫码 · 开始点检'), cx, LBL_W, cy + 9, FS_BOT, '1 1 1');
    });
    return c.join('\n');
  }

  /* 生成 PDF Buffer。
     rows: [{ code, name }]，code 必填且为有效点位码。
     opt: { bandText(顶带文字，缺省按编号前缀推断), date, perPage(默认4，须=cols*rows), cols, rows, total } */
  function generate(rows, opt) {
    rows = rows || [];
    if (!rows.length) throw new Error('没有可生成二维码的点位');
    opt = opt || {};
    var cols = opt.cols || 2, rowN = opt.rows || 2;   // A4 每页 2×2=4 张，紧贴排布对齐现场版式
    var perPage = cols * rowN;
    opt.cols = cols; opt.rows = rowN;
    opt.total = rows.length;
    opt.date = opt.date || new Date().toISOString().slice(0, 10);

    var pages = [];
    for (var i = 0; i < rows.length; i += perPage) pages.push(rows.slice(i, i + perPage));

    var doc = new PdfDoc();
    var catalogId = doc.add('');
    var pagesId = doc.add('');
    var fontId = doc.add('');
    var cidId = doc.add('');
    doc.set(catalogId, '<< /Type /Catalog /Pages ' + pagesId + ' 0 R >>');
    doc.set(fontId, '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [' + cidId + ' 0 R] >>');
    doc.set(cidId, '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /DW 1000 >>');

    var kids = [];
    pages.forEach(function (pr, pi) {
      var content = pageCommands(pr, opt, pi + 1, pages.length);
      var len = Buffer.byteLength(content, 'latin1');
      var contentId = doc.add('<< /Length ' + len + ' >>\nstream\n' + content + '\nendstream');
      var pageId = doc.add('<< /Type /Page /Parent ' + pagesId + ' 0 R /MediaBox [0 0 ' + PAGE_W + ' ' + PAGE_H + '] /Resources << /Font << /F1 ' + fontId + ' 0 R >> >> /Contents ' + contentId + ' 0 R >>');
      kids.push(pageId + ' 0 R');
    });
    doc.set(pagesId, '<< /Type /Pages /Kids [' + kids.join(' ') + '] /Count ' + kids.length + ' >>');
    return doc.build();
  }

  module.exports = {
    generate: generate, PAGE_W: PAGE_W, PAGE_H: PAGE_H,
    areaOf: areaOf, bandOf: bandOf, nameOf: nameOf, displayText: displayText,
    centeredText: centeredText, FS: { band: FS_BAND, code: FS_CODE, name: FS_NAME, bot: FS_BOT },
    MARGIN_X: MARGIN_X, MARGIN_Y: MARGIN_Y
  };
})();
