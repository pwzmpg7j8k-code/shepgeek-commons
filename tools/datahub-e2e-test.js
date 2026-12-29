/**
 * tools/datahub-e2e-test.js —— datahub 云函数端到端链路测试（Node，零副作用）
 *
 * 用真实 cloudfunctions/datahub/index.js 代码 + 内存版 wx-server-sdk 跑完整链路：
 * 身份解析 / 点位入云 / 园区隔离 / 校验拒绝 / 扫码查询 / 停用禁检 / 编码占用。
 * 本机无真实云端，这是等价口径的离线验证；真实部署与真机验收仍须 A 机小安执行。
 * 不写磁盘、不碰云端、不发网络请求。返回 Promise<Array<[label, ok]>>。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FN_DIR = path.resolve(__dirname, '..', 'cloudfunctions', 'datahub');

function makeDB() {
  const seed = {
    OpenidRegistry: [
      { _id: 'r1', openid: 'admin1', name: '崔波' },
      { _id: 'r2', openid: 'admin2', name: '刘伟' },
      { _id: 'r3', openid: 'worker1', name: '徐哲' },
      { _id: 'r4', openid: 'cross', name: '跨园管理员' },
      { _id: 'r5', openid: 'nobind', name: '无绑定' }
    ],
    RoleMatrix: [
      { _id: 'm1', name: '崔波', role: 'admin', parkIds: ['P001'] },
      { _id: 'm2', name: '刘伟', role: 'admin', parkIds: ['P001'] },
      { _id: 'm3', name: '徐哲', role: 'worker', parkIds: ['P001'] },
      { _id: 'm4', name: '跨园管理员', role: 'admin', parkIds: ['P001', 'P002'] },
      { _id: 'm5', name: '无绑定', role: 'admin', parkIds: [] }
    ],
    pp_areas: [
      { _id: 'p2', key: '外园库', code: '99', parkId: 'P002', points: [{ c: 'YY-99-A-402-01', n: '外园消火栓', std: '402', disabled: false }] }
    ],
    pp_import_batches: []
  };
  let seq = 1000;
  const db = {
    command: {},
    collection: function (name) {
      if (!store[name]) store[name] = [];
      return {
        where: function (q) {
          function get(n, sk) {
            const rows = store[name].filter(function (d) {
              return Object.keys(q || {}).every(function (k) { return d[k] === q[k]; });
            }).slice(sk || 0, (sk || 0) + (n || 1000));
            return Promise.resolve({ data: rows });
          }
          return {
            skip: function (sk) { return { limit: function (n) { return { get: function () { return get(n, sk); } }; } }; },
            limit: function (n) { return { get: function () { return get(n, 0); } }; },
            get: function () { return get(1000, 0); }
          };
        },
        doc: function (id) {
          return { update: function (o) {
            const d = store[name].find(function (x) { return x._id === id; });
            if (d) Object.assign(d, o.data);
            return Promise.resolve({ stats: { updated: d ? 1 : 0 } });
          } };
        },
        add: function (o) {
          const doc = Object.assign({ _id: 'id' + (seq++) }, o.data);
          store[name].push(doc);
          return Promise.resolve({ _id: doc._id });
        }
      };
    }
  };
  const store = seed;
  return { store: store, db: db };
}

/* 离线等价 xlsx 读侧：只解析 qrpdf/xlsx.js 生成的 store ZIP + inlineStr 工作表，
   供端到端测试验证「云端生成 → 云端解析 → 汉字反查」闭环，不进入生产代码。 */
function decodeXml(s) {
  return String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}
