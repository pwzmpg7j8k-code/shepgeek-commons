/**
 * tools/selftest.js —— 工程自检入口（Node 环境，零副作用）
 *
 * 用途：README 第八节 8.2 第 4 项的「预提交检查」一条命令跑完。
 *   node tools/selftest.js
 *
 * 检查项（对应 8.2-4）：
 *   1. 所有 JS 文件语法（node --check）
 *   2. 所有 JSON 文件可解析
 *   3. app.json 列出的页面四件套（js/json/wxml/wxss）齐全
 *   4. 页面跳转路径能在 app.json 或实际页面中找到
 *   5. 云函数 package.json 与入口文件完整
 *   6. store.selfTest 反例断言全通过（当前 24/24）
 *
 * 安全：全程只读文件 + 内存沙箱，不写磁盘、不碰云端、不触发演示落盘。
 * 退出码：全部通过 0；任一项失败 1（便于接 CI / git hook）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const results = [];
function group(name) { const g = { name, items: [] }; results.push(g); return g; }
function add(g, label, ok, detail) { g.items.push({ label, ok: !!ok, detail: detail || '' }); }

function walk(dir, exts, out) {
  out = out || [];
  fs.readdirSync(dir, { withFileTypes: true }).forEach(function (e) {
    if (e.name === '.git' || e.name === 'node_modules' || e.name === 'miniprogram_npm') return;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, exts, out);
    else if (exts.some(function (x) { return e.name.endsWith(x); })) out.push(p);
  });
  return out;
}
function rel(p) { return path.relative(ROOT, p).replace(/\\/g, '/'); }

/* 1. JS 语法 */
(function () {
  const g = group('JS 语法检查');
  const files = walk(ROOT, ['.js']);
  let bad = [];
  files.forEach(function (f) {
    try { cp.execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); }
    catch (e) { bad.push(rel(f) + ' → ' + String((e.stderr || e.message || e)).split('\n')[0]); }
  });
  add(g, files.length + ' 个 JS 文件通过 node --check', bad.length === 0, bad.join('\n'));
})();

/* 2. JSON 解析 */
(function () {
  const g = group('JSON 解析检查');
  const files = walk(ROOT, ['.json']);
  let bad = [];
  files.forEach(function (f) {
    try { JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); }
    catch (e) { bad.push(rel(f) + ' → ' + e.message); }
  });
  add(g, files.length + ' 个 JSON 文件可解析', bad.length === 0, bad.join('\n'));
})();

/* 3. 页面四件套 */
const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8').replace(/^\uFEFF/, ''));
(function () {
  const g = group('页面四件套');
  let bad = [];
  app.pages.forEach(function (p) {
    ['js', 'json', 'wxml', 'wxss'].forEach(function (ext) {
      if (!fs.existsSync(path.join(ROOT, p + '.' + ext))) bad.push(p + '.' + ext);
    });
  });
  add(g, app.pages.length + ' 个页面 js/json/wxml/wxss 齐全', bad.length === 0, bad.join('\n'));
})();

/* 4. 页面跳转路径 */
(function () {
  const g = group('页面跳转路径');
  const declared = new Set(app.pages.map(function (p) { return '/' + p; }));
  const wxmls = walk(ROOT, ['.wxml']);
  const jsFiles = walk(ROOT, ['.js']);
  const refs = new Map();   // 跳转目标 → 来源文件（便于报错定位）
  const re = /['"](\/?pages\/[a-zA-Z0-9/_-]+)['"]/g;
  [].concat(wxmls, jsFiles).forEach(function (f) {
    const txt = fs.readFileSync(f, 'utf8');
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(txt)) !== null) {
      if (!refs.has(m[1])) refs.set(m[1], rel(f));
    }
  });
  let bad = [];
  refs.forEach(function (src, r) {
    const target = r.charAt(0) === '/' ? r : '/' + r;
    if (!declared.has(target) && !declared.has(r)) bad.push(src + ' → ' + r);
  });
  add(g, refs.size + ' 处页面路径引用均在 app.json 内声明', bad.length === 0, bad.join('\n'));
})();

/* 5. 云函数完整性 */
(function () {
  const g = group('云函数完整性');
  const base = path.join(ROOT, 'cloudfunctions');
  const dirs = fs.readdirSync(base, { withFileTypes: true })
    .filter(function (e) { return e.isDirectory(); }).map(function (e) { return e.name; });
  let bad = [];
  dirs.forEach(function (d) {
    const pkg = path.join(base, d, 'package.json');
    const entry = path.join(base, d, 'index.js');
    if (!fs.existsSync(pkg)) bad.push(d + '/package.json 缺失');
    if (!fs.existsSync(entry)) bad.push(d + '/index.js 缺失');
    else {
      try {
        const p = JSON.parse(fs.readFileSync(pkg, 'utf8'));
        const main = p.main || 'index.js';
        if (!fs.existsSync(path.join(base, d, main))) bad.push(d + '/' + main + ' (main) 缺失');
      } catch (e) { bad.push(d + '/package.json 解析失败: ' + e.message); }
    }
  });
  add(g, dirs.length + ' 个云函数入口与 package.json 完整', bad.length === 0, bad.join('\n'));
})();

/* 6. store 反例断言 */
(function () {
  const g = group('业务规则反例断言');
  let r;
  try { r = require('../utils/store.js').selfTest(); }
  catch (e) { add(g, 'selfTest 执行', false, e.stack || String(e)); return; }
  const pass = r.filter(function (x) { return x.pass; }).length;
  add(g, pass + '/' + r.length + ' 条断言通过', pass === r.length && r.length === 25,
    r.filter(function (x) { return !x.pass; }).map(function (x) { return x.t + ' → ' + x.note; }).join('\n'));
})();

/* 7. 现场点位工具 + 二维码生成（2026-12-16 新增） */
(function () {
  const g = group('现场点位工具与二维码');
  let tool, qrcode;
  try { tool = require('../utils/point-tool.js'); qrcode = require('../utils/qrcode.js'); }
  catch (e) { add(g, '模块加载', false, e.stack || String(e)); return; }
  const ok = [];
  ok.push(['编号生成+补零', tool.buildCode({ park: 'cd', building: '02', zone: 'a', cat: '402', serial: '7' }) === 'CD-02-A-402-07']);
  ok.push(['类别非法拦截', tool.buildCode({ park: 'CD', building: '01', zone: 'A', cat: '999', serial: '1' }) === '']);
  ok.push(['流水分组累加', tool.suggestSerial(['CD-01-A-402-01', 'CD-01-A-402-05'], { park: 'CD', building: '01', zone: 'A', cat: '402' }) === 6]);
  ok.push(['查重忽略大小写', tool.exists('cd-02-a-402-01', ['CD-02-A-402-01']) === true]);
  const csv = tool.toCSV([{ park: 'CD', building: '02', zone: 'A', cat: '402', catName: '消火栓', code: 'CD-02-A-402-01', name: '消火栓A01' }]);
  ok.push(['CSV BOM+中文表头', csv.charCodeAt(0) === 0xFEFF && csv.indexOf('点位编号') >= 0]);
  // 批量表格解析：Excel 制表符整批 + 序号自动流水
  const bat = tool.parseTable('02\tA\t消火栓\t1号栓\n02\tA\t消火栓\t\n02\tA\t灭火器\t', { park: 'CD' });
  ok.push(['批量Excel解析+流水', bat.rows.length === 3 && bat.rows[0].code === 'CD-02-A-402-01' && bat.rows[1].code === 'CD-02-A-402-02' && bat.rows[2].code === 'CD-02-A-403-01']);
  // CSV 表头乱序 + 类别错别字自动修订（消防栓→消火栓）
  const bat2 = tool.parseTable('序号,名称,类别,建筑,分区\n,水炮,消防栓,03,A', { park: 'CD' });
  ok.push(['CSV表头乱序+错别字修订', bat2.rows.length === 1 && bat2.rows[0].code === 'CD-03-A-402-01']);
  // 不认识的类别被标出并跳过
  const bat3 = tool.parseTable('01\tA\t999\t未知类别', { park: 'CD' });
  ok.push(['未知类别标错跳过', bat3.rows.length === 0 && bat3.errors.length === 1]);
  // 二维码：功能图形 + 多向量可解码结构（定长矩阵 + 定位图形）
  let qrOk = true;
  try {
    ['HELLO WORLD', 'CD-02-A-402-002', 'TR-M-001', '现场调试A01'].forEach(function (t) {
      const r = qrcode.generate(t);
      if (r.size !== r.version * 4 + 17 || r.modules.length !== r.size) qrOk = false;
      const p = [[1,1,1,1,1,1,1],[1,0,0,0,0,0,1],[1,0,1,1,1,0,1],[1,0,1,1,1,0,1],[1,0,1,1,1,0,1],[1,0,0,0,0,0,1],[1,1,1,1,1,1,1]];
      for (let y = 0; y < 7 && qrOk; y++) for (let x = 0; x < 7; x++) if ((!!r.modules[y][x]) !== !!p[y][x]) { qrOk = false; break; }
    });
  } catch (e) { qrOk = false; }
  ok.push(['二维码多向量结构', qrOk]);
  const pass = ok.filter(function (x) { return x[1]; }).length;
  add(g, pass + '/' + ok.length + ' 条断言通过', pass === ok.length,
    ok.filter(function (x) { return !x[1]; }).map(function (x) { return x[0]; }).join('\n'));
})();

