/**
 * utils/data-hub.js —— 数据交换中心 · 纯数据层（零副作用）
 *
 * 边界（2026-12-16）：
 *   1. 点位主表沿用 pp_areas：按库整片存（主键 key=库名，points 内嵌），
 *      **不新建 points 表**，避免两套点位主表互不一致（技术设计第 24 行）。
 *   2. 蔡甸试点 277 条既有消防点位归属 P001 —— 老板 2026-12-16 拍板的口径。
 *      本模块只在「运行/测试时」对内存数据补 parkId，不改种子源文件、不写生产库。
 *   3. 台账导出按 RoleMatrix.parkIds 与行级 parkId 双重隔离，缺省 parkIds=[] 一律拒绝。
 *   4. filings 导出只认新套字段（filingNo/crew/status …），旧套 no/type/workers 不参与。
 *
 * 本文件不 require 云端 SDK、不发 wx.cloud 调用、不读写数据库，可直接被 selftest 在 Node 加载。
 */
'use strict';

/* 全系统统一 12 类业务 / 16 个类别码 / 5 个大类（2026-12-28 用户确认落地）；
   与 utils/point-tool.js 的 CAT_NAMES / CAT_BIZ / CAT_BIGS 同口径，两份 data-hub.js 必须逐字节一致。
   402 统一为「消火栓」，与 277 条存量点位 cat 字段一致；
   601 原「叉车（场内车辆）」自 2026-12-28 起拆为 601 叉车（电）/ 604 叉车（油，沿用 forklift 模板）；
   703 配电箱为新增类别（沿用 electric_cab 模板）。 */
var CATEGORY = {
  '402': { name: '消火栓', biz: 'fire', checkModule: '消防点检', big: '消防检查' },
  '403': { name: '灭火器', biz: 'fire', checkModule: '消防点检', big: '消防检查' },
  '406': { name: '水炮控制面板', biz: 'fire', checkModule: '消防点检', big: '消防检查' },
  '601': { name: '叉车（电）', biz: 'forklift', checkModule: '叉车（场内车辆）', big: '特种设备' },
  '604': { name: '叉车（油）', biz: 'forklift', checkModule: '叉车（场内车辆）', big: '特种设备' },
  '602': { name: '电梯', biz: 'lift', checkModule: '电梯', big: '特种设备' },
  '603': { name: '压力容器', biz: 'vessel', checkModule: '压力容器', big: '特种设备' },
  '701': { name: '配电房', biz: 'electric_room', checkModule: '配电房', big: '用电安全' },
  '702': { name: '配电柜', biz: 'electric_cab', checkModule: '配电柜', big: '用电安全' },
  '703': { name: '配电箱', biz: 'electric_cab', checkModule: '配电箱', big: '用电安全' },
  '801': { name: '承租户', biz: 'tenant', checkModule: '承租户', big: '相关方' },
  '802': { name: '临时施工方', biz: 'contractor', checkModule: '临时施工方', big: '相关方' },
  '901': { name: '餐饮', biz: 'dining', checkModule: '餐饮', big: '相关方' },
  '902': { name: '安全培训', biz: 'training', checkModule: '安全培训', big: '相关方' },
  '501': { name: '仓库', biz: 'warehouse', checkModule: '仓库', big: '场所' },
  '502': { name: '宿舍', biz: 'dorm', checkModule: '宿舍', big: '场所' }
};

/* 蔡甸试点默认归属；parkId 内部编号 P+三位数字，显示码（CD/DXH/XN）不参与隔离 */
var DEFAULT_PARK = 'P001';
var PARK_ID_RE = /^P\d{3}$/;

/* 园区清单（2026-12-17 用户确认）：园区唯一权威源，与 utils/base-data.js 的 PARKS 同口径。
   本文件是纯数据层、不依赖小程序端，故在此自带一份；两边必须同步，改一处就改两处。
   name=工商全称（对外一律用全称），short=界面简称，code=编号首段用的园区码。
   P004/P005 后续按实际情况增加，只加一行即可。 */
var PARKS = [
  { parkId: 'P001', name: '湖北汽车运输有限公司蔡甸分公司', short: '蔡甸分公司', code: 'CD' },
  { parkId: 'P002', name: '湖北汽车运输有限公司东西湖分公司', short: '东西湖分公司', code: 'DXH' },
  { parkId: 'P003', name: '湖北港口集团咸宁公路港有限公司', short: '咸宁公路港', code: 'XN' }
];