function readStoreZip(buf) {
  const out = {};
  let off = 0;
  while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034B50) {
    const nameLen = buf.readUInt16LE(off + 26), extraLen = buf.readUInt16LE(off + 28);
    const csize = buf.readUInt32LE(off + 18);
    const name = buf.toString('utf8', off + 30, off + 30 + nameLen);
    const start = off + 30 + nameLen + extraLen;
    out[name] = buf.slice(start, start + csize).toString('utf8');
    off = start + csize;
  }
  return out;
}
function parseSheetXml(xml) {
  const rows = [];
  const rowRe = /<row r="(\d+)">([\s\S]*?)<\/row>/g;
  let m;
  while ((m = rowRe.exec(xml))) {
    const cells = [];
    const cRe = /<c r="([A-Z]+)\d+"[^>]*>(?:<is><t[^>]*>([\s\S]*?)<\/t><\/is>)?<\/c>/g;
    let c;
    while ((c = cRe.exec(m[2]))) {
      const idx = c[1].charCodeAt(0) - 65;
      while (cells.length < idx) cells.push('');
      cells[idx] = decodeXml(c[2] || '');
    }
    rows.push(cells);
  }
  return rows;
}
const xlsxReadMock = {
  read: function (buf) {
    const files = readStoreZip(buf);
    const names = [];
    const nameRe = /<sheet name="([^"]+)"/g;
    let m;
    while ((m = nameRe.exec(files['xl/workbook.xml'] || ''))) names.push(decodeXml(m[1]));
    const sheets = {};
    names.forEach(function (n, i) { sheets[n] = { __rows: parseSheetXml(files['xl/worksheets/sheet' + (i + 1) + '.xml'] || '') }; });
    return { SheetNames: names, Sheets: sheets };
  },
  utils: { sheet_to_json: function (ws) { return ws.__rows || []; } }
};