/* 8. 云端出码出表（qrpdf 云函数，2026-12-16 新增）—— 纯内存，不调云端 */
(function () {
  const g = group('云端出码出表 qrpdf');
  let pdf, fnDir;
  try {
    fnDir = path.join(ROOT, 'cloudfunctions', 'qrpdf');
    pdf = require(path.join(fnDir, 'pdf.js'));
  } catch (e) { add(g, '模块加载', false, e.stack || String(e)); return; }
  const ok = [];
  const code = 'CD-02-A-402-002';
  const buf = pdf.generate([{ code: code, name: '消火栓 1号库 A区（中文）' }], { title: '点位二维码标牌' });
  const s = buf.toString('latin1');
  // PDF 骨架：头/尾/xref/中文字体/A4 页面
  ok.push(['PDF 头尾+xref', buf.slice(0, 8).toString('latin1') === '%PDF-1.4' && s.indexOf('%%EOF') >= 0 && s.indexOf('startxref') >= 0]);
  ok.push(['中文字体+CJK编码', s.indexOf('/STSong-Light') >= 0 && s.indexOf('/UniGB-UCS2-H') >= 0]);
  ok.push(['A4页面尺寸', s.indexOf('595.28 841.89') >= 0]);
  // 从内容流反推第一张标牌的二维码：抽取 "x y w h re f" 方块，分辨黑块(小正方形)后按 y 翻转还原，逐点比对。
  // 版式对齐现场后每页 2×2=4 张、quiet=4、cell 随版本动态，故从黑块自身推断 cell 与原点。
  try {
    const qr = require(path.join(fnDir, 'qrcode.js')).generate(code); // 统一走工程算法出码
    const rects = [];
    const re = /([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) re f/g;
    let m;
    while ((m = re.exec(s)) !== null) rects.push({ x: +m[1], y: +m[2], w: +m[3], h: +m[4] });
    // 黑块=宽高相等的小方块（顶带/底带/衬底是长矩形，排除）
    const blacks = rects.filter(function (r) { return Math.abs(r.w - r.h) < 0.05 && r.w < 20; });
    const cell = blacks.length ? blacks[0].w : 0;
    const xs = Array.from(new Set(blacks.map(function (r) { return r.x; }))).sort(function (a, b) { return a - b; });
    const ys = Array.from(new Set(blacks.map(function (r) { return r.y; }))).sort(function (a, b) { return b - a; });
    const x0 = xs[0], y0 = ys[0];
    let match = cell > 0 && ys.length === qr.size && xs.length === qr.size
      && blacks.length === qr.modules.flat().filter(Boolean).length;
    if (match) {
      for (let y = 0; y < qr.size && match; y++) {
        const want = [];
        for (let x = 0; x < qr.size; x++) if (qr.modules[y][x]) want.push(x);
        const got = blacks.filter(function (r) { return Math.abs(r.y - (y0 - y * cell)) < 0.05; })
          .map(function (r) { return Math.round((r.x - x0) / cell); })
          .filter(function (x) { return x >= 0 && x < qr.size; })
          .sort(function (a, b) { return a - b; });
        if (got.join(',') !== want.join(',')) match = false;
      }
    }
    ok.push(['矢量二维码逐点还原', match]);
  } catch (e) { ok.push(['矢量二维码逐点还原', false, String(e && e.message)]); }
  // 出码算法定标（2026-12-17）：Q 级 + 字母数字模式 + 版本1(21×21)，与现场老标牌同参数。
  // 不再有硬编码老码图查表；新增编号直接由算法生成，无需改代码、无需重部署云函数。
  try {
    const qrMod = require(path.join(fnDir, 'qrcode.js'));
    const seed = require(path.join(ROOT, 'utils', 'fire-points-seed.js'));
    // 权威编号来源：点位种子库
    const codes = [];
    seed.buildFireAreas().forEach(function (p) {
      (p.points || []).forEach(function (pt) { if (pt.c) codes.push(pt.c); });
    });
    ok.push(['点位种子库277条编号', codes.length === 277 && new Set(codes).size === 277]);

    // 逐条生成：版本1 / 21×21 / 定位图形正确 / 码字可解回原文
    let allV1 = true, allSize21 = true, allFinder = true, allDecode = true, badSample = '';
    const finder = [[1,1,1,1,1,1,1],[1,0,0,0,0,0,1],[1,0,1,1,1,0,1],[1,0,1,1,1,0,1],[1,0,1,1,1,0,1],[1,0,0,0,0,0,1],[1,1,1,1,1,1,1]];
    codes.forEach(function (c) {
      const r = qrMod.generate(c);
      if (r.version !== 1) { allV1 = false; badSample = badSample || c + '(v' + r.version + ')'; }
      if (r.size !== 21) { allSize21 = false; badSample = badSample || c + '(size' + r.size + ')'; }
      for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) {
        if (!!r.modules[y][x] !== !!finder[y][x]) { allFinder = false; }
      }
      // 自解码校验：读格式信息 → 反掩码 → 取码字 → 还原载荷（字母数字模式）
      const m = r.modules, n = r.size;
      function at(x, y) { return m[y][x]; }
      let bits = [];
      bits.push(at(8,0)?1:0);
      for (let i = 1; i <= 5; i++) bits.push(at(8,i)?1:0);
      bits.push(at(8,7)?1:0); bits.push(at(8,8)?1:0); bits.push(at(7,8)?1:0);
      for (let i = 9; i < 15; i++) bits.push(at(14-i,8)?1:0);
      let raw = 0;
      for (let i = 0; i < 15; i++) raw |= bits[i] << i;
      const fmt = ((raw ^ 0x5412) >> 10);
      const eccBits = (fmt >> 3) & 3, mask = fmt & 7;
      if (eccBits !== 3) { allDecode = false; badSample = badSample || c + '(ecc' + eccBits + ')'; }
      // 功能区标记
      const isf = [];
      for (let y = 0; y < n; y++) { isf.push(new Array(n).fill(false)); }
      function mark(x, y) { if (x >= 0 && x < n && y >= 0 && y < n) isf[y][x] = true; }
      for (let i = 0; i < n; i++) { mark(6,i); mark(i,6); }
      [[3,3],[n-4,3],[3,n-4]].forEach(function (fp) {
        for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) mark(fp[0]+dx, fp[1]+dy);
      });
      for (let i = 0; i < 6; i++) mark(8,i);
      mark(8,7); mark(8,8); mark(7,8);
      for (let i = 9; i < 15; i++) mark(14-i,8);
      for (let i = 0; i < 8; i++) mark(n-1-i,8);
      for (let i = 8; i < 15; i++) mark(8,n-15+i);
      mark(8,n-8);
      function maskAt(mk, x, y) {
        switch (mk) {
          case 0: return (x + y) % 2 === 0;
          case 1: return y % 2 === 0;
          case 2: return x % 3 === 0;
          case 3: return (x + y) % 3 === 0;
          case 4: return (Math.floor(x/3) + Math.floor(y/2)) % 2 === 0;
          case 5: return (x*y) % 2 + (x*y) % 3 === 0;
          case 6: return ((x*y) % 2 + (x*y) % 3) % 2 === 0;
          case 7: return ((x+y) % 2 + (x*y) % 3) % 2 === 0;
        }
        return false;
      }
      // 读码字（右下起两列交替）
      const dBits = [];
      let right = n - 1, upward = true;
      while (right >= 1) {
        if (right === 6) right = 5;
        for (let vert = 0; vert < n; vert++) {
          const y = upward ? n - 1 - vert : vert;
          for (let j = 0; j < 2; j++) {
            const x = right - j;
            if (isf[y][x]) continue;
            let b = at(x,y) ? 1 : 0;
            if (maskAt(mask, x, y)) b ^= 1;
            dBits.push(b);
          }
        }
        right -= 2; upward = ! upward;
      }
      const codewords = [];
      for (let i = 0; i + 8 <= dBits.length; i += 8) {
        let v = 0;
        for (let j = 0; j < 8; j++) v = (v << 1) | dBits[i+j];
        codewords.push(v);
      }
      // 版本1 Q 级：1 块，13 个数据码字
      const data = codewords.slice(0, 13);
      const db = [];
      data.forEach(function (v) { for (let j = 7; j >= 0; j--) db.push((v >> j) & 1); });
      const mode = parseInt(db.slice(0,4).join(''), 2);
      const count = parseInt(db.slice(4,13).join(''), 2);
      const CS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
      let out = '', pos = 13;
      if (mode !== 2) { allDecode = false; badSample = badSample || c + '(mode' + mode + ')'; return; }
      while (out.length < count) {
        const v = parseInt(db.slice(pos, pos+11).join(''), 2); pos += 11;
        out += CS[Math.floor(v/45)] + CS[v % 45];
      }
      out = out.slice(0, count);
      if (out !== c) { allDecode = false; badSample = badSample || c + '(payload ' + out + ')'; }
    });
    ok.push(['全部277条版本1(21×21)', allV1 && allSize21]);
    ok.push(['全部277条定位图形正确', allFinder]);
    ok.push(['全部277条Q级+载荷自解码一致', allDecode]);
    // 2026-12-22 统一：277 枚已打印现场标牌矩阵优先取权威表，双端逐格一致
    const localQr = require(path.join(ROOT, 'utils', 'qrcode.js'));
    let sameAll = true;
    codes.forEach(function (c) {
      if (sameAll && JSON.stringify(qrMod.generate(c).modules) !== JSON.stringify(localQr.generate(c).modules)) sameAll = false;
    });
    ok.push(['277枚现场标牌码图双端逐格一致', sameAll]);
    ok.push(['现场标牌矩阵表与算法双端同源',
      fs.readFileSync(path.join(ROOT, 'utils', 'qr-legacy-277.js')).equals(fs.readFileSync(path.join(fnDir, 'qr-legacy-277.js')))
      && fs.readFileSync(path.join(ROOT, 'utils', 'qrcode.js')).equals(fs.readFileSync(path.join(fnDir, 'qrcode.js')))]);
  } catch (e) { ok.push(['出码算法定标自检', false, String(e && e.message)]); }
  // 云函数入口：未知 action 明确拒绝（不依赖云端 SDK 的调用路径）
  try {
    const src = fs.readFileSync(path.join(fnDir, 'index.js'), 'utf8');
    ok.push(['双action与边界注释', src.indexOf("action === 'makePdf'") >= 0 && src.indexOf("action === 'makeCsv'") >= 0 && src.indexOf('不写库') >= 0]);
  } catch (e) { ok.push(['双action与边界注释', false]); }
  const pass = ok.filter(function (x) { return x[1]; }).length;
  add(g, pass + '/' + ok.length + ' 条断言通过', pass === ok.length,
    ok.filter(function (x) { return !x[1]; }).map(function (x) { return x[0] + (x[2] ? ': ' + x[2] : ''); }).join('\n'));
})();