/* 按 parkId 取园区；取不到回落到 P001 */
function parkOf(parkId) {
  var id = String(parkId || '').trim().toUpperCase();
  for (var i = 0; i < PARKS.length; i++) if (PARKS[i].parkId === id) return PARKS[i];
  return PARKS[0];
}

/* parks 园区表字段结构（仅定义，不落库、不部署——部署须老板逐次下指令） */
var PARKS_SCHEMA = {
  collection: 'parks',
  primaryKey: 'parkId',
  fields: {
    parkId:    { type: 'string',  required: true,  immutable: true, note: '内部隔离键，建立后不修改' },
    parkName:  { type: 'string',  required: true,  note: '园区工商全称，如 湖北汽车运输有限公司蔡甸分公司' },
    parkCode:  { type: 'string',  required: true,  note: '园区显示码 如 CD/DXH/XN，仅显示与编码，不用于隔离' },
    status:    { type: 'string',  required: true,  values: ['active', 'disabled'] },
    createdAt: { type: 'string',  required: true },
    updatedAt: { type: 'string',  required: true }
  },
  seed: { parkId: 'P001', parkName: '湖北汽车运输有限公司蔡甸分公司', parkCode: 'CD', status: 'active' },
  list: PARKS.map(function (p) { return { parkId: p.parkId, parkName: p.name, parkCode: p.code, status: 'active' }; })
};

/* RoleMatrix 成员园区权限字段（扩展现有 name/role/title/active，不动原字段）
   三件事口径（老板 2026-12-16 确认）：
   1. 映射放这里：RoleMatrix.parkIds。
   2. 权限判定：按当前登录身份对应的 parkIds。身份须由云端 OpenidRegistry→RoleMatrix
      解析得到，不接受客户端传来的 parkId——客户端可伪造，云端必须重新取得并校验。
   3. 谁能改：第一阶段老板确认、小安按一次性明确授权写入；域管理员只读，
      不得把自己扩展到别的园区。后续维护交更高一级"平台超级管理员"（当前项目尚无此角色）。 */
var PARKIDS_SCHEMA = {
  collection: 'RoleMatrix',
  field: 'parkIds',
  type: 'string[]',
  note: '该成员可访问的 parkId 列表；缺省=[]=无园区权限（默认拒绝）',
  sourceOfTruth: '云端身份(OpenidRegistry→RoleMatrix)，不接受客户端 parkId',
  writePolicy: '第一阶段老板确认、小安按授权写入；域管理员只读；后续交平台超级管理员',
  initialBindings: [
    { parkId: 'P001', parkName: '湖北汽车运输有限公司蔡甸分公司', parkCode: 'CD' },
    /* 人员→园区：绑的是「人所在哪个园区」，不是角色权限范围。跨园区只给平台统筹人刘伟。 */
    { name: '刘伟', parkIds: ['P001', 'P002', 'P003'] },
    { name: '崔波', parkIds: ['P001'] }, { name: '熊凯', parkIds: ['P001'] }, { name: '张璟晶', parkIds: ['P001'] },
    { name: '秦磊', parkIds: ['P001'] },
    { name: '徐哲', parkIds: ['P001'] }, { name: '潘健', parkIds: ['P001'] }, { name: '高雪露', parkIds: ['P001'] },
    { name: '刘涛', parkIds: ['P001'] }, { name: '辜雅思', parkIds: ['P001'] }, { name: '王刚', parkIds: ['P001'] }
  ],
  examples: {
    singlePark: ['P001'],
    crossPark:  ['P001', 'P002']
  }
};

/* 老板确认的初始园区/管理员绑定关系（本地设计数据 + 测试夹具）。
   注：真实写入 RoleMatrix.parkIds 由小安按一次性授权在生产库执行，小智只做代码与本地测试。 */
var INITIAL_PARK_BINDINGS = {
  parks: PARKS.map(function (p) { return { parkId: p.parkId, parkName: p.name, parkCode: p.code }; }),
  /* 与 initialBindings 同口径：刘伟跨三园区，其余 10 人（均在蔡甸）只绑 P001 */
  identities: [
    { name: '刘伟', parkIds: ['P001', 'P002', 'P003'] },
    { name: '崔波', parkIds: ['P001'] }, { name: '熊凯', parkIds: ['P001'] }, { name: '张璟晶', parkIds: ['P001'] },
    { name: '秦磊', parkIds: ['P001'] },
    { name: '徐哲', parkIds: ['P001'] }, { name: '潘健', parkIds: ['P001'] }, { name: '高雪露', parkIds: ['P001'] },
    { name: '刘涛', parkIds: ['P001'] }, { name: '辜雅思', parkIds: ['P001'] }, { name: '王刚', parkIds: ['P001'] }
  ]
};