module.exports = function runDatahubE2E() {
  let currentOpenid = '';
  const cfg = makeDB();
  const store = cfg.store;
  const cloudMock = {
    DYNAMIC_CURRENT_ENV: 'mock-env', init: function () {},
    getWXContext: function () { return { OPENID: currentOpenid }; },
    database: function () { return cfg.db; }
  };
  const sandbox = {
    require: function (p) {
      if (p === 'wx-server-sdk') return cloudMock;
      if (p === './data-hub.js') return require(path.join(FN_DIR, 'data-hub.js'));
      if (p === './attr-schema.js') return require(path.join(FN_DIR, 'attr-schema.js'));
      if (p === 'xlsx') return xlsxReadMock;   // 离线等价读侧：解析 qrpdf 零依赖生成的 store ZIP
      return require(p);
    },
    module: { exports: {} }, exports: {}, Buffer: Buffer, Date: Date, Math: Math,
    String: String, Array: Array, Object: Object, Number: Number, Promise: Promise, console: console
  };
  sandbox.exports = sandbox.module.exports;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(FN_DIR, 'index.js'), 'utf8'), sandbox);
  const fn = sandbox.module.exports;

  const rows3 = [
    { parkId:'P001', area:'2号库', building:'02', zone:'A', deviceName:'消火栓01', categoryCode:'402', pointCode:'CD-02-A-402-01', biz:'fire', place:'A区01' },
    { parkId:'P001', area:'2号库', building:'02', zone:'A', deviceName:'消火栓02', categoryCode:'402', pointCode:'CD-02-A-402-02', biz:'fire', place:'A区02' },
    { parkId:'P001', area:'2号库', building:'02', zone:'B', deviceName:'灭火器01', categoryCode:'403', pointCode:'CD-02-B-403-01', biz:'fire', place:'B区01' }
  ];
  function p1areas() { return store.pp_areas.filter(function (a) { return a.parkId === 'P001'; }); }
  function p1points() { return p1areas().reduce(function (n, a) { return n + a.points.length; }, 0); }
  const ok = [];
  function chk(label, cond) { ok.push([label, !!cond]); }

  return (async function () {
    currentOpenid = 'admin1';
    let r = await fn.main({ action:'importPoints', rows: rows3 });
    chk('P001管理员导入3条', r.ok && r.written === 3 && p1points() === 3);
    r = await fn.main({ action:'importPoints', rows: [Object.assign({}, rows3[0], { parkId:'P002', pointCode:'CD-02-A-402-09' })] });
    chk('伪造parkId被云端覆盖为P001', r.ok && r.parkId === 'P001' && p1points() === 4);
    r = await fn.main({ action:'importPoints', parkId:'P002', rows: [rows3[0]] });
    chk('P001管理员指定P002被拒', !r.ok && r.error === 'PARK_DENIED');
    currentOpenid = 'worker1';
    r = await fn.main({ action:'importPoints', rows: [rows3[0]] });
    chk('worker导入被拒', !r.ok && r.error === 'ROLE_DENIED');
    currentOpenid = 'nobind';
    r = await fn.main({ action:'importPoints', rows: [rows3[0]] });
    chk('无parkIds绑定被拒', !r.ok && r.error === 'NO_PARK_BINDING');
    currentOpenid = 'admin1';
    const before = p1points();
    r = await fn.main({ action:'importPoints', rows: [rows3[0], Object.assign({}, rows3[0])] });
    chk('批内重复编码拒绝且不写库', !r.ok && r.error === 'VALIDATION_FAIL' && p1points() === before);
    r = await fn.main({ action:'importPoints', rows: [Object.assign({}, rows3[0], { categoryCode:'999', pointCode:'CD-02-A-402-99' })] });
    chk('未知类别拒绝且不写库', !r.ok && r.error === 'VALIDATION_FAIL' && p1points() === before);
    r = await fn.main({ action:'importPoints', rows: [Object.assign({}, rows3[0], { deviceName:'篡改' })] });
    chk('已投用编码改写被拒不覆盖', !r.ok && r.error === 'CODE_IN_USE' && p1points() === before);
    r = await fn.main({ action:'queryPointByCode', pointCode:'cd-02-a-402-01' });
    chk('扫码定位P001点位', r.ok && r.point.pointCode === 'CD-02-A-402-01' && r.point.parkId === 'P001' && r.canCheck === true);
    r = await fn.main({ action:'queryPointByCode', pointCode:'YY-99-A-402-01' });
    chk('P001身份扫P002码查不到', !r.ok && r.error === 'POINT_NOT_FOUND');
    currentOpenid = 'cross';
    store.pp_areas.find(function (a) { return a.parkId === 'P002'; }).points[0].disabled = true;
    r = await fn.main({ action:'queryPointByCode', pointCode:'YY-99-A-402-01', parkId:'P002' });
    chk('停用点位canCheck=false', r.ok && r.canCheck === false && r.reason === 'POINT_DISABLED');
    r = await fn.main({ action:'queryPointByCode', pointCode:'CD-02-A-402-02' });
    chk('跨园管理员可见双园', r.ok && r.point.parkId === 'P001');
    currentOpenid = 'nobind';
    r = await fn.main({ action:'queryPointByCode', pointCode:'CD-02-A-402-02' });
    chk('无parkIds查询默认拒绝', !r.ok && r.error === 'NO_PARK_BINDING');
    // 分页断言：造 105 个区域，目标点位放在第 105 个区域（原 limit(100) 会漏查）
    currentOpenid = 'admin1';
    for (let i = 0; i < 105; i++) {
      store.pp_areas.push({ _id:'bulk'+i, key:'批量库'+i, parkId:'P001',
        points:(i === 104 ? [{ c:'CD-BULK-402-99', n:'末页消火栓', std:'402', disabled:false }] : []) });
    }
    r = await fn.main({ action:'queryPointByCode', pointCode:'CD-BULK-402-99' });
    chk('超过100区域末页点位可查(分页不漏)', r.ok && r.point && r.point.pointCode === 'CD-BULK-402-99');
    // listPoints 断言：只读列云端点位库（取消本地层后清单来源）
    r = await fn.main({ action:'listPoints' });
    chk('listPoints列出P001全部点位', r.ok && Array.isArray(r.points) && r.points.some(function (p) { return p.code === 'CD-BULK-402-99'; }));
    chk('listPoints返回parkIds限域', r.ok && r.parkIds.indexOf('P001') >= 0 && r.parkIds.indexOf('P002') < 0);
    chk('listPoints不返回外园点位', r.ok && !r.points.some(function (p) { return p.parkId === 'P002'; }));
    currentOpenid = 'cross';
    r = await fn.main({ action:'listPoints', parkId:'P002' });
    chk('listPoints跨园管理员可列P002', r.ok && r.points.some(function (p) { return p.parkId === 'P002'; }));
    r = await fn.main({ action:'listPoints', parkId:'P001' });
    chk('listPoints指定P001只读P001', r.ok && r.parkIds.length === 1 && r.parkIds[0] === 'P001' && !r.points.some(function (p) { return p.parkId === 'P002'; }));
    currentOpenid = 'nobind';
    r = await fn.main({ action:'listPoints' });
    chk('listPoints无绑定默认拒绝', !r.ok && r.error === 'NO_PARK_BINDING');
    currentOpenid = 'admin1';
    r = await fn.main({ action:'whatever' });
    chk('未知action被拒', !r.ok && r.error === 'BAD_ACTION');
    chk('导入批次已留痕', store.pp_import_batches.length === 2);

    // ===== 三表版：类别属性附表（消防规格与台账）解析与只补空回填 =====
    const attrSchema = require(path.join(FN_DIR, 'attr-schema.js'));
    const fireHead = attrSchema.FIRE_HEADERS;
    const attachFire = {
      sheet: attrSchema.FIRE_SHEET_NAME,
      rows: [fireHead,
        ['XF-2号库-B区-403-01', 'CD-02-B-403-01', '灭火器', '1', '2', '0', '',
         '钢印001', '2025-06-01', '', '2030-06-01', '正常', '正常', '正常', '否', '相符', '0231', '']]
    };
    r = await fn.main({ action: 'importPoints', rows: [rows3[2]], attach: attachFire });
    chk('附表按二维码编号补齐已有点位规格与台账', r.ok && r.written === 0 && r.patched === 1
      && (function () {
        const p = p1areas().reduce(function (a, d) { return a.concat(d.points); }, [])
          .find(function (x) { return x.c === 'CD-02-B-403-01'; });
        return p && p.spec && p.spec.g35 === 1 && p.spec.g4 === 2 && p.spec.w3 === 0
          && p.stamp === '钢印001' && p.prod === '2025-06-01' && p.nextDue === '2030-06-01' && p.pressure === '正常';
      })());
    const attachOverwrite = JSON.parse(JSON.stringify(attachFire));
    attachOverwrite.rows[1][3] = '9';
    attachOverwrite.rows[1][7] = '改钢印';
    r = await fn.main({ action: 'importPoints', rows: [rows3[2]], attach: attachOverwrite });
    chk('附表只补空不覆盖已有规格与钢印', r.ok && (function () {
      const p = p1areas().reduce(function (a, d) { return a.concat(d.points); }, [])
        .find(function (x) { return x.c === 'CD-02-B-403-01'; });
      return p && p.spec.g35 === 1 && p.stamp === '钢印001';
    })());
    const attachBad = JSON.parse(JSON.stringify(attachFire));
    attachBad.rows[1] = fireHead.map(function () { return ''; });
    attachBad.rows[1][0] = 'XF-2号库-A区-402-01';
    attachBad.rows[1][1] = 'CD-02-A-402-01';
    attachBad.rows[1][2] = '消火栓';
    attachBad.rows[1][3] = '1';   // 消火栓不得填干粉35KG
    r = await fn.main({ action: 'importPoints', rows: [rows3[0]], attach: attachBad });
    chk('非法规格(消火栓填干粉35KG)整批拒绝', !r.ok && r.error === 'ATTACH_VALIDATION_FAIL');
    r = await fn.main({ action: 'listPoints' });
    chk('listPoints只读回传点位spec与台账', r.ok && (function () {
      const p = r.points.find(function (x) { return x.code === 'CD-02-B-403-01'; });
      return p && p.spec && p.spec.g35 === 1 && p.stamp === '钢印001';
    })());

    // ===== qrpdf 云函数权限测试：仅 admin、parkIds 限域、不信任客户端园区信息 =====
    const QR_DIR = path.resolve(__dirname, '..', 'cloudfunctions', 'qrpdf');
    const qcloud = Object.assign({}, cloudMock, {
      uploadFile: function () { return Promise.resolve({ fileID: 'mock-file-id' }); },
      getTempFileURL: function () { return Promise.resolve({ fileList: [{ tempFileURL: 'mock-url' }] }); }
    });
    const qbox = {
      require: function (p) {
        if (p === 'wx-server-sdk') return qcloud;
        if (p === './pdf.js') return { generate: function () { return Buffer.from('%PDF-1.4 mock'); } };
        if (p === './xlsx.js') return require(path.join(QR_DIR, 'xlsx.js'));
        return require(p);
      },
      module: { exports: {} }, exports: {}, Buffer: Buffer, Date: Date, Math: Math,
      String: String, Array: Array, Object: Object, Number: Number, Promise: Promise, console: console
    };
    qbox.exports = qbox.module.exports;
    vm.createContext(qbox);
    vm.runInContext(fs.readFileSync(path.join(QR_DIR, 'index.js'), 'utf8'), qbox);
    const qrfn = qbox.module.exports;
    const pdfRows = [{ code: 'CD-02-A-402-01', name: '消火栓01' }];
    currentOpenid = 'worker1';                       // worker 不是 admin
    r = await qrfn.main({ action: 'makePdf', rows: pdfRows });
    chk('qrpdf拒绝worker(非admin)', !r.ok && r.error === 'ROLE_DENIED');
    currentOpenid = 'nobind';                        // admin 但无 parkIds
    r = await qrfn.main({ action: 'makePdf', rows: pdfRows });
    chk('qrpdf拒绝无园区绑定', !r.ok && r.error === 'NO_PARK_BINDING');
    currentOpenid = 'admin1';                        // P001 单园区 admin
    r = await qrfn.main({ action: 'makePdf', parkId:'P002', rows: pdfRows });
    chk('qrpdf拒绝跨园区parkId', !r.ok && r.error === 'PARK_DENIED');
    currentOpenid = 'cross';
    r = await qrfn.main({ action:'makePdf', rows: pdfRows });
    chk('qrpdf多园区未指定被拒', !r.ok && r.error === 'PARK_AMBIGUOUS');
    currentOpenid = 'admin1';
    r = await qrfn.main({ action: 'makePdf', rows: pdfRows });
    chk('qrpdf单园区admin可出码', r.ok && !!r.fileID);
    // ===== 全 Excel 闭环：qrpdf.makeXlsx 生成 → datahub.parseFile 读取 → 汉字反查 =====
    const xlsxBuf = require(path.join(QR_DIR, 'xlsx.js')).buildXlsx([
      { name: '基础', rows: [['建筑码', '建筑名称'], ['01', '1号库']] },
      { name: '统一输入导出', rows: [
        ['园区', '类别', '建筑', '分区', '序号', '名称', '责任人'],
        ['蔡甸分公司', '配电房', '1号库', 'A区', '01', '一级配电房', '张晨']
      ], validations: [{ range: 'A2:A70', list: ['蔡甸分公司'] }] }
    ]);
    currentOpenid = 'worker1';
    r = await qrfn.main({ action: 'makeXlsx', sheets: [{ name: 'T', rows: [['a']] }] });
    chk('makeXlsx拒绝worker(非admin)', !r.ok && r.error === 'ROLE_DENIED');
    currentOpenid = 'admin1';
    const qrx = await qrfn.main({ action: 'makeXlsx', fileName: '蔡甸点位统一录入表.xlsx',
      sheets: [{ name: '基础', rows: [['建筑码', '建筑名称'], ['01', '1号库']] },
        { name: '统一输入导出', rows: [
          ['园区', '类别', '建筑', '分区', '序号', '名称', '责任人'],
          ['蔡甸分公司', '配电房', '1号库', 'A区', '01', '一级配电房', '张晨']
        ], validations: [{ range: 'A2:A70', list: ['蔡甸分公司'] }] }] });
    chk('makeXlsx生成带下拉xlsx', qrx.ok && !!qrx.fileID && /\.xlsx$/.test(qrx.fileName));
    const px = await fn.main({ action: 'parseFile', dataBase64: xlsxBuf.toString('base64') });
    chk('parseFile读取xlsx并优先业务表', px.ok && px.sheet === '统一输入导出'
      && px.rows.length === 2 && px.rows[1][4] === '01');
    const threeBuf = require(path.join(QR_DIR, 'xlsx.js')).buildXlsx([
      { name: '基础', rows: [['建筑码', '建筑名称'], ['01', '1号库']] },
      { name: '统一输入导出', rows: [
        ['园区', '类别', '建筑', '分区', '序号', '名称', '责任人'],
        ['蔡甸分公司', '灭火器', '1号库', 'A区', '01', '灭火器 A区01', '张晨']
      ] },
      { name: '消防规格与台账', rows: [fireHead, attachFire.rows[1]] }
    ]);
    const px3 = await fn.main({ action: 'parseFile', dataBase64: threeBuf.toString('base64') });
    chk('parseFile三表版同时解出主表与消防属性附表', px3.ok && px3.sheet === '统一输入导出'
      && px3.attach && px3.attach.sheet === '消防规格与台账' && px3.attach.rows.length === 2);
    return ok;
  })();
};