/* 9. 数据交换中心数据层（2026-12-16 新增）—— pp_areas 口径 / P001 归属 / 新套 filings / 园区隔离 */
(function () {
  const g = group('数据交换中心数据层');
  let h, seed, store, base;
  try {
    h = require('../utils/data-hub.js');
    seed = require('../utils/fire-points-seed.js');
    store = require('../utils/store.js');
    base = require('../utils/base-data.js');
  } catch (e) { add(g, '模块加载', false, e.stack || String(e)); return; }
  const ok = [];
  const areas = seed.buildFireAreas();

  // ① 按 pp_areas 改造：不新建 points，库整片 + points 内嵌
  ok.push(['pp_areas口径(库整片+points内嵌)', Array.isArray(areas) && areas.length > 0 && areas.every(function (a) { return a.key && Array.isArray(a.points); })]);
  const conv = h.rowsToAreas([{ parkId: 'P001', area: '2号库', building: '02', zone: 'A', deviceName: '消火栓01', categoryCode: '402', pointCode: 'CD-02-A-402-01', biz: 'fire' }], 'P001');
  ok.push(['表格行转库文档(不产独立points)', conv.errors.length === 0 && conv.areas.length === 1 && conv.areas[0].key === '2号库' && conv.areas[0].points.length === 1 && conv.areas[0].points[0].c === 'CD-02-A-402-01']);
  // ①b 生产路径拒绝缺/非法 parkId：rowsToAreas 与 validateImport 都必须拒绝，绝不静默归入 P001
  const noParkRow = [{ area: '2号库', deviceName: '消火栓01', categoryCode: '402', pointCode: 'CD-02-A-402-01', biz: 'fire' }];
  ok.push(['生产导入缺园区被拒(不默认P001)', h.rowsToAreas(noParkRow, '').areas.length === 0 && h.rowsToAreas(noParkRow, '').errors.length > 0]);
  ok.push(['生产导入非法园区被拒', h.validateImport([{ parkId:'XX', categoryCode:'402', pointCode:'CD-02-A-402-01' }], 'XX').ok === false]);
  ok.push(['生产导入合法园区仍通过', h.validateImport([{ parkId:'P001', categoryCode:'402', pointCode:'CD-02-A-402-01' }], 'P001').ok === true]);

  // ② 现有点位补 P001（内存补，不改种子源文件）
  const marked = h.withParkSeed(areas, 'P001');
  const flat = h.flattenAreas(marked, 'P001');
  ok.push(['277条全部补P001且展开完整', flat.length === 277 && flat.every(function (r) { return r.parkId === 'P001'; })]);
  ok.push(['补P001不改原种子对象', areas[0].parkId === undefined && marked[0].points[0].parkId === 'P001']);

  // ③ 新套 filings 导出映射（filingNo/crew/status；不认旧套 no/type/workers）
  const fm = h.mapFilings([{ filingNo: 'DH-2026-0037', cat: 'dh', unit: '武汉鼎盛', place: '3号库', level: '二级动火', ticket: 'DH-2026-0037', startAt: '08:00', endAt: '12:00', filedBy: '崔波', filedAt: '07:20', leader: '陈刚', crew: [{ name: '李伟', job: '焊工', certTail: '0237' }, { name: '张强', job: '普工', certTail: '1121' }], status: 'active', parkId: 'P001' }]);
  ok.push(['新套filings映射+人员聚合+状态中文化', fm.length === 1 && fm[0]['备案编号'] === 'DH-2026-0037' && fm[0]['作业人员'] === '李伟、张强' && fm[0]['状态'] === '生效' && fm[0]['no'] === undefined && fm[0]['workers'] === undefined]);
  const fm2 = h.mapFilings([{ filingNo: 'X', crew: [{ name: '甲', job: '电工', certTail: '1' }, { name: '乙', job: '普工', certTail: '2' }], status: 'closed' }], { expandCrew: true });
  ok.push(['filings一人一行展开', fm2.length === 2 && fm2[1]['作业人员'] === '乙' && fm2[1]['工种'] === '普工']);

  // ④ parks 与 RoleMatrix.parkIds 字段结构定义完整
  const ps = h.PARKS_SCHEMA;
  ok.push(['parks字段结构', ps.collection === 'parks' && ps.primaryKey === 'parkId' && ['parkId','parkName','parkCode','status','createdAt','updatedAt'].every(function (k) { return !!ps.fields[k]; })]);
  const rs = h.PARKIDS_SCHEMA;
  ok.push(['RoleMatrix.parkIds字段结构', rs.collection === 'RoleMatrix' && rs.field === 'parkIds' && rs.type === 'string[]']);
  // ④b 老板确认的三件事口径：身份来自云端 / 初始绑定 / 域管理员无写权限
  ok.push(['权限身份来自云端不接受客户端', /云端身份/.test(rs.sourceOfTruth) && /不接受客户端/.test(rs.sourceOfTruth)]);
  ok.push(['写入策略=老板确认小安执行', /老板确认/.test(rs.writePolicy) && /小安/.test(rs.writePolicy)]);
  const ib = h.INITIAL_PARK_BINDINGS;
  ok.push(['初始绑定蔡甸P001+刘伟P001', ib.parks[0].parkId === 'P001' && ib.parks[0].parkCode === 'CD' && ib.identities[0].name === '刘伟' && ib.identities[0].parkIds[0] === 'P001']);
  // ④b2 人员→园区绑定口径（2026-12-17 用户裁定）：绑的是「人所在哪个园区」，不是角色权限范围。
  //      只有刘伟跨三园区；其余 10 人（崔波/熊凯/张璟晶/秦磊/网格员）一律只绑蔡甸 P001。
  const expectBind = {
    '刘伟': ['P001', 'P002', 'P003'],
    '崔波': ['P001'], '熊凯': ['P001'], '张璟晶': ['P001'], '秦磊': ['P001'],
    '徐哲': ['P001'], '潘健': ['P001'], '高雪露': ['P001'], '刘涛': ['P001'], '辜雅思': ['P001'], '王刚': ['P001'],
  };
  ok.push(['初始绑定11人齐全且与裁定一致', ib.identities.length === 11 && Object.keys(expectBind).every(function (n) {
    const r = ib.identities.filter(function (x) { return x.name === n; })[0];
    return r && r.parkIds.join(',') === expectBind[n].join(',');
  })]);
  ok.push(['除刘伟外无人跨园区(秦磊只蔡甸)', (function () {
    const cross = ib.identities.filter(function (x) { return x.parkIds.length > 1; });
    return cross.length === 1 && cross[0].name === '刘伟' && cross[0].parkIds.length === 3;
  })()]);
  ok.push(['基础数据PARK_BINDINGS与数据层一致', Object.keys(expectBind).every(function (n) {
    const b = base.PARK_BINDINGS[n];
    const r = ib.identities.filter(function (x) { return x.name === n; })[0];
    return b && r && b.join(',') === r.parkIds.join(',');
  }) && Object.keys(base.PARK_BINDINGS).length === 11]);

  // ④c 园区清单（2026-12-17 用户确认）：三园区、编号、园区码、全称/简称一致
  const expectParks = [
    ['P001', '湖北汽车运输有限公司蔡甸分公司', '蔡甸分公司', 'CD'],
    ['P002', '湖北汽车运输有限公司东西湖分公司', '东西湖分公司', 'DXH'],
    ['P003', '湖北港口集团咸宁公路港有限公司', '咸宁公路港', 'XN'],
  ];
  ok.push(['园区清单三园区齐全(编号/全称/简称/园区码)', expectParks.every(function (e) {
    const p = base.PARKS.filter(function (x) { return x.parkId === e[0]; })[0];
    return p && p.name === e[1] && p.short === e[2] && p.code === e[3];
  }) && base.PARKS.length === expectParks.length]);
  ok.push(['园区编号连续P001-P003且格式合法', base.PARKS.map(function (p) { return p.parkId; }).join(',') === 'P001,P002,P003' && base.PARKS.every(function (p) { return /^P\d{3}$/.test(p.parkId); })]);
  ok.push(['园区码唯一且均为大写字母', (function () {
    const cs = base.PARKS.map(function (p) { return p.code; });
    return cs.every(function (c) { return /^[A-Z]+$/.test(c); }) && cs.join(',') === Array.from(new Set(cs)).join(',');
  })()]);
  ok.push(['数据层园区清单与基础数据一致', base.PARKS.every(function (p) {
    const q = h.PARKS.filter(function (x) { return x.parkId === p.parkId; })[0];
    return q && q.name === p.name && q.code === p.code;
  }) && h.PARKS.length === base.PARKS.length]);
  ok.push(['store导出园区清单与取名助手', store.PARKS && store.PARKS.length === base.PARKS.length && store.currentPark().parkId === 'P001' && store.parkOf('P003').short === '咸宁公路港' && store.parkOf('P999').parkId === 'P001']);
  ok.push(['旧称已清除(无蔡甸物流园/湖北汽运)', !/蔡甸物流园|湖北汽运/.test(JSON.stringify(base.PARKS) + JSON.stringify(h.PARKS))]);
  // 数据层不导出任何写映射/扩园区的函数——域管理员无从把自己扩展到别的园区
  const exportKeys = Object.keys(h).join(',');
  ok.push(['无写入/扩园区接口', !/grant|assign|setPark|addPark|updatePark|writePark/i.test(exportKeys)]);

  // ⑤ P001 与 P002 不能串数据（双向隔离 + 无 parkIds 默认拒绝）
  const p2 = h.withParkSeed([{ key: '外园库', code: '99', points: [{ c: 'YY-99-A-402-01', n: '外园消火栓' }] }], 'P002');
  const mix = flat.concat(h.flattenAreas(p2, 'P002'));
  const only1 = h.filterByPark(mix, 'P001'), only2 = h.filterByPark(mix, 'P002');
  ok.push(['P001/P002双向隔离', only1.length === 277 && only2.length === 1 && only1.every(function (r) { return r.parkId === 'P001'; }) && only2.every(function (r) { return r.parkId === 'P002'; })]);
  const admin1 = { name: '崔波', role: 'admin', parkIds: ['P001'] };
  ok.push(['P001管理员看不到P002', h.filterForMember(mix, admin1).length === 277 && h.filterForMember(h.flattenAreas(p2, 'P002'), admin1).length === 0]);
  ok.push(['parkIds缺省默认拒绝', h.filterForMember(mix, { role: 'admin' }).length === 0 && h.canAccessPark({ role: 'admin' }, 'P001') === false]);
  const cross = { role: 'admin', parkIds: ['P001', 'P002'] };
  ok.push(['跨园管理员可见双园', h.filterForMember(mix, cross).length === 278]);

  const pass = ok.filter(function (x) { return x[1]; }).length;
  add(g, pass + '/' + ok.length + ' 条断言通过', pass === ok.length,
    ok.filter(function (x) { return !x[1]; }).map(function (x) { return x[0]; }).join('\n'));
})();

(function () {
  const g = group('核心模块独立与组合运行');
  try {
    require('./module-test')();
    require('./module-journey')();
    add(g, '20 个注册页面 × 16 种组合的模拟加载、按类别指派及扫码', true);
    add(g, '四模块单独运行、16 种组合、停用保护与历史数据保留', true);
  } catch (e) { add(g, '模块运行', false, e.stack); }
})();

(function () {
  const g = group('页面入口冒烟');
  try {
    const store = require('../utils/store.js');
    const none = store.lastInfo({});
    if (none.text !== '无记录' || none.days !== -1 || none.overdue !== false) {
      throw new Error('lastInfo 无记录点位返回异常：' + JSON.stringify(none));
    }
    const li = store.lastInfo({ last: '2026-12-01', owner: '徐哲', done: false });
    if (typeof li.text !== 'string' || li.text.indexOf('2026-12-01') !== 0 || typeof li.overdue !== 'boolean') {
      throw new Error('lastInfo 有记录点位返回异常：' + JSON.stringify(li));
    }
    add(g, 'lastInfo 无记录 / 有记录两种入参可正常返回', true);
  } catch (e) { add(g, 'lastInfo 冒烟', false, e.stack || String(e)); }
})();

/* 10b. 三页准入守卫（分叉 B，2026-12-19）—— guest 拦下、四角色放行
   守卫是页面内局部函数，经 module-sandbox 的 Page mock 加载后调用 onLoad/onShow，
   以 wx.showToast 事件判定是否触发「请先完成身份登记」。
   guest 分支的 navigateBack 在 sandbox 的空 setTimeout 内，不会执行、不抛错。 */
(function () {
  const g = group('三页准入守卫(分叉B)');
  const ok = [];
  let sandbox;
  try { sandbox = require('./module-sandbox'); }
  catch (e) { add(g, 'sandbox 加载', false, e.stack || String(e)); return; }
  const pages = ['briefing', 'hazop', 'notice'];
  const roles = ['admin', 'leader', 'worker', 'dev'];
  const TIP = '请先完成身份登记';
  function blocked(name, role) {
    const s = sandbox(['B01', 'B02', 'B03', 'B04']);
    s.page(name, role);
    return s.events.some(function (e) { return e && e.title === TIP; });
  }
  pages.forEach(function (name) {
    ok.push(['guest 访问 ' + name + ' 被拦', blocked(name, 'guest')]);
  });
  roles.forEach(function (role) {
    pages.forEach(function (name) {
      ok.push([role + ' 访问 ' + name + ' 放行', !blocked(name, role)]);
    });
  });
  const pass = ok.filter(function (x) { return x[1]; }).length;
  add(g, pass + '/' + ok.length + ' 条断言通过', pass === ok.length,
    ok.filter(function (x) { return !x[1]; }).map(function (x) { return x[0]; }).join('\n'));
})();