/* filings 新套导出列（旧套 no/type/workers/cert 一律不导出） */
var FILINGS_EXPORT_FIELDS = [
  '备案编号', '作业类别', '作业单位', '作业地点', '作业级别', '票证编号',
  '开始时间', '结束时间', '报备人', '报备时间', '负责人',
  '作业人员', '证件后四位', '状态'
];
var FILING_STATUS_CN = { active: '生效', closed: '已归档', void: '已作废' };

function normalizePark(parkId) {
  return typeof parkId === 'string' && PARK_ID_RE.test(parkId.trim()) ? parkId.trim() : '';
}

/* 测试夹具专用：对 pp_areas 内存种子数据补 parkId（不改入参），库文档与内嵌 points 同时打标记。
   这里的 DEFAULT_PARK 回落仅为离线自检构造夹具而保留；生产导入严禁调用本函数——
   生产路径 importPoints 一律走 validateImport(stamped, parkId)，缺/非法 parkId 直接拒绝，
   绝不静默归入 P001（见 selftest「生产导入缺/非法园区必须拒绝」断言）。 */
function withParkSeed(areas, parkId) {
  var pid = normalizePark(parkId) || DEFAULT_PARK;
  return (areas || []).map(function (a) {
    var o = Object.assign({}, a, { parkId: pid });
    o.points = (a.points || []).map(function (p) {
      return Object.assign({}, p, { parkId: pid });
    });
    return o;
  });
}

/* 园区隔离：只保留 parkId 完全相等的行；无有效园区→默认拒绝，返回空 */
function filterByPark(rows, parkId) {
  var pid = normalizePark(parkId);
  if (!pid) return [];
  return (rows || []).filter(function (r) { return !!r && r.parkId === pid; });
}

/* 从 RoleMatrix 成员取合法 parkIds，缺省/脏值剔除。
   member 必须是云端已解析的登录身份，不得直接用客户端入参。 */
function parkIdsOf(member) {
  if (!member) return [];
  var arr = member.parkIds;
  return Array.isArray(arr) ? arr.filter(function (x) { return !!normalizePark(x); }) : [];
}

/* 单个成员是否有权访问某园区 */
function canAccessPark(member, parkId) {
  var pid = normalizePark(parkId);
  if (!pid) return false;
  return parkIdsOf(member).indexOf(pid) >= 0;
}

/* 按成员 parkIds 过滤混合数据（导出用）：缺省 parkIds=[] 无权限→空 */
function filterForMember(rows, member) {
  var ids = parkIdsOf(member);
  if (!ids.length) return [];
  return (rows || []).filter(function (r) { return !!r && ids.indexOf(r.parkId) >= 0; });
}

/* 统一点位对象 → pp_areas 库文档数组（按 area 分组，points 内嵌；不产出独立 points 记录） */
function rowsToAreas(rows, parkId) {
  var pid = normalizePark(parkId);
  if (!pid) return { areas: [], errors: ['园区编号缺失或不合法（应形如 P001）'] };
  var groups = {}, order = [], errors = [], seen = {};
  (rows || []).forEach(function (r, i) {
    var line = '第' + (i + 1) + '行';
    var code = String(r.pointCode || '').trim().toUpperCase();
    var cat = CATEGORY[String(r.categoryCode || '').trim()];
    if (!code) { errors.push(line + ' 缺点位编号'); return; }
    if (!cat) { errors.push(line + ' 未知类别码 ' + r.categoryCode); return; }
    if ((r.biz || cat.biz) !== cat.biz) { errors.push(line + ' 类别码与业务模块不符'); return; }
    if (seen[code]) { errors.push(line + ' 点位编码重复 ' + code); return; }
    seen[code] = true;
    var key = String(r.area || r.building || '未分区').trim() || '未分区';
    if (!groups[key]) {
      groups[key] = { key: key, code: String(r.building || '').trim(), owner: '', parkId: pid, points: [] };
      order.push(key);
    }
    groups[key].points.push({
      n: String(r.deviceName || '').trim(),
      c: code,
      std: String(r.categoryCode).trim(),
      pn: '',
      place: String(r.place || '').trim(),
      cat: cat.name,
      biz: cat.biz,
      cycle: String(r.cycle || '').trim(),
      owner: String(r.owner || '').trim(),
      done: false, disabled: false, last: '',
      zone: String(r.zone || '').trim().toUpperCase(),
      spec: {}, stamp: '',
      prod: String(r.productionDate || '').trim(),
      nextDue: String(r.nextDue || '').trim(),
      pressure: '', body: '', seal: '', blocked: '', conclusion: '', photo: '',
      remark: String(r.remark || '').trim(),
      parkId: pid
    });
  });
  return { areas: order.map(function (k) { return groups[k]; }), errors: errors };
}