/* 11. 扫码接云端查询（2026-12-17 任务2）—— 映射 / 错误码 / 接入位置 / 三件套零改动 */
(function () {
  const g = group('扫码接云端查询(任务2)');
  const ok = [];
  let cp, fs;
  try {
    cp = require('../utils/cloud-point.js');
    fs = require('fs');
  } catch (e) { add(g, '模块加载', false, e.stack || String(e)); return; }

  // ① 云端点位 → 本地点位映射
  const p = cp.toLocalPoint({ parkId: 'P001', pointCode: 'cd-02-a-403-01', deviceName: '消火栓01', category: '消火栓', categoryCode: '402', biz: 'fire', zone: 'A', place: '2号库A区', owner: '王刚', cycle: '月检', productionDate: '2026-01', enabled: true });
  ok.push(['云端点位映射为本地结构', !!p && p.c === 'CD-02-A-403-01' && p.n === '消火栓01' && p.cat === '消火栓' && p.std === '402' && p.biz === 'fire' && p.owner === '王刚' && p.cycle === '月检' && p.fromCloud === true]);
  ok.push(['停用点位映射为 disabled', cp.toLocalPoint({ pointCode: 'X-1', enabled: false }).disabled === true]);
  ok.push(['缺编号的点位映射为 null', cp.toLocalPoint(null) === null && cp.toLocalPoint({}) === null]);
  ok.push(['缺 biz 兜底为 fire', cp.toLocalPoint({ pointCode: 'X-2' }).biz === 'fire']);

  // ② 云端错误码 → 中文提示
  ok.push(['云端错误码提示齐备', ['NO_PARK_BINDING', 'POINT_NOT_FOUND', 'POINT_DISABLED', 'QUERY_FAIL', 'NET_FAIL', 'NO_CLOUD', 'TIMEOUT'].every(function (k) { return !!cp.MESSAGES[k]; })]);
  ok.push(['未知错误码有兜底文案', !!cp.messageOf('XX_UNKNOWN')]);

  // ③ 接入位置：只在本地未命中（POINT_NOT_FOUND）时才查云端
  const checkSrc = fs.readFileSync('pages/check/check.js', 'utf8');
  const tasksSrc = fs.readFileSync('pages/tasks/tasks.js', 'utf8');
  ok.push(['点检页仅本地未命中才查云端', /r\.code === 'POINT_NOT_FOUND'/.test(checkSrc) && /cloudPoint\.queryPointByCode/.test(checkSrc)]);
  ok.push(['任务页仅本地未命中才查云端', /!store\.findPoint/.test(tasksSrc) && /cloudPoint\.queryPointByCode/.test(tasksSrc)]);
  ok.push(['两页均走运行时挂载而非写本地台账', /store\.setRuntimePoint/.test(checkSrc) && /store\.setRuntimePoint/.test(tasksSrc)]);

  // ④ 模块三件套保护：开关数组零改动；能力注册与准入按 2026-12-28「启动 B03」迁移特种设备检查
  let changed = '';
  try { changed = require('child_process').execSync('git status --porcelain', { encoding: 'utf8' }); } catch (e) { changed = ''; }
  const changedPaths = changed.split(/\r?\n/).map(function (line) { return line.slice(3).replace(/\\/g, '/'); });
  const protectedModules = ['module-config.js'];
  const touched = protectedModules.filter(function (n) {
    return changedPaths.some(function (p) { return p === 'utils/' + n || p === n; });
  });
  ok.push(['模块开关数组零改动', touched.length === 0, touched.join(',')]);
  const polSrc = fs.readFileSync('utils/module-policy.js', 'utf8');
  const regSrc = fs.readFileSync('utils/module-registry.js', 'utf8');
  ok.push(['特种设备准入与检查能力随 B03 而非 B02',
    /spec: equipment/.test(polSrc) && /SPECIAL_BIZ/.test(polSrc)
    && /B03: \(\) => Object\.assign\(inspection/.test(regSrc)]);

  // ⑤ 接线板开关（积木式）：默认开启 + 关闭后完全退回改动前行为
  const cfg = require('../utils/cloud-point-config.js');
  ok.push(['接线板默认开启且参数集中配置', cfg.CLOUD_QUERY === true && cfg.CLOUD_FN === 'datahub' && cfg.TIMEOUT_MS === 5000]);
  ok.push(['云端查询可同步读取开关状态', cp.isEnabled() === true]);
  ok.push(['两页在开关关闭时回落为未登记', /res\.error === 'DISABLED'/.test(checkSrc) && /res\.error === 'DISABLED'/.test(tasksSrc)]);

  // ⑥ 库级 parkId 修复链（2026-12-17）：云端按 parkId 过滤查询，本地建库与迁移都必须带
  const storeSrc = fs.readFileSync('utils/store.js', 'utf8');
  ok.push(['建库与迁移均兜底 parkId', /withParkId\(fireSeed\.buildFireAreas\(\)\)/.test(storeSrc) && /if \(!a\.parkId\) a\.parkId = CURRENT_PARK_ID/.test(storeSrc)]);
  ok.push(['云端查询确实按 parkId 过滤', /where\(\{ parkId: pid \}\)/.test(fs.readFileSync('cloudfunctions/datahub/index.js', 'utf8'))]);

  // ⑦ 表格文件导入（2026-12-17）：云端 parseFile（CSV/TXT，编码自适应）+ 前端两个入口
  const dhSrc = fs.readFileSync('cloudfunctions/datahub/index.js', 'utf8');
  const dhPkg = fs.readFileSync('cloudfunctions/datahub/package.json', 'utf8');
  const ptsJs = fs.readFileSync('pages/points/points.js', 'utf8');
  const ptsWxml = fs.readFileSync('pages/points/points.wxml', 'utf8');
  ok.push(['云端 parseFile 就位（CSV/TXT 零依赖 + xlsx 读侧与 template 同版本）',
    /action === 'parseFile'/.test(dhSrc) && /TextDecoder\('gbk'\)/.test(dhSrc)
    && /function parseXlsx/.test(dhSrc) && /"xlsx": "0\.18\.5"/.test(dhPkg)
    && /"xlsx": "0\.18\.5"/.test(fs.readFileSync('cloudfunctions/template/package.json', 'utf8'))]);
  ok.push(['文件导入在位且剪贴板/粘贴框/园区码已移除（2026-12-19）', /importFile: function/.test(ptsJs) && /bindtap="importFile"/.test(ptsWxml) && !/readClipboard/.test(ptsJs) && !/readClipboard/.test(ptsWxml) && !/data-field="batchText"/.test(ptsWxml) && !/data-field="park"/.test(ptsWxml)]);
  ok.push(['园区码按身份自动带出（onShow 用 store.currentPark().code）', /park: curPark\.code \|\| 'CD'/.test(ptsJs)]);
  ok.push(['空表下载保留分页兜底（微信 ActionSheet 上限 6 项）', /const PER = 4/.test(ptsJs) && /上一页/.test(ptsJs) && /下一页/.test(ptsJs) && !/CHECKLIST_ORDER/.test(ptsJs)]);
  ok.push(['临时文件云端读完即删', /deleteFile/.test(dhSrc)]);

  // ⑧ 数据页改版（2026-12-17）：责任人下拉 / 风琴式清单 / 按点检项目出码 / 点位写操作
  const toolSrc = fs.readFileSync('utils/point-tool.js', 'utf8');
  const hubA = fs.readFileSync('utils/data-hub.js', 'utf8');
  const hubB = fs.readFileSync('cloudfunctions/datahub/data-hub.js', 'utf8');
  ok.push(['数据页：责任人/树形清单/按项目出码入口就位', /loadOwners: function/.test(ptsJs) && /_buildTree: function/.test(ptsJs) && /toggleBiz: function/.test(ptsJs) && /bindtap="pointOp"/.test(ptsWxml) && /bindtap="toggleBiz"/.test(ptsWxml)]);
  ok.push(['云端 updatePoint 就位且删除限未投用', /action === 'updatePoint'/.test(dhSrc) && /HAS_HISTORY/.test(dhSrc)]);
  ok.push(['类别字典含 902 培训且 data-hub 两份逐字节一致', /'902': \{ name: '安全培训'/.test(hubA) && hubA === hubB]);
  ok.push(['类别码→业务模块映射存在（biz 不再写死 fire）', /bizOf/.test(toolSrc) && /biz: tool\.bizOf\(r\.cat\)/.test(ptsJs)]);
  /* 12 类业务 / 16 个类别码 / 5 个大类（2026-12-23 落地 14 码；2026-12-28 叉车拆电/油、新增配电箱），断言只增不减 */
  const dict = require('../utils/data-hub.js');
  const pTool = require('../utils/point-tool.js');
  const allCodes = Object.keys(dict.CATEGORY);
  const allBiz = {};
  allCodes.forEach(function (c) { allBiz[dict.CATEGORY[c].biz] = true; });
  ok.push(['12 类业务/16 个类别码/5 大类齐备且 402 统一为消火栓',
    allCodes.length === 16 && Object.keys(allBiz).length === 12 && dict.CATEGORY['402'].name === '消火栓'
    && pTool.CAT_BIGS.join('|') === '消防检查|特种设备|用电安全|相关方|场所'
    && pTool.CAT_DICT.length === 16
    && pTool.CAT_DICT.every(function (c) {
      return pTool.bigOf(c.code) === c.big && dict.CATEGORY[c.code] && dict.CATEGORY[c.code].big === c.big;
    })]);
  ok.push(['16 码与 point-tool 字典名称/biz 同口径',
    allCodes.every(function (c) {
      return pTool.CAT_NAMES[c] === dict.CATEGORY[c].name && pTool.bizOf(c) === dict.CATEGORY[c].biz;
    })]);
  ok.push(['叉车拆 601 电/604 油、配电箱 703 新增且模板沿用',
    pTool.CAT_NAMES['601'] === '叉车（电）' && pTool.CAT_NAMES['604'] === '叉车（油）'
    && pTool.CAT_NAMES['703'] === '配电箱'
    && pTool.bizOf('601') === 'forklift' && pTool.bizOf('604') === 'forklift'
    && pTool.bizOf('703') === 'electric_cab'
    && pTool.normalizeCat('叉车（电）').code === '601' && pTool.normalizeCat('叉车（油）').code === '604'
    && pTool.normalizeCat('柴油叉车').code === '604' && pTool.normalizeCat('叉车') === null]);
  ok.push(['配电码 701/702/703 精确识别且含糊「配电」不误命中',
    pTool.normalizeCat('配电房').code === '701' && pTool.normalizeCat('702').code === '702'
    && pTool.normalizeCat('配电箱').code === '703'
    && pTool.normalizeCat('配电') === null && pTool.bizOf('999') === '']);

  // ⑨ 清单三级可折叠 + 文件导入失败不静默（2026-12-17 用户现场报障）
  const ptsWxss = fs.readFileSync('pages/points/points.wxss', 'utf8');
  ok.push(['清单三级分组均可折叠（类别/建筑/区域各带 toggleTree）',
    /toggleTree: function/.test(ptsJs) && /openState/.test(ptsJs)
    && /bindtap="toggleTree" data-id="cat:/.test(ptsWxml)
    && /bindtap="toggleTree" data-id="bld:/.test(ptsWxml)
    && /bindtap="toggleTree" data-id="zone:/.test(ptsWxml)
    && (ptsWxml.match(/wx:if="{{(cat|bld|zn)\.open}}"/g) || []).length === 3]);
  ok.push(['折叠箭头样式就位（可点提示 + 旋转态）', /\.ar\.on/.test(ptsWxss) && /\.fold:active/.test(ptsWxss)]);
  ok.push(['选择文件失败不再静默（分类提示 + 仅取消时静默）',
    /chooseMessageFile/.test(ptsJs) && /\/cancel\/i\.test\(raw\)/.test(ptsJs)
    && !/fail: function \(\) \{ \/\* 用户取消，不提示 \*\/ \}/.test(ptsJs)]);
  ok.push(['文件导入支持 xlsx/csv/txt（全 Excel 闭环，保留 CSV 兼容）',
    /extension: \['xlsx', 'csv', 'txt'\]/.test(ptsJs) && /XLSX_PARSE_FAIL/.test(ptsJs)]);

  // ⑩ 域管理员进数据页卡死（2026-12-17）：首屏 setData 载荷须在微信 100KB 阈值内
  // 背景：本页只有域管理员能进（ui.enter 限 manager），旧实现一次 setData 传全量 278 条
  //      点位 + 同份 rows 别名 = 148.6KB，超阈值阻塞渲染，现场观感是「点进去卡住」。
  ok.push(['点位明细只传精简字段（不传 place/cycle/scanCode/dept 等）',
    /const slim = \(list \|\| \[\]\)\.map/.test(ptsJs) && !/place: p\.place/.test(ptsJs) && !/scanCode: p\.scanCode/.test(ptsJs)]);
  ok.push(['rows 不再重复传全量清单（journey 探针读其初始空数组）',
    /rows: \[\]/.test(ptsJs)]);
  ok.push(['点检项/园区等导出依赖字段仍在精简集内（parkId/category/zone/areaKey）',
    /parkId: p\.parkId/.test(ptsJs) && /category: p\.category/.test(ptsJs)
    && /zone: p\.zone/.test(ptsJs) && /areaKey: p\.areaKey/.test(ptsJs)]);
  ok.push(['折叠按当前实际值翻转（类别默认展开，首次点击即生效）',
    /const cur = Object\.prototype\.hasOwnProperty\.call\(st, id\)/.test(ptsJs)
    && /DEF = \{ cat: true, bld: false, zone: false \}/.test(ptsJs)]);
  ok.push(['展开态先落库再重建树（避免同帧读到旧值）',
    /this\.setData\(\{ openState: next \}\);\s*this\.setData\(\{ tree: this\._buildTree/.test(ptsJs)]);

  // ⑪ 检查项空表下载 + 责任人列识别 + 首页一张图可展开（2026-12-17 用户三项需求）
  const idxJs = fs.readFileSync('pages/index/index.js', 'utf8');
  const idxWxml = fs.readFileSync('pages/index/index.wxml', 'utf8');
  const idxWxss = fs.readFileSync('pages/index/index.wxss', 'utf8');
  ok.push(['点位录入空表：工具生成函数 + 数据页入口（下载按钮）',
    /function toChecklistBlankCSV/.test(toolSrc) && /toChecklistBlankCSV: toChecklistBlankCSV/.test(toolSrc)
    && /function buildBlankWorkbook/.test(toolSrc) && /buildBlankWorkbook: buildBlankWorkbook/.test(toolSrc)
    && /downloadChecklist: function/.test(ptsJs)
    && /bindtap="downloadChecklist"/.test(ptsWxml)]);
  ok.push(['空表列序与 parseTable 兼容（建筑/分区/大类/类别/序号/责任人，无名称列）',
    /'建筑', '分区', '大类', '类别', '序号', '责任人'/.test(toolSrc)
    && !/'建筑', '分区', '类别', '名称', '序号', '责任人'/.test(toolSrc)]);
  /* 2026-12-28：两表版空表（基础表生成空表下拉），大类联动类别 */
  const wbCD = pTool.buildBlankWorkbook('CD');
  const wbRows = wbCD.sheets[0].rows, wbBlank = wbCD.sheets[1];
  const wbDnNames = wbCD.definedNames.map(function (d) { return d.name; });
  ok.push(['空表工作簿为两表版：基础表含大类字典与清单，空表 6 列 30 行',
    wbCD.sheets.length === 2 && wbCD.sheets[0].name === '基础表' && wbCD.sheets[1].name === '点位录入空表'
    && wbRows[0][6] === '大类' && wbRows[0][7] === '类别'
    && wbRows[0][9] === '建筑清单' && wbRows[0][10] === '分区清单' && wbRows[0][11] === '大类清单'
    && wbRows[0][12] === '消防检查（类别清单）' && wbRows[0][16] === '场所（类别清单）'
    && wbRows[0][4] === '二维码示例' && wbRows[23] && wbRows[23][0] === '08'
    && wbBlank.rows.length === 31 && wbBlank.rows[0].join(',') === '建筑,分区,大类,类别,序号,责任人']);
  ok.push(['空表下拉全部来自表1（定义名 + INDIRECT($C2) 大类联动，16 类不重不漏）',
    wbDnNames.indexOf('BLD_LIST') >= 0 && wbDnNames.indexOf('ZONE_LIST') >= 0 && wbDnNames.indexOf('BIG_LIST') >= 0
    && ['消防检查', '特种设备', '用电安全', '相关方', '场所'].every(function (b) { return wbDnNames.indexOf(b) >= 0; })
    && wbBlank.validations.length === 5
    && wbBlank.validations.some(function (v) { return v.range === 'A2:A600' && v.formula === 'BLD_LIST'; })
    && wbBlank.validations.some(function (v) { return v.range === 'B2:B600' && v.formula === 'ZONE_LIST'; })
    && wbBlank.validations.some(function (v) { return v.range === 'C2:C600' && v.formula === 'BIG_LIST'; })
    && wbBlank.validations.some(function (v) { return v.range === 'D2:D600' && v.formula === 'INDIRECT($C2)'; })
    && wbBlank.validations.some(function (v) { return v.range === 'E2:E600' && v.list.length === 10; })
    && wbCD.definedNames.every(function (d) {
      return /^OFFSET\('基础表'!\$[A-Z]+\$2,0,0,MAX\(1,COUNTA\('基础表'!\$[A-Z]+\$2:\$[A-Z]+\$\d+\)\),1\)$/.test(d.value);
    })
    && wbDnNames.filter(function (n) { return /LIST$/.test(n); }).length === 3]);
  ok.push(['空表下载合并同类项：菜单共两项（基础表 + 单一通用点位录入空表）',
    !/CHECKLIST_FIRE_STDS/.test(ptsJs) && !/CHECKLIST_ORDER/.test(ptsJs)
    && /\{ kind: 'blank', name: '点位录入空表' \}/.test(ptsJs)
    && /tool\.buildBlankWorkbook\(/.test(ptsJs) && /wb\.definedNames/.test(ptsJs)
    && /共两项：先取第一项「建筑·分区码基础表」/.test(ptsWxml)]);
  /* 2026-12-28：检查项后期作为记录与统计项目，录入阶段的空表不再展示检查项 */
  const blankSeg = toolSrc.slice(toolSrc.indexOf('function toChecklistBlankCSV'), toolSrc.indexOf('function toPointEntryCSV'));
  ok.push(['录入空表只含点位六列、不展示检查项（文件与工作表统一为点位录入空表）',
    !/'检查项编号'|'检查组'|'检查条款'/.test(blankSeg)
    && /'建筑', '分区', '大类', '类别', '序号', '责任人'/.test(blankSeg)
    && /name: '点位录入空表'/.test(toolSrc) && /'点位录入空表\.xlsx'/.test(ptsJs)
    && !/检查项空表/.test(ptsJs)]);
  /* 2026-12-25：蔡甸建筑分区码基础表（导出栏第一项） */
  const layForCheck = require('../utils/park-layout.js');
  const legacyForCheck = require('../utils/qr-legacy-277.js');
  const legacyPairs = Object.keys(legacyForCheck).map(function (k) {
    return k.split('-').slice(0, 3).join('-');
  });
  const cdPairs = layForCheck.pairsOf('CD').map(function (p) { return p.prefix; });
  ok.push(['蔡甸建筑分区码字典与277枚已印标牌23组合逐条一致',
    cdPairs.length === 23 && legacyPairs.length === 277
    && cdPairs.every(function (p) { return legacyPairs.indexOf(p) >= 0; })
    && new Set(legacyPairs).size === cdPairs.length
    && layForCheck.layoutOf('CD').buildings.length === 8
    && cdPairs.indexOf('CD-05-D') < 0]);
  const layCsv = layForCheck.toLayoutCSV('CD');
  ok.push(['建筑分区基础表CSV带BOM与23组配对并留3行登记空行',
    layCsv.charCodeAt(0) === 0xFEFF
    && /建筑码,建筑名称,分区码,分区名称,二维码示例/.test(layCsv)
    && layCsv.split('\r\n').length === 27
    && /CD-06-M-\.\.\./.test(layCsv) && /CD-07-K-\.\.\./.test(layCsv)
    && /08,车棚,C,单体,CD-08-C-\.\.\./.test(layCsv)
    && layForCheck.toLayoutCSV('DXH') === '']);
  ok.push(['导出栏第一项为建筑分区基础表(三表版)且其余空表列序不变',
    /const layout = require\('\.\.\/\.\.\/utils\/park-layout\.js'\)/.test(ptsJs)
    && /opts\.unshift\(\{\s*kind: 'layout'/.test(ptsJs)
    && /o\.kind === 'layout'/.test(ptsJs)
    && /_shareXlsx: function/.test(ptsJs)
    && /取第一项「建筑·分区码基础表」/.test(ptsWxml)
    && /'建筑', '分区', '大类', '类别', '序号', '责任人'/.test(toolSrc)]);
  /* 2026-12-25：全 Excel 闭环（导出 xlsx 带下拉 + 导入直收 xlsx） */
  const qrpdfSrc = fs.readFileSync('cloudfunctions/qrpdf/index.js', 'utf8');
  const xlsxGenSrc = fs.readFileSync('cloudfunctions/qrpdf/xlsx.js', 'utf8');
  const xlsxGen = require('../cloudfunctions/qrpdf/xlsx.js');
  const xlsxBuf = xlsxGen.buildXlsx([
    { name: '基础', rows: [['建筑码', '分区码'], ['01', 'A']] },
    { name: '统一输入导出', rows: [['园区', '序号'], ['蔡甸分公司', '01']],
      validations: [{ range: 'B2:B70', list: ['01', '02', '03'] }] }
  ]);
  ok.push(['qrpdf 零依赖 xlsx 生成器可用（文本保前导零 + 下拉 stop）',
    xlsxBuf.slice(0, 4).toString('hex') === '504b0304'
    && /dataValidations/.test(xlsxGenSrc) && /inlineStr/.test(xlsxGenSrc)
    && /t="inlineStr"/.test(xlsxBuf.toString('latin1'))
    && /errorStyle="stop"/.test(xlsxBuf.toString('latin1'))
    && /action === 'makeXlsx'/.test(qrpdfSrc) && !/"xlsx"/.test(fs.readFileSync('cloudfunctions/qrpdf/package.json', 'utf8'))]);
  const wbBuf = xlsxGen.buildXlsx(wbCD.sheets, { definedNames: wbCD.definedNames }).toString('utf8');
  const warnBuf = xlsxGen.buildXlsx([{ name: 'S', rows: [['a']],
    validations: [{ range: 'A2:A9', formula: 'LST', errorStyle: 'warning' }] }]).toString('utf8');
  ok.push(['qrpdf xlsx 生成器支持定义名/公式下拉/warning（两表版空表可落成 xlsx）',
    /<definedName name="BIG_LIST">/.test(wbBuf) && /<definedName name="消防检查">/.test(wbBuf)
    && /<sheet name="基础表"/.test(wbBuf) && /<sheet name="点位录入空表"/.test(wbBuf)
    && /<formula1>BLD_LIST<\/formula1>/.test(wbBuf) && /<formula1>INDIRECT\(\$C2\)<\/formula1>/.test(wbBuf)
    && /errorStyle="warning"/.test(warnBuf) && /definedNames/.test(qrpdfSrc)
    && /definedNames: definedNames/.test(qrpdfSrc)]);
  ok.push(['点位页导出全走 xlsx 且第一项出三表、空表出两表带下拉',
    /_shareXlsx: function/.test(ptsJs) && /_entrySheets: function/.test(ptsJs)
    && /tool\.buildBlankWorkbook\(/.test(ptsJs) && /wb\.definedNames/.test(ptsJs)
    && /tool\.csvToRows/.test(ptsJs)
    && /name: '统一输入导出'/.test(ptsJs) && /exportCSV: function/.test(ptsJs)
    && /选择文件导入 Excel/.test(ptsWxml) && /下载 Excel 空表/.test(ptsWxml)
    && /导出所选清单 Excel/.test(ptsWxml)]);
  /* 2026-12-28：下载后弹去向选择——PC=保存到文件夹+微信转发，手机仅微信转发；
     shareFileMessage 官方限「点击行为时调用」，故不在下载异步回调里直调 */
  ok.push(['下载后弹去向选择：PC=保存到文件夹+微信转发，手机仅微信转发',
    /_deliverFile: function/.test(ptsJs)
    && /canDisk \? \['保存到文件夹', '通过微信转发'\] : \['通过微信转发'\]/.test(ptsJs)
    && /wx\.saveFileToDisk\(/.test(ptsJs) && /wx\.shareFileMessage\(/.test(ptsJs)
    && /success: function \(d\) \{ self\._deliverFile\(d\.tempFilePath, fileName\); \}/.test(ptsJs)
    && !/缓存目录/.test(ptsJs)]);
  /* 2026-12-25：点位录入表固定五段 + 导入必须命中本园区对照表（不改界面） */
  const cdLayout = layForCheck.pairsOf('CD');
  const _pt = require('../utils/point-tool.js');
  const entryCsv = _pt.toPointEntryCSV('CD');
  const entryLines = entryCsv.replace(/^\uFEFF/, '').split('\r\n');
  ok.push(['点位录入表按园区/类别/建筑/分区/序号固定23组×3序号',
    entryCsv.charCodeAt(0) === 0xFEFF
    && entryLines[0] === '园区,类别,建筑,分区,序号,名称,责任人'
    && entryLines.length === 70
    && entryLines.slice(1).every(function (l) {
      const c = l.split(','); return c[0] === 'CD' && c[1] === '' && c[5] === '' && c[6] === '';
    })
    && entryLines[1] === 'CD,,01,A,01,,'
    && entryLines[entryLines.length - 1] === 'CD,,08,C,03,,'
    && _pt.toPointEntryCSV('DXH') === '']);
  const strict = _pt.parseTable([
    '园区,类别,建筑,分区,序号,名称',
    'CD,配电房,02,A,01,2号库A配电房',
    'CD,配电房,办公区,A区,02,中文建筑分区',
    'CD,配电房,05,D,01,不存在组合',
    'DXH,配电房,02,A,01,园区不符'
  ].join('\n'), { park: 'CD', layout: cdLayout });
  ok.push(['导入校验收紧：建筑分区须命中本园区对照表',
    /layout: layout\.pairsOf\(this\.data\.park\)/.test(ptsJs)
    && strict.rows.length === 1
    && strict.rows[0].code === 'CD-02-A-701-01'
    && strict.errors.length === 3
    && /不在本园区对照表内/.test(strict.errors.join('|'))
    && /与当前园区不符/.test(strict.errors.join('|'))]);
  const cn = _pt.parseTable([
    '园区,类别,建筑,分区,序号,名称',
    '蔡甸分公司,配电房,1号库,A区,01,汉字全填',
    '蔡甸分公司,消火栓,门房,单体,01,门房单体',
    '蔡甸分公司,消火栓,办公区,单体,01,办公区单体',
    '蔡甸分公司,消火栓,车棚,单体,01,车棚单体',
    '蔡甸分公司,配电房,05,D区,01,5号库无D区',
    'CD,配电房,01,A,02,码值仍通过'
  ].join('\n'), { park: 'CD', layout: cdLayout });
  ok.push(['汉字园区/建筑/分区按基础字典反查为标准五段码（单体按建筑联合消歧）',
    cdLayout.every(function (p) { return p.parkName === '蔡甸分公司'; })
    && cn.rows.length === 5
    && cn.rows.map(function (x) { return x.code; }).join('|')
      === 'CD-01-A-701-01|CD-06-M-402-01|CD-07-O-402-01|CD-08-C-402-01|CD-01-A-701-02'
    && cn.errors.length === 1
    && /不在本园区对照表内/.test(cn.errors[0])]);
  ok.push(['不传 layout 时保持旧解析兼容',
    _pt.parseTable('02\tA\t消火栓\t1号栓', { park: 'CD' }).rows.length === 1]);
  const tplJsForCheck = fs.readFileSync('pages/tpl/tpl.js', 'utf8');
  const tplWxmlForCheck = fs.readFileSync('pages/tpl/tpl.wxml', 'utf8');
  ok.push(['模板预览新增消防设施类并按 402/403/406 三套展示',
    /key: 'fire'[\s\S]*?stds: \['402', '403', '406'\]/.test(tplJsForCheck)
    && /cardOf\('fire', std\)/.test(tplJsForCheck)
    && /wx:key="key"/.test(tplWxmlForCheck)]);
  const _storeForTpl = require('../utils/store.js');
  ok.push(['模板注册表保持 biz 维度兼容（fire 仍为 c1-c5，台账筛选不受影响）',
    _storeForTpl.TEMPLATES.fire.length === 5
    && _storeForTpl.TEMPLATES.fire[0].id === 'c1'
    && _storeForTpl.TEMPLATES.fire[4].id === 'c5']);
  ok.push(['原始子模板保留检查组字段（空表检查组列与模板页分组不为空）',
    _storeForTpl.itemsFor('fire', '403').length === 6
    && _storeForTpl.itemsFor('fire', '403').every(function (x) { return !!x.g; })
    && _storeForTpl.itemsFor('fire', '406').every(function (x) { return !!x.g; })]);
  ok.push(['表格「责任人」列被识别并按行对齐（修错行不错位隐患）',
    /map\.owner = i/.test(toolSrc) && /owner: ownerRaw/.test(toolSrc)
    && /x\.owner \|\| defaultOwner/.test(ptsJs)]);
  /* 真功能断言：解析一份带责任人的表，owner 必须落到行上 */
  const _tool = require('../utils/point-tool.js');
  const _p = _tool.parseTable(['建筑,分区,类别,名称,序号,责任人',
    '02,A,消火栓,2号库A区消火栓,01,王刚',
    '02,A,灭火器,2号库A区灭火器,01,徐哲'].join('\n'), { park: 'CD', existingCodes: [] });
  ok.push(['责任人解析实测：owner 随行落位且编号正确',
    _p.rows.length === 2 && _p.rows[0].owner === '王刚' && _p.rows[1].owner === '徐哲'
    && _p.rows[0].code === 'CD-02-A-402-01' && _p.rows[1].code === 'CD-02-A-403-01']);
  /* 2026-12-28：录入空表新增大类列（联动类别），去名称列；解析须校验大类归属并用可读名生成点位名称 */
  const bigTbl = _tool.parseTable([
    '建筑,分区,大类,类别,序号,责任人',
    '1号库,A区,消防检查,灭火器,01,王刚',
    '1号库,A区,特种设备,叉车（电）,02,',
    '1号库,A区,特种设备,叉车（油）,03,',
    '1号库,A区,消防检查,叉车（电）,04,',
    '1号库,A区,错误大类,灭火器,05,',
    '1号库,A区,,叉车,06,'
  ].join('\n'), { park: 'CD', layout: cdLayout });
  ok.push(['大类列识别：合法归属通过、错配/未知大类跳过、含糊叉车给拆分提示',
    bigTbl.rows.length === 3
    && bigTbl.rows.map(function (x) { return x.code; }).join('|') === 'CD-01-A-403-01|CD-01-A-601-02|CD-01-A-604-03'
    && bigTbl.rows[0].name === '灭火器 1号库 A区 01'
    && bigTbl.rows[1].name === '叉车（电） 1号库 A区 02'
    && bigTbl.errors.length === 3
    && /与类别「叉车（电）」不符/.test(bigTbl.errors.join('|'))
    && /大类「错误大类」无法识别/.test(bigTbl.errors.join('|'))
    && /叉车已拆分为/.test(bigTbl.errors.join('|'))]);
  ok.push(['空表 16 类下拉齐全且大类—类别归属与字典一致',
    wbRows.slice(1).filter(function (x) { return x[7]; }).length === 16
    && new Set(wbRows.slice(1).map(function (x) { return x[7]; }).filter(Boolean)).size === 16
    && [0, 1, 2].every(function (i) { return wbRows[1 + i][6] === '消防检查'; })
    && [3, 4, 5, 6].every(function (i) { return wbRows[1 + i][6] === '特种设备'; })
    && [7, 8, 9].every(function (i) { return wbRows[1 + i][6] === '用电安全'; })
    && [10, 11, 12, 13].every(function (i) { return wbRows[1 + i][6] === '相关方'; })
    && [14, 15].every(function (i) { return wbRows[1 + i][6] === '场所'; })
    && wbRows[1][12] === '消火栓' && wbRows[3][12] === '水炮控制面板'
    && wbRows[1][13] === '叉车（电）' && wbRows[2][13] === '叉车（油）'
    && wbRows[1][14] === '配电房' && wbRows[3][14] === '配电箱'
    && wbRows[1][16] === '仓库' && wbRows[2][16] === '宿舍']);
  ok.push(['首页九宫格为四个模块+五个原业务项，点位台账保留',
    /key: 'b01'.*moduleId: 'B01'/.test(idxJs) && /key: 'b02'.*moduleId: 'B02'/.test(idxJs)
    && /key: 'b03'.*moduleId: 'B03'/.test(idxJs) && /key: 'b04'.*moduleId: 'B04'/.test(idxJs)
    && /key: 'member'.*text: '点位台账'/.test(idxJs) && /moduleCatalog\.modules/.test(idxJs) && /business-items/.test(idxWxml)]);
  ok.push(['首页一张图可展开（默认收起 + 标题折叠开关 + 样式就位）',
    /mapOpen: false/.test(idxJs) && /toggleMap: function/.test(idxJs)
    && /bindtap="toggleMap"/.test(idxWxml) && /wx:if="{{mapOpen}}"/.test(idxWxml)
    && /\.map-h\.fold/.test(idxWxss)]);

  // ⑫ 选择文件的隐私放行（2026-12-17 用户报「按选择文件导入也没反应」）
  // 官方口径：基础库 2.33.0 起（线上 2024-09-15 生效），chooseMessageFile 属
  // 「会收集用户信息」的接口，须先在后台隐私保护指引声明 scope 并调用
  // requirePrivacyAuthorize；否则 fail errno 112「api scope is not declared in
  // the privacy agreement」，且 success/fail 可能都不回调 → 现场「按了没反应」。
  const camSrc = fs.readFileSync('utils/camera.js', 'utf8');
  ok.push(['隐私放行已抽为通用能力并导出（相机与选文件共用）',
    /function requirePrivacy/.test(camSrc) && /requirePrivacy: requirePrivacy/.test(camSrc)]);
  ok.push(['选文件入口走隐私放行（未放行直接调 chooseMessageFile = 必失败）',
    /camera\.requirePrivacy\(/.test(ptsJs) && /requirePrivacyAuthorize/.test(camSrc)]);
  ok.push(['隐私放行有超时兜底（微信偶发 success/fail 均不回调）',
    /setTimeout\(function \(\) \{ fire\(ok\); \}, 12000\)/.test(camSrc)]);
  ok.push(['errno 112 归类为隐私问题并给可执行提示',
    /not declared/.test(ptsJs) && /需先同意隐私协议/.test(ptsJs)]);

  // ⑬ 可见模块四项已从代码抽离（2026-12-17 用户裁定归入安全标准化目录）
  // 背景：B01–B04 是自拟清单，与 GB/T 33000—2025 十大要素不对应，
  //      不应继续留在代码里充当权威定义；抽离记录见 安全标准化/02_目标体系/。
  const rcSrc = fs.readFileSync('utils/roster-config.js', 'utf8');
  const rsSrc = fs.readFileSync('utils/roster-service.js', 'utf8');
  ok.push(['可见模块四项已从 roster-config 抽离（不再持有 B01–B04 字典）',
    !/const VISIBLE_MODULES/.test(rcSrc) && !/VISIBLE_MODULES: VISIBLE_MODULES/.test(rcSrc)
    && !/label: '消防点检'/.test(rcSrc)]);
  ok.push(['抽离后仍能安全运行（legalModule 与 modules 均降级为不认旧编号）',
    /module-elements\.js/.test(rcSrc) && /module-elements\.js/.test(rsSrc)
    && /return false/.test(rcSrc)]);
  ok.push(['能力三档（管理/指挥/执行）不受抽离影响，仍在位',
    /role: 'leader'/.test(rcSrc) && /role: 'admin'/.test(rcSrc) && /role: 'worker'/.test(rcSrc)]);

  // ⑭ 负责人页改版 0.4.7.29（2026-12-17 用户裁定五项 + 四开关全开）
  const parkJs = fs.readFileSync('pages/park/park.js', 'utf8');
  const parkWxml = fs.readFileSync('pages/park/park.wxml', 'utf8');
  const parkWxss = fs.readFileSync('pages/park/park.wxss', 'utf8');
  /* 断言只认功能代码，不认注释（注释里会写「原「我的待办」」这类变更说明，属留痕不属功能） */
  const parkWxmlCode = parkWxml.replace(/<!--[\s\S]*?-->/g, '');
  const parkJsCode = parkJs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  ok.push(['区域责任栏改为按点检项目分组（bizAreas + 责任人胶囊）',
    /bizAreas/.test(parkJs) && /wx:for="\{\{bizAreas\}\}"/.test(parkWxml)
    && /class="own-chip/.test(parkWxml) && /\.own-chips/.test(parkWxss)]);
  ok.push(['「我的待办」改为「当日情况」（三条当日口径，无本月混入）',
    /当日情况/.test(parkWxmlCode) && !/我的待办/.test(parkWxmlCode)
    && /今日点检已完成/.test(parkJsCode) && /当日隐患上报/.test(parkJsCode) && /当日超期点位/.test(parkJsCode)]);
  ok.push(['月报页「分区域」卡已删除（口径并入点检项目责任）',
    !/<text class="t">分区域<\/text>/.test(parkWxmlCode)]);
  ok.push(['人员页保留名册但去掉分工明细（各人点数与库不再显示）',
    /<text class="t">名册<\/text>/.test(parkWxmlCode) && !/item\.points}} 个点位/.test(parkWxmlCode)
    && !/item\.areas}}/.test(parkWxmlCode)]);
  ok.push(['可见模块勾选已从表单与业务模块两处移除',
    !/可见模块/.test(parkWxmlCode.replace(/<b>本表不设可见模块<\/b>/g, ''))
    && !/formModules/.test(parkJsCode) && !/onFormModule/.test(parkJsCode)
    && !/class="rf-mods"/.test(parkWxmlCode)]);
  ok.push(['四个能力开关全部开启（roster 云函数已部署、visibleModules 全空不误过滤）',
    /const SELF_MANAGE = true/.test(rcSrc) && /const SHOW_REAL_TITLE = true/.test(rcSrc)
    && /const ASSIGN_FROM_CLOUD = true/.test(rcSrc) && /const FILTER_BY_MODULE = true/.test(rcSrc)]);

  // ⑮ 2026-12-22 管人/指派职责分离（方案A）+ 停用人员手机端隐藏 + 登记双匹配
  const rosterFnSrc = fs.readFileSync('cloudfunctions/roster/index.js', 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const registerFnSrc = fs.readFileSync('cloudfunctions/register/index.js', 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const assignJs = fs.readFileSync('pages/assign/assign.js', 'utf8');
  ok.push(['方案A：list 放行 leader/admin，add/update 仍仅 leader',
    /action === 'list'\) return \(a\.role === 'leader' \|\| a\.role === 'admin'\)/.test(rosterFnSrc)
    && /if \(actor\.role !== 'leader' && actor\.role !== 'admin'\)/.test(rosterFnSrc)
    && /action === 'add'\) return a\.role === 'leader'/.test(rosterFnSrc)
    && /action === 'update'\) return a\.role === 'leader'/.test(rosterFnSrc)]);
  ok.push(['新增人员手机号必填 + 登记姓名手机号双匹配',
    /新增人员须填写 11 位手机号/.test(rosterFnSrc) && /PHONE_MISMATCH/.test(registerFnSrc)
    && /entry\.phone/.test(registerFnSrc) && /新增人员须填写 11 位手机号/.test(parkJsCode)]);
  ok.push(['名册维护仅负责人可见、停用人员手机端不显示（云端保留记录）',
    /rosterManageOn: d\.role === store\.ROLE\.LEADER && rosterService\.on\(\)/.test(parkJsCode)
    && /r\.people\.filter\(function \(a\) \{ return a\.active !== false; \}\)/.test(parkJsCode)
    && /inactiveNames/.test(assignJs)]);
  try {
    const pdfGen = require('../cloudfunctions/qrpdf/pdf.js');
    ok.push(['标牌 PDF 版式按 12-11 实体标牌统一（顶带仅单位名/名称带区域前缀/A4 边距）',
      pdfGen.bandOf('CD-07-O-403-01', '蔡甸分公司') === '蔡甸分公司'
      && pdfGen.bandOf('CD-06-M-403-01', '蔡甸分公司') === '蔡甸分公司'
      && pdfGen.nameOf('CD-07-O-403-01', '灭火器 01') === '办公区 灭火器 01'
      && pdfGen.nameOf('CD-06-M-403-01', '灭火器 01') === '门房 灭火器 01'
      && pdfGen.bandOf('CD-90-A-902-001', '回落') === '回落'
      && pdfGen.MARGIN_X === 42.52 && pdfGen.MARGIN_Y === 38.27]);
    ok.push(['标牌可见文字 - / . / · 一律换空格、二维码编码不受影响',
      pdfGen.displayText('CD-07-O-403-01') === 'CD 07 O 403 01'
      && pdfGen.displayText('办公区 · 灭火器 01') === '办公区 灭火器 01'
      && pdfGen.displayText('微信扫码 · 开始点检') === '微信扫码 开始点检'
      && require('../cloudfunctions/qrpdf/qrcode.js').generate('CD-07-O-403-01').size === 21]);
    ok.push(['标牌全体字号较初版 +2pt（15/15/14/12）',
      pdfGen.FS.band === 15 && pdfGen.FS.code === 15 && pdfGen.FS.name === 14 && pdfGen.FS.bot === 12]);
    const qrIdxSrc = require('fs').readFileSync(path.join(__dirname, '..', 'cloudfunctions', 'qrpdf', 'index.js'), 'utf8');
    ok.push(['顶带用三园区工商全称（2026-12-22 最终口径，覆盖简称）',
      /P001:\s*'湖北汽车运输有限公司蔡甸分公司'/.test(qrIdxSrc)
      && /P002:\s*'湖北汽车运输有限公司东西湖分公司'/.test(qrIdxSrc)
      && /P003:\s*'湖北港口集团咸宁公路港有限公司'/.test(qrIdxSrc)
      && pdfGen.bandOf('CD-07-O-403-01', '湖北汽车运输有限公司蔡甸分公司') === '湖北汽车运输有限公司蔡甸分公司']);
    const probe = pdfGen.generate([
      { code: 'CD-07-O-403-01', name: '灭火器 01' },
      { code: 'CD-06-M-403-01', name: '灭火器 01' }
    ], { bandText: '蔡甸分公司' }).toString('latin1');
    const txts = [...probe.matchAll(/<([0-9A-Fa-f]+)> Tj/g)].map(function (m) {
      return Buffer.from(m[1], 'hex').swap16().toString('utf16le');
    });
    const flat = txts.join('').replace(/\s+/g, '');
    ok.push(['标牌 PDF 内容流顶带无区域名、名称带区域前缀、无横杠与间隔点',
      (flat.match(/蔡甸分公司/g) || []).length === 2
      && flat.indexOf('办公区灭火器01') >= 0 && flat.indexOf('门房灭火器01') >= 0
      && flat.indexOf('CD07O40301') >= 0 && flat.indexOf('微信扫码开始点检') >= 0
      && flat.indexOf('-') < 0 && flat.indexOf('·') < 0
      && flat.indexOf('蔡甸分公司·办公区') < 0 && flat.indexOf('蔡甸分公司·门房') < 0
      && probe.indexOf('/F1 15 Tf') >= 0 && probe.indexOf('/F1 14 Tf') >= 0 && probe.indexOf('/F1 12 Tf') >= 0]);
    // 逐字符定位的居中核验：每条文本首字左沿 + 末字右沿的中心 = 卡片中心
    const ctest = [];
    pdfGen.centeredText(ctest, '蔡甸分公司', 42.52, 255.12, 360, pdfGen.FS.band, '1 1 1');
    const firstX = Number(ctest[1].match(/Tf ([\d.]+) /)[1]);
    const lastX = Number(ctest[ctest.length - 1].match(/Tf ([\d.]+) /)[1]);
    ok.push(['标牌 PDF 文字逐字符定位严格居中',
      Math.abs((firstX + lastX + pdfGen.FS.band) / 2 - (42.52 + 255.12 / 2)) < 0.02]);
  } catch (e) { ok.push(['标牌 PDF 版式自检', false, String(e && e.message)]); }

  add(g, ok.filter(function (x) { return x[1]; }).length + '/' + ok.length + ' 条断言通过', ok.every(function (x) { return x[1]; }),
    ok.filter(function (x) { return !x[1]; }).map(function (x) { return x[0] + (x[2] ? ': ' + x[2] : ''); }).join('\n'));
})();

/* 12. 消防点检按类别码(std)子模板（2026-12-25 新增：403 灭火器 / 406 水炮控制面板） */
(function () {
  const g = group('消防点检按类别码子模板');
  const ok = [];
  let bd, store, inspSrc;
  try {
    bd = require('../utils/biz-data.js');
    store = require('../utils/store.js');
    inspSrc = fs.readFileSync(path.join(ROOT, 'utils', 'inspection.js'), 'utf8');
  } catch (e) { add(g, '模块加载', false, e.stack || String(e)); return; }
  const m = bd.itemsFor('fire', '403'), p = bd.itemsFor('fire', '406');
  const c = bd.itemsFor('fire', '402'), c0 = bd.itemsFor('fire');
  ok.push(['403 灭火器独立 6 项(m1-m6)且等级 3A/2B/1C',
    m.length === 6 && m.map(function (x) { return x.id; }).join(',') === 'm1,m2,m3,m4,m5,m6'
    && m.filter(function (x) { return x.lv === 'A'; }).length === 3
    && m.filter(function (x) { return x.lv === 'B'; }).length === 2
    && m.filter(function (x) { return x.lv === 'C'; }).length === 1]);
  ok.push(['406 水炮控制面板独立 6 项(p1-p6)且等级 3A/2B/1C',
    p.length === 6 && p.map(function (x) { return x.id; }).join(',') === 'p1,p2,p3,p4,p5,p6'
    && p.filter(function (x) { return x.lv === 'A'; }).length === 3
    && p.filter(function (x) { return x.lv === 'B'; }).length === 2
    && p.filter(function (x) { return x.lv === 'C'; }).length === 1]);
  ok.push(['402 消火栓与缺省 fire 仍沿用 c1-c5(向后兼容)',
    c.map(function (x) { return x.id; }).join(',') === 'c1,c2,c3,c4,c5'
    && c0.map(function (x) { return x.id; }).join(',') === 'c1,c2,c3,c4,c5']);
  ok.push(['403/406 异常标签与检查项同序且不混入 c 系标签',
    ['403', '406'].every(function (s) {
      const items = bd.itemsFor('fire', s), grps = bd.reasonGroups('fire', s);
      const allow = bd.reasonAllow('fire', s);
      return grps.length === items.length
        && grps.every(function (x, i) { return x.id === items[i].id && x.rs.length > 0; })
        && allow.every(function (t) { return bd.reasonGroups('fire').every(function (g) { return g.rs.indexOf(t) < 0; }); });
    })]);
  ok.push(['法规弹层按 std 分别下发且 402 不变',
    bd.lawFor('fire', '403').some(function (x) { return /GB 50444/.test(x.c); })
    && bd.lawFor('fire', '406').some(function (x) { return /GB 51427/.test(x.c); })
    && bd.lawFor('fire').some(function (x) { return /6\.2\.6/.test(x.c); })]);
  ok.push(['store 透传 std 且 A 级拍照由子模板判定',
    store.checklist('fire', '403').length > 0 && store.needPhoto('fire', '403') === true
    && store.needPhoto('fire', '406') === true
    && store.checklist('fire').reduce(function (n, x) { return n + x.items.length; }, 0) === 5]);
  ok.push(['提交校验按点位 std 取清单/标签/拍照',
    /itemIds\(r\.point\.biz, std\)/.test(inspSrc) && /reasonAllow\(r\.point\.biz, std\)/.test(inspSrc)
    && /needPhoto\(r\.point\.biz, std\)/.test(inspSrc)]);
  ok.push(['台账详情按点位 std 回放检查项文本',
    /store\.checklist\(biz, std\)/.test(fs.readFileSync(path.join(ROOT, 'pages', 'ledger', 'ledger.js'), 'utf8'))]);
  /* 2026-12-25 三表版：类别属性字典 + 主干固定 + 消防规格附表 */
  const attrSchema = require(path.join(ROOT, 'utils', 'attr-schema.js'));
  const fireSeed = require(path.join(ROOT, 'utils', 'fire-points-seed.js'));
  const pointsSrc = fs.readFileSync(path.join(ROOT, 'pages', 'points', 'points.js'), 'utf8');
  const pointsWxml = fs.readFileSync(path.join(ROOT, 'pages', 'points', 'points.wxml'), 'utf8');
  const attrRows = attrSchema.fireAttrRows(fireSeed.buildFireAreas());
  ok.push(['类别属性字典与消防附表结构一致',
    attrSchema.FIRE_HEADERS.length === 18 && attrSchema.FIRE_ATTR_DICT.length === 16 && attrRows.length === 278]);
  ok.push(['导出栏第一项三表版且主表与两表版同口径(A1)',
    /attrSchema\.FIRE_ATTR_DICT/.test(pointsSrc) && /attrSchema\.FIRE_SHEET_NAME/.test(pointsSrc)
    && /\['园区', '大类', '类别', '建筑', '分区', '序号', '责任人'\]/.test(pointsSrc)
    && /tool\.buildDictLists\(parkCode, '基础', 17\)/.test(pointsSrc)
    && /self\._shareXlsx\(wb\.sheets, o\.name \+ '\.xlsx', null, wb\.definedNames\)/.test(pointsSrc)]);
  /* 2026-12-28 A1：三表版与两表版共用字典清单/定义名/大类联动下拉，避免两套口径漂移 */
  const entrySeg = pointsSrc.slice(pointsSrc.indexOf('_entrySheets: function'), pointsSrc.indexOf('/* 两表版空表的下拉'));
  const entryTool = require('../utils/point-tool.js');
  const entryLists = entryTool.buildDictLists('CD', '基础', 17);
  const blankLists = entryTool.buildDictLists('CD', '基础表', 9);
  const entryDnNames = entryLists.definedNames.map(function (d) { return d.name; });
  const blankDnNames = blankLists.definedNames.map(function (d) { return d.name; });
  ok.push(['三表版与两表版共享清单定义名且大类联动一致(A1)',
    blankDnNames.join(',') === entryDnNames.join(',')
    && entryLists.definedNames.length === 8
    && entryLists.definedNames.every(function (d) {
      return /^OFFSET\('基础'!\$[A-Z]+\$2,0,0,MAX\(1,COUNTA\('基础'!\$[A-Z]+\$2:\$[A-Z]+\$\d+\)\),1\)$/.test(d.value);
    })
    && entrySeg.indexOf("['园区', '大类', '类别', '建筑', '分区', '序号', '责任人']") >= 0
    && /tool\.linkedCatValidations\(\{/.test(entrySeg)
    && /building: e\.buildings\.length \? 'D' : ''/.test(entrySeg)
    && /zone: e\.zones\.length \? 'E' : ''/.test(entrySeg)
    && /big: 'B', cat: 'C'/.test(entrySeg)
    && /definedNames: lists\.definedNames/.test(entrySeg)
    && entryTool.linkedCatValidations({ building: 'D', zone: 'E', big: 'B', cat: 'C' }, 70)
      .some(function (v) { return v.range === 'C2:C70' && v.formula === 'INDIRECT($B2)'; })
    && !/list: tool\.CAT_DICT\.map/.test(entrySeg)]);
  ok.push(['导入链路透传附表且文案为Excel',
    /payload\.attach\s*=/.test(pointsSrc) && /Excel 整批入云/.test(pointsWxml)]);
  const parsedFire = attrSchema.parseFireAttrRows(attrRows);
  ok.push(['277条消防附表规范解析且区分0与空',
    parsedFire.errors.length === 0 && Object.keys(parsedFire.patches).length === 277
    && parsedFire.patches['CD-01-A-403-01'].spec.g35 === 1
    && parsedFire.patches['CD-01-A-403-01'].spec.gun === undefined]);
  const bad402 = attrSchema.parseFireAttrRows([attrSchema.FIRE_HEADERS,
    ['X', 'CD-01-A-402-01', '消火栓', '1', '', '', '', '', '', '', '', '', '', '', '', '', '', '']]);
  ok.push(['非法规格(消火栓填干粉35KG)被字典拦截',
    bad402.errors.length > 0 && !bad402.patches['CD-01-A-402-01']]);
  ok.push(['空表下载显式传parkId避免PARK_AMBIGUOUS',
    /const baseData = require\('\.\.\/\.\.\/utils\/base-data\.js'\)/.test(pointsSrc)
    && /_parkIdOf: function/.test(pointsSrc)
    && /const payload = \{ action: 'makeXlsx', parkId: parkId \|\| this\._parkIdOf\(\)/.test(pointsSrc)]);
  const pass = ok.filter(function (x) { return x[1]; }).length;
  add(g, pass + '/' + ok.length + ' 条断言通过', pass === ok.length,
    ok.filter(function (x) { return !x[1]; }).map(function (x) { return x[0]; }).join('\n'));
})();

/* 10. datahub 云函数端到端链路（异步：真实云函数代码 + 内存版云端 SDK） */
function finish() {
  let failed = 0;
  console.log('衡智安小程序 · 预提交自检 ' + new Date().toISOString());
  results.forEach(function (g) {
    console.log('\n[' + g.name + ']');
    g.items.forEach(function (it) {
      console.log('  ' + (it.ok ? '[OK]   ' : '[FAIL] ') + it.label);
      if (!it.ok) { failed++; if (it.detail) console.log('         ' + it.detail.split('\n').join('\n         ')); }
    });
  });
  console.log('\n结果：' + (failed ? failed + ' 项失败' : '全部通过'));
  process.exitCode = failed ? 1 : 0;
}
(function () {
  const g = group('云端点位入云与扫码查询(datahub)');
  try {
    require('./datahub-e2e-test')().then(function (ok) {
      const pass = ok.filter(function (x) { return x[1]; }).length;
      add(g, pass + '/' + ok.length + ' 条断言通过', pass === ok.length,
        ok.filter(function (x) { return !x[1]; }).map(function (x) { return x[0]; }).join('\n'));
      finish();
    }).catch(function (e) {
      add(g, '端到端执行', false, e.stack || String(e));
      finish();
    });
  } catch (e) { add(g, '模块加载', false, e.stack || String(e)); finish(); }
})();