/* pp_areas 库文档 → 点位台账行（展开内嵌 points，带上库名与 parkId），可按园区过滤 */
function flattenAreas(areas, parkId) {
  var out = [];
  (areas || []).forEach(function (a) {
    (a.points || []).forEach(function (p) {
      out.push(Object.assign({}, p, {
        areaKey: a.key,
        areaCode: a.code,
        parkId: a.parkId || p.parkId || ''
      }));
    });
  });
  return parkId ? filterByPark(out, parkId) : out;
}

/* 新套 filings → 导出表行（expandCrew=true 时一人一行，默认一备案一行聚合人员） */
function mapFilings(filings, opt) {
  opt = opt || {};
  var rows = [];
  (filings || []).forEach(function (f) {
    var crew = Array.isArray(f.crew) ? f.crew : [];
    var names = crew.map(function (c) { return c && c.name ? c.name : ''; }).filter(Boolean).join('、');
    var certs = crew.map(function (c) { return c && c.certTail ? c.name + '/' + c.certTail : ''; }).filter(Boolean).join('、');
    var base = {
      '备案编号': f.filingNo || '',
      '作业类别': f.cat || '',
      '作业单位': f.unit || '',
      '作业地点': f.place || '',
      '作业级别': f.level || '',
      '票证编号': f.ticket || f.filingNo || '',
      '开始时间': f.startAt || '',
      '结束时间': f.endAt || '',
      '报备人': f.filedBy || '',
      '报备时间': f.filedAt || '',
      '负责人': f.leader || '',
      '作业人员': names,
      '证件后四位': certs,
      '状态': FILING_STATUS_CN[f.status] || f.status || ''
    };
    if (f.parkId) base['园区编号'] = f.parkId;
    if (opt.expandCrew && crew.length) {
      crew.forEach(function (c) {
        rows.push(Object.assign({}, base, {
          '作业人员': c.name || '', '证件后四位': c.certTail || '', '工种': c.job || ''
        }));
      });
    } else {
      rows.push(base);
    }
  });
  return rows;
}

/* 点位导入校验：必填 / parkId 归属 / 重复编码 / 未知类别码 / 类别与业务匹配 */
function validateImport(rows, parkId) {
  var pid = normalizePark(parkId);
  var errors = [], seen = {}, ok = [];
  if (!pid) errors.push('园区编号缺失或不合法（应形如 P001）');
  (rows || []).forEach(function (r, i) {
    var line = '第' + (i + 1) + '行';
    if (!pid) return;
    if (normalizePark(r.parkId) !== pid) { errors.push(line + ' parkId 不属当前园区'); return; }
    var code = String(r.pointCode || '').trim().toUpperCase();
    if (!code) { errors.push(line + ' 缺点位编号'); return; }
    var cat = CATEGORY[String(r.categoryCode || '').trim()];
    if (!cat) { errors.push(line + ' 未知类别码 ' + r.categoryCode); return; }
    if ((r.biz || cat.biz) !== cat.biz) { errors.push(line + ' 类别码与业务模块不符'); return; }
    if (seen[code]) { errors.push(line + ' 点位编码重复 ' + code); return; }
    seen[code] = true;
    ok.push(Object.assign({}, r, { pointCode: code }));
  });
  return { ok: errors.length === 0, rows: ok, errors: errors };
}

module.exports = {
  CATEGORY: CATEGORY,
  DEFAULT_PARK: DEFAULT_PARK,
  PARKS: PARKS,
  parkOf: parkOf,
  PARKS_SCHEMA: PARKS_SCHEMA,
  PARKIDS_SCHEMA: PARKIDS_SCHEMA,
  INITIAL_PARK_BINDINGS: INITIAL_PARK_BINDINGS,
  FILINGS_EXPORT_FIELDS: FILINGS_EXPORT_FIELDS,
  FILING_STATUS_CN: FILING_STATUS_CN,
  normalizePark: normalizePark,
  withParkSeed: withParkSeed,
  filterByPark: filterByPark,
  parkIdsOf: parkIdsOf,
  canAccessPark: canAccessPark,
  filterForMember: filterForMember,
  rowsToAreas: rowsToAreas,
  flattenAreas: flattenAreas,
  mapFilings: mapFilings,
  validateImport: validateImport
};
