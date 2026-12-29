// 数据层（v0.4.5：消防点检 + 危险作业备案与安全告知书签署 + 身份登记）
// 2026-12-04 用户裁定：本园区无锅炉，锅炉检查项、锅炉点位、锅炉编号一并移除。
//
// 本文件在原型阶段同时承担「本地服务端」职责：角色、归属、状态机、幂等、
// 编号规则、检查项集合一律在此判定，页面只负责展示与收集输入。
// 接入真实后端后，本文件对应服务端的接口层，判定逻辑应原样迁到服务端重做一遍，
// 前端只保留提示文案，不得用前端校验代替服务端校验。
//
// 相对 v0.3.6 的判定变化（对应巡检报告 P0/P1）：
//   P0-1 A 级隐患由域管理员初审、园区负责人终审，签字人均不得为上报人或点位责任人
//   P0-2 状态跳转显式声明前置状态，closed 为终态
//   P0-4 检查项集合以本文件定义为准，不接受调用方传入的数量
//   P0-5 同一点位同一自然日只入账一笔（点位编码 + 日期 幂等键）
//   P0-6 扫码点检仅限网格员，域管理员无点检入口
//   P0-7 只能接受发给自己的任务消息
//   P1-1 不再用「被拦截过」冒充「规则已验证」，改为反例断言（见 selfTest）
//   P1-2 隐患单号按当日日期 + 当日流水生成
//   P1-3 单点改派校验点位与区域停用状态
//   P1-8 完成率排除已停用区域
//   P1-9 超期数按「已指派 + 未完成 + 超过检查周期」实算
//
// 相对 v0.3.7 的判定变化（0.3.7 整改说明核对后的补充）：
//   S-1 扫码会话：scan() 成功才写入会话，submitCheck / reportHazard 校验同一人、
//       同一点位、30 分钟内的会话，缺失返回 NOT_SCANNED（v0.3.7 只校验责任人）
//   S-2 reportHazard 补区域停用、点位停用校验（v0.3.7 只校验责任人）
//   S-3 存储键改为稳定键 + 旧键迁移，版本号变化不再清库（v0.3.7 升版即 blank()）
//   S-4 退回整改时给上报人推送消息，携带单据号，网格员由消息进入自行整改重报

const KEY = 'yxa_park_patrol';
const LEGACY_KEYS = ['yxa_park_patrol_v037', 'yxa_park_patrol_v036'];
const VERSION = '0.4.7.53';
const BASE_VERSION = '0.3.6';

/* ================================================================
   0.4.7.12 P0：点检记录分片存储
   背景：全部业务数据写在单 key yxa_park_patrol 里，小程序单 key 上限 1MB。
   实测（69 点位、单条 307 字节、满日 21KB）：第 52 天写入即抛 exceed 1MB，
   其后 save 静默失败，点检记录不再落盘，重启即丢；且同步水位同在这个 key，
   写失败等于水位不前进，每次冷启动重复拉同一批。
   方案：checks 按「半月」分片存放（yxa_checks_YYYY-MM-H1/H2），主键只留轻量实体。
   加载窗口 = 当月 + 上月：台账页最大时间窗是「本月」，跨月 7 天窗需上月末尾；
   更早的分片仍留在本机磁盘，只是不载入内存——证据不删、容量不爆。
   ================================================================ */
const CHECK_SHARD_PREFIX = 'yxa_checks_';
const SHARD_WINDOW_MONTHS = 2;      // 当月 + 上月

/* 记录归属的分片：优先用 day（YYYY-MM-DD），缺失时退回 time 前 10 位 */
function checkPeriod(c) {
  const day = (c && (c.day || String(c.time || '').slice(0, 10))) || '';
  const m = /^(\d{4}-\d{2})-(\d{2})/.exec(day);
  if (!m) {
    const t = ymdDash();
    return t.slice(0, 7) + '-' + (Number(t.slice(8, 10)) <= 15 ? 'H1' : 'H2');
  }
  return m[1] + '-' + (Number(m[2]) <= 15 ? 'H1' : 'H2');
}
function shardWindow(nowMs) {
  const d = nowMs ? new Date(nowMs) : new Date();
  const list = [];
  for (let i = 0; i < SHARD_WINDOW_MONTHS; i++) {
    const t = new Date(d.getFullYear(), d.getMonth() - i, 1);
    const ym = t.getFullYear() + '-' + pad2(t.getMonth() + 1);
    list.push(ym + '-H1', ym + '-H2');
  }
  return list;
}
function readShard(p) {
  try {
    const s = wx.getStorageSync(CHECK_SHARD_PREFIX + p);
    return (isObj(s) && Array.isArray(s.list)) ? s.list : [];
  } catch (e) { return []; }
}
function writeShard(p, list) {
  wx.setStorageSync(CHECK_SHARD_PREFIX + p, { period: p, updatedAt: Date.now(), list: list });
}
function checkKeyOf(c) { return (c && (c.id || c.key)) || ''; }
/* 按主键去重合并：先到者优先（迁移时以主键内已有数据为准） */
function mergeChecks(a, b) {
  const seen = {}, out = [];
  (a || []).concat(b || []).forEach(function (c) {
    if (!isObj(c)) return;
    const k = checkKeyOf(c);
    if (k && seen[k]) return;
    if (k) seen[k] = 1;
    out.push(c);
  });
  return out;
}
/* 每个分片键最多存多少：半月量实测约 315KB（69 点位），点位扩到 200 仍在安全区 */
function clearAllCheckShards() {
  try {
    const info = wx.getStorageInfoSync ? wx.getStorageInfoSync() : null;
    const keys = (info && info.keys) || [];
    keys.forEach(function (k) {
      if (String(k).indexOf(CHECK_SHARD_PREFIX) === 0) {
        try { wx.removeStorageSync(k); } catch (e) { /* 忽略 */ }
      }
    });
  } catch (e) { /* 忽略 */ }
}

/* 2026-12-11：蔡甸园区消防设施 277 条真实点位种子（外置数据文件，随定稿表更新只改数据文件） */
const fireSeed = require('./fire-points-seed.js');
/* 0.4.7.7 优化：业务静态数据外移至 biz-data.js（检查项/法规/告知书/交底模板），模板更新只改数据文件 */
const bizdata = require('./biz-data.js');
/* 0.4.8 模块化切片 A：基础数据（企业/园区/人员/编码字典）外移到 base-data.js。
   以同名 const 引用，取值与对外导出均不变；换园区时只改数据文件。 */
const baseData = require('./base-data.js');
const CHECK_ITEMS = bizdata.CHECK_ITEMS;
const DORM_CHECK_ITEMS = bizdata.DORM_CHECK_ITEMS;
const DINING_CHECK_ITEMS = bizdata.DINING_CHECK_ITEMS;
const FORKLIFT_CHECK_ITEMS = bizdata.FORKLIFT_CHECK_ITEMS;
const LIFT_CHECK_ITEMS = bizdata.LIFT_CHECK_ITEMS;
const VESSEL_CHECK_ITEMS = bizdata.VESSEL_CHECK_ITEMS;
const WAREHOUSE_CHECK_ITEMS = bizdata.WAREHOUSE_CHECK_ITEMS;
const ELECTRIC_ROOM_CHECK_ITEMS = bizdata.ELECTRIC_ROOM_CHECK_ITEMS;
const ELECTRIC_CAB_CHECK_ITEMS = bizdata.ELECTRIC_CAB_CHECK_ITEMS;
const TENANT_CHECK_ITEMS = bizdata.TENANT_CHECK_ITEMS;
const CONTRACTOR_CHECK_ITEMS = bizdata.CONTRACTOR_CHECK_ITEMS;
const TRAINING_CHECK_ITEMS = bizdata.TRAINING_CHECK_ITEMS;
const itemsFor = bizdata.itemsFor;
const reasonGroups = bizdata.reasonGroups;
const reasonAllow = bizdata.reasonAllow;
const LAW_REF = bizdata.LAW_REF;
const lawFor = bizdata.lawFor;
const NOTICE_TEMPLATES = bizdata.NOTICE_TEMPLATES;
const BRIEFINGS = bizdata.BRIEFINGS;


/* 园区概况 / 工商信息 / 消防风险四色分布：基础数据见 base-data.js，取值与来源说明同该文件。 */
const PARK_PROFILE = baseData.PARK_PROFILE;
const CORP = baseData.CORP;
const RISK_MIX = baseData.RISK_MIX;

/* 0.4.7.22：园区清单下沉到 base-data.js（园区唯一权威源）。
   页面、云函数副本、文档一律从这里取名，不再各处硬写「蔡甸物流园/蔡甸分公司」等旧称。
   当前本机园区 = P001；多园区后由云端身份 parkIds 决定，此处只是显示缺省。 */
const PARKS = baseData.PARKS;
const CURRENT_PARK_ID = baseData.CURRENT_PARK_ID;

/* 按 parkId 取园区（取不到回落到当前园区）；展示层用 short，导出/单据用 name */
function parkOf(parkId) {
  const id = String(parkId || '').trim().toUpperCase();
  const hit = PARKS.filter(function (p) { return p.parkId === id; })[0];
  return hit || PARKS.filter(function (p) { return p.parkId === CURRENT_PARK_ID; })[0] || PARKS[0] || {};
}
/* 2026-12-17 任务2 修复链：库级归属字段 parkId。
   云端 datahub 的 listPoints / queryPointByCode 一律按 parkId 过滤查询，
   库文档缺该字段则永远查不到（云端存量与本地新建必须都带）。
   园区清单已定稿，当前仅蔡甸 P001 有数据，故统一补 P001。 */
function withParkId(areas) {
  return (areas || []).map(function (a) {
    if (!isObj(a)) return a;
    if (!a.parkId) a.parkId = CURRENT_PARK_ID;
    return a;
  });
}
function currentPark() { return parkOf(CURRENT_PARK_ID); }

function riskMix() { return { i1: RISK_MIX.i1, i2: RISK_MIX.i2, i3: RISK_MIX.i3, i4: RISK_MIX.i4, total: RISK_MIX.total, from: RISK_MIX.from }; }


/* GUEST（0.4.2 新增）：未登记或登记失效的访问者。只可浏览，不可点检、不可管理。
   0.4.4-r13：五档身份，LEADER 只做 A 级单终审，不与 ADMIN 共用权限。
   角色枚举与人员名册均为基础数据，见 base-data.js（取值不变）。 */
const ROLE = baseData.ROLE;
const ACCOUNTS = baseData.ACCOUNTS;
const PEOPLE = ACCOUNTS.filter(function (a) { return a.role === ROLE.WORKER; })
  .map(function (a) { return a.name; });

// 管理视图权限：域管理员 + 开发者（开发者首期与域管理员同视图，权限边界待现场讨论后再细分）
function isAdminRole(r) { return r === ROLE.ADMIN || r === ROLE.LEADER || r === ROLE.DEV; }
// 园区负责人：全区域只读 + A 级单终审，不初审、不销 B 级
function isLeaderRole(r) { return r === ROLE.LEADER; }
// 域管理员侧（含开发者演示）：初审 A 级、销 B 级、指派与催办
function isManagerRole(r) { return r === ROLE.ADMIN || r === ROLE.DEV; }

// 岗位显示名：按姓名取 ACCOUNTS 里的 title，取不到时按角色兜底
function titleOf(role, name) {
  if (role === ROLE.GUEST) return '未登记';
  const hit = ACCOUNTS.filter(function (a) { return a.name === name; })[0];
  /* 0.4.7.16：本地名单与云端实际角色不一致时（如刘伟被临时设为 admin），按实际角色显示 */
  if (hit && hit.role === role) return hit.title;
  if (role === ROLE.DEV) return '开发者';
  if (role === ROLE.LEADER) return '园区负责人';
  return role === ROLE.WORKER ? '网格员' : '域管理员';
}

/* 显示用职务名（2026-12-16，接线层）：优先读身份里云端存的真实职务名
   （负责人现场标什么就显示什么——董事长/总经理/电工…），读不到时回落 titleOf。
   受 roster-config.SHOW_REAL_TITLE 开关控制：
   - 开关关（默认）→ 直接返回 titleOf(role, name)，与改造前一字不差，现场零影响；
   - 开关开 → 用 d.identity.title（whoami 已从云端 title 写入），真名优先。
   只用于界面展示，不参与任何权限判定，权限一律认 role 编号。 */
function displayTitle(d, role, name) {
  try {
    const rc = require('./roster-config.js');
    if (rc && rc.SHOW_REAL_TITLE && isObj(d) && isObj(d.identity)) {
      const real = String(d.identity.title || '').trim();
      if (real && real !== '未登记') return real;
    }
  } catch (e) { /* 配置读取失败 → 回落 titleOf */ }
  return titleOf(role, name);
}

/* 写入当前身份的可见模块（A 方案接线层，仅供 app.js 身份同步调用）。
   归一化后写回 d.identity.visibleModules 并落盘；不碰 role/权限。 */
function setIdentityModules(list) {
  try {
    const rc = require('./roster-config.js');
    const mods = rc && rc.normalizeModules ? rc.normalizeModules(list) : (Array.isArray(list) ? list : []);
    const d = load();
    if (!d || !isObj(d.identity)) return;
    d.identity.visibleModules = mods;
    save(d);
  } catch (e) { /* 写入失败静默 */ }
}

// 按姓名查角色由下方 roleOf 提供（原实现已存在，此处不再重复定义）

/* 身份落地（0.4.2）：把「当前是谁」写进数据层。
   id 为空或角色非法 → 一律降为 GUEST，绝不沿用上一次的真人身份。
   参数：{ name, role, title, verified, source, at }  source: cloud | cache | none */
function applyIdentity(d, id) {
  if (!isObj(d)) return d;
  const LEGAL = [ROLE.ADMIN, ROLE.LEADER, ROLE.WORKER, ROLE.DEV];
  const p = id || {};
  const okName = typeof p.name === 'string' ? p.name : '';
  const okRole = LEGAL.indexOf(p.role) >= 0 ? p.role : '';
  if (okName && okRole) {
    d.currentUser = okName;
    d.role = okRole;
  } else {
    d.currentUser = '';
    d.role = ROLE.GUEST;
  }
  d.identity = {
    verified: !!p.verified,
    source: p.source || 'none',
    name: okName,
    title: okName && okRole ? (p.title || titleOf(okRole, okName)) : '未登记',
    /* 可见模块（A 方案接线层）：由身份同步在开关开时从云端名册补齐。
       缺省为空数组=不限制，向后兼容，不影响老数据。 */
    visibleModules: Array.isArray(p.visibleModules) ? p.visibleModules.slice() : [],
    at: p.at || '',
  };
  save(d);
  return d;
}

// 当前是否未登记（GUEST）：页面据此置灰入口、拦住点检与管理动作
function isGuest(d) {
  return !isObj(d) || d.role === ROLE.GUEST || !d.currentUser;
}

/* 库名映射与编码字典：基础数据见 base-data.js */
const LIB_NAME = baseData.LIB_NAME;
const CODE_DICT = baseData.CODE_DICT;


function noticeTemplate(id) { return NOTICE_TEMPLATES.filter(function (x) { return x.id === id; })[0]; }

// 动火/高处/吊装必须选作业级别（修订建议第四节）
const NOTICE_CAT_LEVEL = { dh: true, gc: true, dz: true };

// 新增作业备案单（修订建议第四节 4+2 字段）。备案号 = 纸票编号——票本编号管控的唯一抓手，
// 同一编号只允许备案一次（第八节唯一性校验）。
function addFiling(data) {
  const d = load();
  data = data || {};
  const tpl = noticeTemplate(data.cat);
  if (!tpl) return deny('BAD_CAT', '作业类别必须是八类特殊作业之一');
  if (!data.unit || !String(data.unit).trim()) return deny('NO_UNIT', '作业单位必填（从相关方名录选择）');
  if (!data.ticket || !String(data.ticket).trim()) return deny('NO_TICKET', '票证编号必填——编号是照片与纸票一一对应的唯一抓手');
  if (!data.place || !String(data.place).trim()) return deny('NO_PLACE', '作业地点/点位必填');
  if (!data.startAt || !String(data.startAt).trim() || !data.endAt || !String(data.endAt).trim()) return deny('NO_TIME', '作业起止时间必填');
  if (NOTICE_CAT_LEVEL[data.cat] && (!data.level || !String(data.level).trim())) return deny('NO_LEVEL', tpl.name + '必须选择作业级别');
  const ticket = String(data.ticket).trim();
  if ((d.filings || []).some(function (f) { return f.ticket === ticket; })) return deny('TICKET_DUP', '票证编号 ' + ticket + ' 已备案过，同一编号只允许备案一次');
  const crew = (data.crew || []).filter(function (c) { return c && c.name && String(c.name).trim(); }).map(function (c) {
    return { name: String(c.name).trim(), job: String(c.job || '普工').trim() || '普工', certTail: String(c.certTail || '').trim(), present: true };
  });
  if (!crew.length) return deny('NO_CREW', '至少录入一名作业人员（姓名/工种/证件后四位）');
  const f = {
    filingNo: ticket, cat: data.cat,
    unit: String(data.unit).trim(), place: String(data.place).trim(),
    level: data.level ? String(data.level).trim() : '',
    ticket: ticket,
    startAt: String(data.startAt).trim(), endAt: String(data.endAt).trim(),
    filedBy: d.currentUser, filedAt: new Date().toISOString(),
    leader: data.leader ? String(data.leader).trim() : '',
    crew: crew,
    status: 'active',
  };
  d.filings.push(f);
  log(d, '新增作业备案 ' + f.filingNo + '（' + tpl.name + '，' + f.unit + '，' + crew.length + ' 人）');
  save(d);
  return { filing: f };
}

// 讲解过快阈值：少于 90 秒标记 fast_flag，首次点击只提示、二次才提交（R5）
const NOTICE_FAST_SEC = 90;

// 异常原因标签字典（V1.0 §5.5：异常项必须选择字典标签）：基础数据见 base-data.js
const REASON_DICT = baseData.REASON_DICT;

// 隐患等级：A 级域管理员初审、园区负责人终审，B 级可自改自复
const HAZARD_LEVEL = { A: 'A 级 · 初审＋终审', B: 'B 级 · 可自改自复' };

const CYCLE_DAYS = 30;          // 消防器材月检周期
const REPAIR_MIN_LEN = 15;      // 整改说明最少字数
const REPAIR_MIN_GAP = 5 * 60 * 1000;  // 退回后最短自复间隔（毫秒）
const SCAN_TTL = 30 * 60 * 1000;       // 扫码会话有效期（毫秒）

// 隐患状态机：只允许下列跳转，closed 为终态
/* A 级走初审与终审两段：wait → first → closed；B 级仍 wait → closed。
   两档都可以从 wait/first 退回 back，再由原上报人重报回到 wait。 */
const HZ_FLOW = {
  wait: ['first', 'closed', 'back'],
  first: ['closed', 'back'],
  back: ['wait'],
  closed: [],
};

function pad2(n) { return ('0' + n).slice(-2); }
function pad3(n) { return ('00' + n).slice(-3); }
/* 0.4.7.7：单号设备位——多台设备同一天各自建单不再撞号。
   格式 H-YYYYMMDD-001-A：日期段仍是业务日，流水段仍是本机当日序号，末位是设备位。
   设备位首次随机取一个字母后随数据持久化，此后固定；字母表去掉 I/O，避免与数字 1/0 混淆。 */
const DEV_SLOT_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
function devSlot(d) {
  if (!isObj(d.counters)) d.counters = { hz: {} };
  const cur = d.counters.dev;
  if (typeof cur === 'string' && DEV_SLOT_LETTERS.indexOf(cur) >= 0) return cur;
  const pick = DEV_SLOT_LETTERS.charAt(Math.floor(Math.random() * DEV_SLOT_LETTERS.length));
  d.counters.dev = pick;
  return pick;
}
/* 单号唯一入口：流水段按本机当日计数器递增，末位拼设备位 */
function nextHzId(d) {
  const day = ymd();
  if (!isObj(d.counters.hz)) d.counters.hz = {};
  const n = (d.counters.hz[day] || 0) + 1;
  d.counters.hz[day] = n;
  return 'H-' + day + '-' + pad3(n) + '-' + devSlot(d);
}
function stamp(d0) {
  const d = d0 || new Date();
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}
function ymd(d0) {
  const d = d0 || new Date();
  return '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate());
}
function ymdDash(d0) {
  const d = d0 || new Date();
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}
function monthEnd(d0) {
  const d = d0 || new Date();
  const e = new Date(d.getFullYear(), d.getMonth() + 1, 0);
  return pad2(e.getMonth() + 1) + '-' + pad2(e.getDate());
}
function deny(code, msg) { return { error: msg, code: code }; }
function now() { return Date.now(); }
function roleOf(name) {
  const r = ACCOUNTS.filter(function (a) { return a.name === name; })[0];
  return r ? r.role : '';
}

function mkPoints(lib, count, owner, doneCount) {
  const pts = [];
  for (let i = 1; i <= count; i++) {
    const fire = i % 2 === 0;
    const std = fire ? '402' : '403';
    /* 2026-12-11：按定稿表《消防器材现场录入表_（定）》编号口径统一，点位流水末段改为 2 位
       （如 CD-01-A-403-01）。pad3 仍供隐患单号 nextHzId 等使用，勿全局替换。 */
    const sn = pad2(i);
    pts.push({
      n: (fire ? '消火栓' : '灭火器') + ' ' + sn,
      c: 'CD-' + lib + '-A-' + std + '-' + sn,
      std: std,
      pn: 'XF-' + LIB_NAME[lib] + '-A区-' + std + '-' + sn,
      place: LIB_NAME[lib] + ' A区 ' + (fire ? '消火栓' : '灭火器') + ' ' + sn + ' 号位',
      cat: fire ? '消火栓' : '灭火器',
      biz: 'fire',
      cycle: '月检',
      owner: owner || '',
      done: i <= (doneCount || 0),
      disabled: false,
      last: i <= (doneCount || 0) ? '2026-11-20' : '',
    });
  }
  return pts;
}

/* 特种设备点位（2026-11-30 落地锅炉）已于 2026-12-04 移除：本园区无锅炉，
   mkBoilers 不再生成任何点位；编号 501 作废，货梯 502 / 压力容器 503 仍预留。 */

function blank() {
  const d = {
    version: VERSION,
    baseVersion: BASE_VERSION,
    /* 0.4.2 起默认不再借用真人身份：未认人即为访客，由启动同步（whoami）落地真实身份 */
    role: ROLE.GUEST,
    currentUser: '',
    identity: { verified: false, source: 'none', name: '', title: '未登记', at: '' },
    /* 0.4.4：演示身份（开发者按层级试看各档屏面用的临时身份，退出即还原本人） */
    demo: { on: false, role: '', name: '', saved: null, at: 0 },
    /* 2026-12-11：8 个建筑库 277 条真实点位（1-5号库 + 门房/办公区/车棚），按库整库指派。
       旧版为 68 条演示种子，已由 fire-points-seed.js 的定稿数据替换。 */
    areas: withParkId(fireSeed.buildFireAreas()),
    messages: [],
    checks: [],
    hazards: [],
    filings: [
      {
        id: 'F-2026-0037', no: 'DH-2026-0037', type: 'dh', level: '高',
        unit: '武汉××建设工程有限公司', place: '2号库 A区 管廊支架焊接',
        ticket: 'DH-2026-0289', start: '11-30 09:00', end: '11-30 17:00',
        workers: [
          { name: '张建国', job: '电焊工', cert: '4201**89', present: true },
          { name: '李伟', job: '普工', cert: '4201**35', present: true },
          { name: '王胜利', job: '指挥', cert: '4201**62', present: true },
        ],
      },
      {
        id: 'F-2026-0041', no: 'YD-2026-0041', type: 'yd', level: '中',
        unit: '××机电安装工程部', place: '1号库 A区 临时配电',
        ticket: 'YD-2026-0117', start: '11-30 13:00', end: '11-30 16:00',
        workers: [
          { name: '赵德才', job: '电工', cert: '4201**17', present: true },
          { name: '孙立', job: '普工', cert: '4201**44', present: true },
        ],
      },
    ],
    notices: [],
    // 最简作业备案单（修订建议第四节 4+2 字段 + 人员名单；本模块只读，由备案模块维护——暂缺，先挂一张演示单）
    filings: [
      {
        filingNo: 'DH-2026-0037', cat: 'dh',
        unit: '武汉鼎盛机电安装有限公司', place: '3号库东侧室外场地',
        level: '二级动火', ticket: 'DH-2026-0037',
        startAt: '2026-11-30 08:00', endAt: '2026-11-30 12:00',
        filedBy: '崔波', filedAt: '2026-11-30 07:20', leader: '陈刚',
        crew: [
          { name: '李伟', job: '焊工', certTail: '0237', present: true },
          { name: '张强', job: '普工', certTail: '1121', present: true },
          { name: '王海', job: '普工', certTail: '3058', present: true },
          { name: '刘志', job: '普工', certTail: '4406', present: false },
        ],
        status: 'active',
      },
    ],
    scans: {},
    counters: { hz: {}, notice: 0, briefing: 0 },
    flowStep: 0,
    logs: [],
  };
  // 安全培训月检点位（2026-12-02 落地，方案 A 双入口）：综合楼独立区，标准编号段 902，
  // 扫码码值 TR-M-001（无实体码，由「安全培训」格免扫直达；点检路径与消防完全同源）。
  d.areas.push({
    key: '综合楼', code: '90', owner: '', should: 0, done: 0, over: 0, disabled: false, pushed: false,
    parkId: CURRENT_PARK_ID,   /* 2026-12-17 任务2：库级归属，云端按 parkId 过滤查询点位 */
    points: [{
      n: '安全培训月检', c: 'CD-90-A-902-001', scanCode: 'TR-M-001', std: '902',
      pn: 'PX-综合楼-902-001', place: '综合楼 安全培训月检', cat: '培训',
      biz: 'training', cycle: '月检', owner: '', done: false, disabled: false, last: '',
    }],
  });
  // 2026-12-11：移除旧版「3号库逾期未检」演示 hack——真实点位 last 一律以定稿表为准，不再篡改。
  d.areas.forEach(function (a) { recalc(a); });
  log(d, '版本 ' + VERSION + ' 初始化（基线 ' + BASE_VERSION + '）');
  return d;
}

function isObj(x) { return !!x && typeof x === 'object' && !Array.isArray(x); }

// 跨版本迁移：只补字段、不重建、不清库。任何版本升级都必须走这里。
// 结构损坏到无法修复（没有区域数据）时才返回 null，由 load() 重建演示数据。
function migrate(d) {
  if (!isObj(d) || !Array.isArray(d.areas) || !d.areas.length) return null;
  if (!isObj(d)) return null;
  const from = d.version || 'unknown';
  if (!d.role) d.role = ROLE.GUEST;
  if (!d.currentUser) d.currentUser = '';
  if (!isObj(d.identity)) d.identity = { verified: false, source: 'none', name: '', title: '未登记', at: '' };
  /* 演示页已下线：历史本机若残留 demo.on=true 会拦截 whoami 核验、卡在假身份。
     升级时强制归零，确保账号按云端真实角色恢复。 */
  d.demo = { on: false, role: '', name: '', saved: null, at: 0 };

  d.areas.forEach(function (a) {
    if (!isObj(a)) return;
    /* 2026-12-17 任务2 修复链：历史本机的库文档补 parkId（云端按 parkId 过滤查询点位） */
    if (!a.parkId) a.parkId = CURRENT_PARK_ID;
    if (!Array.isArray(a.points)) a.points = [];
    a.points.forEach(function (p) {
      if (!isObj(p)) return;
      p.owner = p.owner || '';
      p.done = !!p.done;
      p.disabled = !!p.disabled;
      p.last = p.last || '';
      p.biz = p.biz || 'fire';
      p.cat = p.cat || '消火栓';
      p.cycle = p.cycle || '月检';
      p.n = p.n || ('点位 ' + p.c);
      p.pn = p.pn || p.c;
      p.place = p.place || '';
      p.std = p.std || '402';
    });
    /* 2026-12-04 用户裁定本园区无锅炉：老库里残留的锅炉点位就地剔除，
       不做停用保留，避免器材清单与应检数继续带出锅炉。区域应检数随后由 recalc 重算。 */
    if (a.points.some(function (p) { return isObj(p) && p.biz === 'boiler'; })) {
      a.points = a.points.filter(function (p) { return !(isObj(p) && p.biz === 'boiler'); });
    }
    a.disabled = !!a.disabled;
    a.pushed = !!a.pushed;
    a.owner = a.owner || '';
    /* 0.4.7.1：指派版本号，整片指派后 +1，用于跨设备判断「这次指派是否已被覆盖」 */
    a.assignRev = typeof a.assignRev === 'number' ? a.assignRev : 0;
    a.assignedAt = a.assignedAt || '';
  });

  if (!Array.isArray(d.messages)) d.messages = [];
  if (!Array.isArray(d.logs)) d.logs = [];
  migrateLogs(d);                                   /* 0.4.7.1：旧字符串日志转结构化对象 */
  if (!Array.isArray(d.checks)) d.checks = [];
  /* 0.4.7.1：点检记录主键由 key 统一为 id（契约：一个字段说了算） */
  d.checks.forEach(function (c) { if (isObj(c) && !c.id && c.key) c.id = c.key; });
  if (!Array.isArray(d.hazards)) d.hazards = [];
  migrateParkCode(d);                               /* 0.4.7.2：园区码 01 → CD，本机旧数据就地改写 */
  if (!isObj(d.counters)) d.counters = { hz: {} };
  if (!isObj(d.counters.hz)) d.counters.hz = {};
  if (typeof d.counters.notice !== 'number') d.counters.notice = 0;
  if (!Array.isArray(d.notices)) d.notices = [];
  if (!Array.isArray(d.filings)) d.filings = [];
  if (!Array.isArray(d.briefings)) d.briefings = [];   // 0.4.1-r4：安全交底单
  if (typeof d.counters.briefing !== 'number') d.counters.briefing = 0;
  // 0.4.1-r4：安全培训月检点位（综合楼 TR-M-001）——老库迁移注入，已存在则跳过
  if (!d.areas.some(function (a) { return a.key === '综合楼'; })) {
    d.areas.push({
      key: '综合楼', code: '90', owner: '', should: 0, done: 0, over: 0, disabled: false, pushed: false,
      parkId: CURRENT_PARK_ID,   /* 2026-12-17 任务2：老库迁移注入的综合楼同样带归属 */
      points: [{
        n: '安全培训月检', c: 'CD-90-A-902-001', scanCode: 'TR-M-001', std: '902',
        pn: 'PX-综合楼-902-001', place: '综合楼 安全培训月检', cat: '培训',
        biz: 'training', cycle: '月检', owner: '', done: false, disabled: false, last: '',
      }],
    });
  }
  if (!isObj(d.scans)) d.scans = {};          // 扫码会话不跨版本继承，升级后需重新扫码
  if (typeof d.flowStep !== 'number') d.flowStep = 0;

  // 0.3.6 的点检记录没有幂等键与日期，补上；无法还原日期的按 legacy 归集，不冒充当日
  d.checks.forEach(function (c) {
    if (!isObj(c)) return;
    if (!c.day) c.day = '';
    if (!c.key) c.key = (c.code || '') + '@' + (c.day ? c.day.replace(/-/g, '') : 'legacy');
    if (typeof c.total !== 'number') c.total = (c.items || []).length;
  });

  // 0.3.6 的隐患单没有等级字段：按 B 级补齐（可自改自复），并留痕，避免伪装成已定级
  d.hazards.forEach(function (h) {
    if (!isObj(h)) return;
    if (h.level !== 'A' && h.level !== 'B') {
      h.level = 'B';
      h.levelInferred = true;
    }
    h.status = h.status || 'wait';
    h.repairNote = h.repairNote || '';
    // 0.4.4-r13：A 级初审留痕，历史单据没有该字段即视为未经初审
    h.firstBy = h.firstBy || '';
    h.firstAt = h.firstAt || 0;
  });

  // 单号流水按现存单号重建，防止迁移后与历史单号撞号
  const hz = {};
  d.hazards.forEach(function (h) {
    const m = /^H-(\d{8})-(\d+)(?:-([A-Z]))?$/.exec(h.id || '');
    if (!m) return;
    const day = m[1], n = Number(m[2]);
    if (!hz[day] || hz[day] < n) hz[day] = n;
  });
  Object.keys(hz).forEach(function (k) {
    const cur = d.counters.hz[k] || 0;
    if (cur < hz[k]) d.counters.hz[k] = hz[k];
  });

  d.baseVersion = d.baseVersion || BASE_VERSION;
  d.version = VERSION;
  d.areas.forEach(function (a) { if (isObj(a)) recalc(a); });

  log(d, '数据自 ' + from + ' 迁移至 ' + VERSION + '（结构补齐，历史数据保留）');
  return d;
}

/* 0.4.7.7 优化：load 内存缓存单例——页面每次操作不再重复读盘/迁移校验/全量重算。
   save() 写入的就是同一对象，缓存始终有效；读盘仅在首次（或冷启动）发生。 */
let _loadCache = null;
function load() {
  if (_loadCache) return _loadCache;
  let d = null;
  try { d = wx.getStorageSync(KEY); } catch (e) { d = null; }
  // 稳定键读不到时，依次尝试旧版本键，迁移过来而不是让历史数据凭空消失
  for (let i = 0; i < LEGACY_KEYS.length && !isObj(d); i++) {
    try {
      const old = wx.getStorageSync(LEGACY_KEYS[i]);
      if (isObj(old)) d = old;
    } catch (e) { /* 旧键不存在，继续 */ }
  }
  if (!isObj(d)) {
    /* 0.4.7.7 修复：读到的内容不是合法结构（可能写坏）时，先备份原始数据再清库重建，避免整库丢失 */
    if (d !== null && d !== undefined && d !== '') backupDamaged(d);
    d = blank(); absorbCheckShards(d); hydrateStats(d); syncInit(d); save(d); _loadCache = d; return d;
  }
  // 版本一致也要校验最小结构：缺区域数据说明存储被写坏，交给 migrate 判定重建
  if (d.version === VERSION && Array.isArray(d.areas) && d.areas.length) { absorbCheckShards(d); hydrateStats(d); syncInit(d); prunePending(d); save(d); _loadCache = d; return d; }
  const m = migrate(d);
  if (!m) {
    /* 0.4.7.7 修复：迁移失败重建前先备份原始数据 */
    backupDamaged(d);
    d = blank(); absorbCheckShards(d); hydrateStats(d); syncInit(d); save(d); _loadCache = d; return d;
  }
  absorbCheckShards(m);
  hydrateStats(m);
  syncInit(m);
  prunePending(m);
  save(m);
  // 迁移成功后清掉旧键，避免以后新键被清时又复活一份过期数据
  LEGACY_KEYS.forEach(function (k) { try { wx.removeStorageSync(k); } catch (e) { /* 忽略 */ } });
  _loadCache = m;
  return m;
}
// 沙箱对象不落盘：自检用例只在内存里跑，不污染真实数据
// 0.4.7.6 阶段③统计派生化：should/done/over 不落库（用户硬原则「统计一律派生」）。
// 落库前在副本上剥离，不动内存对象——页面直读的内存派生值不受影响。
const DERIVED_AREA_KEYS = ['should', 'done', 'over'];
function stripDerivedAreas(obj) {
  (obj.areas || []).forEach(function (a) {
    DERIVED_AREA_KEYS.forEach(function (k) { delete a[k]; });
  });
  return obj;
}
/* 0.4.7.7 修复：存储损坏/迁移失败时，把原始数据备份到独立键，用户仍可在开发者工具中找回 */
function backupDamaged(raw) {
  try {
    wx.setStorageSync(KEY + '_damaged_bak', {
      time: Date.now(),
      raw: typeof raw === 'string' ? raw : JSON.stringify(raw),
    });
    console.warn('[store] 检测到数据异常，原始数据已备份至存储键 ' + KEY + '_damaged_bak');
    try { wx.showToast({ title: '本地数据异常，已自动备份后重置', icon: 'none', duration: 3000 }); } catch (e2) { /* 忽略 */ }
  } catch (e) {
    console.warn('[store] 损坏数据备份失败：', e);
  }
}

let saveErrorShown = false;
let shardErrorShown = false;
/* 把主键里的点检记录迁入分片，并把窗口内分片载入内存。load 里在 hydrateStats 之前调用。 */
let _absorbed = false;
function absorbCheckShards(d) {
  if (_absorbed) return d;
  const periods = shardWindow();
  /* ① 老数据迁移：0.4.7.11 及更早，checks 全部躺在主键里 → 按半月落片。
     先写片、再清主键，写失败则保留在主键内不丢（下次启动重试）。 */
  const legacy = Array.isArray(d.checks) ? d.checks : [];
  if (legacy.length) {
    const groups = {};
    legacy.forEach(function (c) { const p = checkPeriod(c); (groups[p] = groups[p] || []).push(c); });
    let ok = true;
    Object.keys(groups).forEach(function (p) {
      try { writeShard(p, mergeChecks(readShard(p), groups[p])); }
      catch (e) { ok = false; console.warn('[store] 点检分片迁移失败：' + p, e); }
    });
    if (ok) {
      console.log('[store] 点检记录已迁入分片：' + legacy.length + ' 条 / ' + Object.keys(groups).length + ' 片');
      d.checks = [];
    }
  }
  /* ② 载入窗口分片（当月 + 上月） */
  let loaded = [];
  periods.forEach(function (p) { loaded = mergeChecks(loaded, readShard(p)); });
  d.checks = mergeChecks(d.checks || [], loaded);
  /* ③ 记下各片当前条数，save 只写条数变化的片（checks 为 A 类只增不改，条数变即内容变） */
  const stamp = {};
  periods.forEach(function (p) { stamp[p] = 0; });
  d.checks.forEach(function (c) { const p = checkPeriod(c); stamp[p] = (stamp[p] || 0) + 1; });
  d._checksStamp = stamp;
  _absorbed = true;
  return d;
}
/* 写回变化的分片，返回失败片数 */
function flushCheckShards(d) {
  const groups = {};
  (d.checks || []).forEach(function (c) { const p = checkPeriod(c); (groups[p] = groups[p] || []).push(c); });
  const stamp = isObj(d._checksStamp) ? d._checksStamp : {};
  let failed = 0;
  Object.keys(groups).forEach(function (p) {
    if (stamp[p] === groups[p].length) return;
    try { writeShard(p, groups[p]); stamp[p] = groups[p].length; }
    catch (e) { failed++; console.warn('[store] 点检分片写入失败：' + p, e); }
  });
  /* 该片在内存里已无记录（重置/删除）→ 落空片，避免下次加载又把旧记录复活 */
  Object.keys(stamp).forEach(function (p) {
    if (!groups[p] && stamp[p] !== 0) {
      try { writeShard(p, []); stamp[p] = 0; }
      catch (e) { failed++; console.warn('[store] 点检分片清空失败：' + p, e); }
    }
  });
  d._checksStamp = stamp;
  return failed;
}
function save(d) {
  if (d && d.__sandbox) return;
  /* 0.4.7.7：落盘前先补同步版本号（B/C 类内容变更 → 推高 _rev，否则增量推送漏单） */
  try { syncSweep(d); } catch (e) { console.warn('[store] 同步版本号推高失败（不影响业务落盘）：', e); }
  /* 0.4.7.12 P0：点检记录走分片，主键不再承载（单 key 1MB 上限是硬约束） */
  let shardFail = 0;
  try { shardFail = flushCheckShards(d); } catch (e) { shardFail = 1; console.warn('[store] 分片写入异常：', e); }
  try {
    const copy = stripDerivedAreas(JSON.parse(JSON.stringify(d)));
    copy.checks = [];
    wx.setStorageSync(KEY, copy);
  } catch (e) {
    /* 0.4.7.7 修复：写失败不能静默吞掉（存储超限/写坏时数据丢失无感知），至少提示一次 */
    console.warn('[store] 本地存储写入失败：', e);
    if (!saveErrorShown) {
      saveErrorShown = true;
      try { wx.showToast({ title: '本地存储写入失败，数据可能未保存', icon: 'none', duration: 3000 }); } catch (e2) { /* 忽略 */ }
    }
  }
  if (shardFail && !shardErrorShown) {
    shardErrorShown = true;
    try { wx.showToast({ title: '点检记录写入失败，请检查手机存储空间', icon: 'none', duration: 3000 }); } catch (e3) { /* 忽略 */ }
  }
}
/* 载入/合并后按 points 实时重算派生值，供页面直读 */
/* 0.4.7.9：point.done 原靠点检当场写死，但 areas 走 C 类同步（按 assignRev 取舍），
   点检不改变 assignRev，标记传不到别的设备 → 域管理员端「已检」恒为 0、漏检恒等于应检，
   指派页与看板口径打架。改为从点检记录派生，两端一致，也符合「统计一律派生、不落库」。 */
function hydrateStats(d) {
  const seen = {};
  (d.checks || []).forEach(function (c) { if (c && c.code) seen[c.code] = c.day || ''; });
  (d.areas || []).forEach(function (a) {
    (a.points || []).forEach(function (p) {
      if (p && seen[p.c] !== undefined) { p.done = true; if (!p.last) p.last = seen[p.c]; }
    });
    recalc(a);
  });
  return d;
}

/* ================================================================
   0.4.7.3 阶段②：六个契约函数（本机存储实现）+ 同步元数据
   契约见《0.4.7_接口契约_20261208.md》：
   - cloud-sync.js 只通过这六个函数与数据交互，不直接读内部字段
   - 将来换云端实现时函数签名不变，调用方零改动
   - 删除一律逻辑删除（契约第三节），A/B/C 三类合并规则见契约第一、四节
   ================================================================ */
const SYNC_ENTITIES = {
  checks:    { pk: 'id',  kind: 'A' },   // 点检记录 · 只增不改
  messages:  { pk: 'id',  kind: 'A' },   // 任务消息 · 只增不改
  logs:      { pk: 'id',  kind: 'A' },   // 审计日志 · 只增不改
  hazards:   { pk: '_id', kind: 'B' },   // 隐患单据 · 单条覆盖（updatedAt + 状态序位）
  notices:   { pk: 'id',  kind: 'B' },   // 告知书 · 单条覆盖
  filings:   { pk: 'id',  kind: 'B' },   // 告知书归档 · 单条覆盖
  briefings: { pk: 'id',  kind: 'B' },   // 培训班 · 单条覆盖
  areas:     { pk: 'key', kind: 'C' },   // 区域点位 · 整片按 assignRev 取舍
};
const STATUS_RANK = { wait: 1, back: 1, first: 2, closed: 3 };
const FILTER_KEYS = ['areaKey', 'owner', 'status', 'since', 'limit', 'includeDeleted'];

// 纯函数：合并裁决（不触碰 wx，可独立单测；云端 sync 云函数内为同一套规则的镜像）
function mergeDecision(kind, incoming, existing) {
  if (kind === 'A') return { act: existing ? 'skip' : 'insert' };
  if (kind === 'C') {
    if (!existing) return { act: 'insert' };
    const ir = incoming.assignRev || 0, er = existing.assignRev || 0;
    if (ir > er) return { act: 'replace' };
    if (ir === er) {
      /* 同版本：归属一致视为幂等重推（跳过）；归属不同是两台设备同时指派的真冲突，
         绝不能静默跳过——那会丢一次指派（契约第四节 C 类） */
      if (incoming.owner === existing.owner) return { act: 'skip' };
      return { act: 'conflict', reason: 'ASSIGN_SUPERSEDED' };
    }
    return { act: 'conflict', reason: 'ASSIGN_SUPERSEDED' };
  }
  if (!existing) return { act: 'insert' };
  if ((STATUS_RANK[incoming.status] || 0) < (STATUS_RANK[existing.status] || 0)) {
    return { act: 'conflict', reason: 'STATUS_ROLLBACK' };      // 状态回退：拒绝写入
  }
  if ((incoming.updatedAt || 0) >= (existing.updatedAt || 0)) return { act: 'replace' };
  return { act: 'conflict', reason: 'B_OLDER' };                // 时间较旧：现值为准
}

/* 同步元数据初始化：rev 计数、推送/拉取水位、待确认队列；存量数据补键 */
function syncInit(d) {
  if (!isObj(d.__rev)) d.__rev = {};
  if (!isObj(d.__sync)) d.__sync = { pushed: {}, pulled: {} };
  if (!isObj(d.__sync.pushed)) d.__sync.pushed = {};
  if (!isObj(d.__sync.pulled)) d.__sync.pulled = {};
  if (!Array.isArray(d.pending)) d.pending = [];
  if (typeof d.__dirty !== 'boolean') d.__dirty = false;
  if (!isObj(d.__seen)) d.__seen = {};          // 0.4.7.7：各实体行内容指纹，供 syncSweep 判断变更
  (d.hazards || []).forEach(function (h) {
    if (!h._id) h._id = newLocalId('HZ');                       // 甲案：主键客户端生成
    if (typeof h.updatedAt !== 'number') h.updatedAt = h.reportAt || now();
    if (typeof h._v !== 'number') h._v = 1;
  });
  (d.checks || []).forEach(function (c) { if (typeof c.updatedAt !== 'number') c.updatedAt = now(); });
  (d.areas || []).forEach(function (a) { if (typeof a.assignRev !== 'number') a.assignRev = 0; });
  Object.keys(SYNC_ENTITIES).forEach(function (ent) {
    const rows = ent === 'areas' ? (d.areas || []) : (d[ent] || []);
    rows.forEach(function (doc) {
      if (isObj(doc) && typeof doc._rev !== 'number') doc._rev = bumpRevLocal(d, ent);
    });
  });
}
function bumpRevLocal(d, ent) {
  if (!isObj(d.__rev)) d.__rev = {};
  d.__rev[ent] = (typeof d.__rev[ent] === 'number' ? d.__rev[ent] : 0) + 1;
  return d.__rev[ent];
}
/* 0.4.7.7 修复（同步 P0）：B/C 类记录「首次插入能同步、后续变更永远推不出去」。
   原因：增量推送按 `_rev > 已推水位` 取数，而 _rev 只在 contractUpsert / contractRemove
   和 syncInit 补键时分配。业务写入（验收、退回、重报、单点改派、签署…）直接改原对象后
   调 save，_rev 不变 → 永远落在水位之下 → 云端收不到第二次变更，双端状态永久不一致。
   修法：落盘前对需要「覆盖语义」的实体（B/C 类）比对行内容指纹，内容变了就补一个新版本号。
   A 类（点检/消息/日志）是只增不改，不参与比对，避免无谓的开销与回声推送。 */
const SWEEP_ENTITIES = ['hazards', 'notices', 'filings', 'briefings', 'areas'];
/* 0.4.7.8：A 类实体（点检记录、任务消息）只增不改，此前不在任何扫描清单里，
   新记录永远分不到 _rev，pull 按 _rev>水位 过滤 → 点检推不上云。
   这里只给新记录补版本号，不做逐行指纹比对，避免大表每次保存都全量 hash。 */
const APPEND_ENTITIES = ['checks', 'messages'];
function hashRow(ent, doc) {
  let o = doc;
  if (ent === 'areas') {
    o = Object.assign({}, doc);
    DERIVED_AREA_KEYS.forEach(function (k) { delete o[k]; });   // 派生值不参与比对，否则每次重算都判为变更
  }
  const s = JSON.stringify(o, function (k, v) { return (k === '_rev' || k === '_stamp') ? undefined : v; });
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return s.length + ':' + h;
}
function syncSweep(d) {
  if (!isObj(d)) return d;
  if (!isObj(d.__seen)) d.__seen = {};
  /* A 类只增不改：仅补版本号，指纹比对留给下面的 B/C 类 */
  APPEND_ENTITIES.forEach(function (ent) {
    const rows = d[ent];
    if (!Array.isArray(rows) || !rows.length) return;
    const pk = SYNC_ENTITIES[ent].pk;
    rows.forEach(function (doc) {
      if (!isObj(doc) || !doc[pk]) return;
      if (typeof doc._rev !== 'number') doc._rev = bumpRevLocal(d, ent);
    });
  });
  SWEEP_ENTITIES.forEach(function (ent) {
    const rows = ent === 'areas' ? d.areas : d[ent];
    if (!Array.isArray(rows) || !rows.length) return;
    const pk = SYNC_ENTITIES[ent].pk;
    if (!isObj(d.__seen[ent])) d.__seen[ent] = {};
    const seen = d.__seen[ent];
    rows.forEach(function (doc) {
      if (!isObj(doc) || !doc[pk]) return;
      const h = hashRow(ent, doc);
      if (typeof doc._rev !== 'number') { doc._rev = bumpRevLocal(d, ent); seen[doc[pk]] = h; return; }
      if (seen[doc[pk]] === undefined) { seen[doc[pk]] = h; return; }
      if (seen[doc[pk]] !== h) { seen[doc[pk]] = h; doc._rev = bumpRevLocal(d, ent); }
    });
  });
  return d;
}
function contractRows(d, ent) {
  if (ent === 'areas') { if (!Array.isArray(d.areas)) d.areas = []; return d.areas; }
  if (!Array.isArray(d[ent])) d[ent] = [];
  return d[ent];
}
function contractGet(d, ent, id) {
  const cfg = SYNC_ENTITIES[ent]; if (!cfg) return null;
  return contractRows(d, ent).filter(function (x) { return x[cfg.pk] === id && !x.deleted; })[0] || null;
}
function contractList(d, ent, filter) {
  const cfg = SYNC_ENTITIES[ent]; if (!cfg) return { ok: false, error: 'BAD_ENTITY', rows: [], rev: 0 };
  filter = isObj(filter) ? filter : {};
  const f = {};
  FILTER_KEYS.forEach(function (k) { if (filter[k] !== undefined) f[k] = filter[k]; });
  let rows = contractRows(d, ent).filter(function (x) { return f.includeDeleted ? true : !x.deleted; });
  if (f.areaKey) rows = rows.filter(function (x) { return x.key === f.areaKey || x.area === f.areaKey; });
  if (f.owner) rows = rows.filter(function (x) { return x.owner === f.owner || x.user === f.owner; });
  if (f.status) rows = rows.filter(function (x) { return x.status === f.status; });
  if (f.since) rows = rows.filter(function (x) { return (x.updatedAt || 0) > f.since; });
  if (f.limit) rows = rows.slice(0, f.limit);
  return { ok: true, rows: rows, rev: (d.__rev && d.__rev[ent]) || 0 };
}
function contractUpsert(d, ent, doc) {
  const cfg = SYNC_ENTITIES[ent];
  if (!cfg || !isObj(doc)) return { ok: false, error: 'BAD_INPUT' };
  const pk = cfg.pk;
  if (!doc[pk]) return { ok: false, error: 'NO_PK' };
  if (ent === 'hazards' && !doc._id) doc._id = newLocalId('HZ');   // 甲案兜底
  if (ent === 'areas') {
    /* 0.4.7.6：入站统计字段一律剥离（防旧设备把落库的统计值同步进来），随后按 points 重算 */
    DERIVED_AREA_KEYS.forEach(function (k) { delete doc[k]; });
  }
  const rows = contractRows(d, ent);
  const cur = rows.filter(function (x) { return x[pk] === doc[pk]; })[0] || null;
  const dec = mergeDecision(cfg.kind, doc, cur);
  if (dec.act === 'skip') return { ok: true, doc: cur, deduped: true };
  if (dec.act === 'conflict') return { ok: false, conflict: true, reason: dec.reason, local: cur, cloud: doc };
  /* 0.4.7.7 修复（同步 P0）：原先每次入站合并都新分配一个本地版本号，导致「拉下来的记录
     立刻被判为待推送」，两台设备每轮各推一次、云端 crev 每轮 +2，永不停歇（回声推送）。
     云端来的文档本身已在云端，不需要再推回去：沿用本机原版本号（新记录记 0，落在水位之下），
     只有之后本机再次改动时，syncSweep 才会推高版本号让它上行。 */
  doc._rev = (cur && typeof cur._rev === 'number') ? cur._rev : 0;
  /* 0.4.7.7：入站合并后记录指纹，避免随后 save 时被 syncSweep 误判为变更而推高版本号 */
  if (isObj(d.__seen) && isObj(d.__seen[ent])) d.__seen[ent][doc[pk]] = hashRow(ent, doc);
  if (ent === 'hazards' && typeof doc._v !== 'number') doc._v = 1;
  if (cur) rows[rows.indexOf(cur)] = doc; else rows.unshift(doc);
  /* 0.4.7.6：派生值按本机 points 重算。doc 缺 points 数组时跳过（防半截载荷抛异常），
     缺失的派生值由下次 hydrateStats 补齐 */
  /* 0.4.7.9：重算前先用本机点检记录回填 point.done，否则「已检/漏检」会按旧标记算错 */
  if (ent === 'areas' && Array.isArray(doc.points)) {
    const seenA = {};
    (d.checks || []).forEach(function (c) { if (c && c.code) seenA[c.code] = c.day || ''; });
    doc.points.forEach(function (p) {
      if (p && seenA[p.c] !== undefined) { p.done = true; if (!p.last) p.last = seenA[p.c]; }
    });
    recalc(doc);
  }
  /* 0.4.7.9：点检记录入站后当场点亮对应点位，否则域管理员端要等下次冷启动才更新 */
  if (ent === 'checks' && doc.code) {
    (d.areas || []).forEach(function (a) {
      const pt = (a.points || []).filter(function (x) { return x.c === doc.code; })[0];
      if (pt) { pt.done = true; if (!pt.last && doc.day) pt.last = doc.day; recalc(a); }
    });
  }
  d.__dirty = true;
  return { ok: true, doc: doc };
}
function contractUpsertMany(d, ent, docs) {
  if (!SYNC_ENTITIES[ent]) return { ok: false, error: 'BAD_ENTITY', applied: 0, conflicts: [] };
  const out = { ok: true, applied: 0, conflicts: [] };
  (Array.isArray(docs) ? docs : []).forEach(function (doc) {
    const r = contractUpsert(d, ent, doc);
    if (r.ok && !r.deduped) out.applied++;
    if (r.conflict) out.conflicts.push({ local: r.local, cloud: r.cloud, reason: r.reason });
  });
  return out;
}
function contractRemove(d, ent, id) {
  if (ent === 'areas') return { ok: false, error: 'AREA_NOT_REMOVABLE' };    // 区域不删
  const cfg = SYNC_ENTITIES[ent]; if (!cfg) return { ok: false, error: 'BAD_ENTITY' };
  const rows = contractRows(d, ent);
  const doc = rows.filter(function (x) { return x[cfg.pk] === id; })[0];
  if (!doc) return { ok: true, missing: true };
  doc.deleted = true;                                                        // 逻辑删除，绝不物理删
  doc.deletedAt = now();
  doc._rev = bumpRevLocal(d, ent);
  if (isObj(d.__seen) && isObj(d.__seen[ent])) d.__seen[ent][doc[cfg.pk]] = hashRow(ent, doc);
  d.__dirty = true;
  return { ok: true };
}
function contractPull(d, ent, sinceRev) {
  const cfg = SYNC_ENTITIES[ent]; if (!cfg) return { ok: false, error: 'BAD_ENTITY', rows: [], deleted: [], rev: 0 };
  const since = sinceRev || 0;
  const rows = contractRows(d, ent);
  const delta = rows.filter(function (x) { return (x._rev || 0) > since && !x.deleted; });
  /* 0.4.7.6：出站剥离统计字段。delta 是内存对象引用，必须浅拷贝后删，不能动原对象 */
  const rowsOut = ent === 'areas' ? delta.map(function (a) {
    const c = Object.assign({}, a);
    DERIVED_AREA_KEYS.forEach(function (k) { delete c[k]; });
    return c;
  }) : delta;
  const gone = rows.filter(function (x) { return (x._rev || 0) > since && x.deleted; })
                   .map(function (x) { return x[cfg.pk]; });
  return { ok: true, rows: rowsOut, deleted: gone, rev: (d.__rev && d.__rev[ent]) || 0 };
}
/* 同步闸门与水位（同步基础设施，不属于业务契约六函数） */
function syncGateOn(d) { return !!d.__sandbox || !!(d.demo && d.demo.on); }
/* 0.4.7.7：pending 7 天保留期的清理从 pushPending 提为独立函数，load 时也执行，
   避免长期不产生新冲突时过期项一直占用本地存储 */
function prunePending(d) {
  if (Array.isArray(d.pending) && d.pending.length) {
    const cut = now() - 7 * 24 * 3600 * 1000;
    d.pending = d.pending.filter(function (x) { return (x.at || 0) >= cut; });
  }
  return d;
}
function pushPending(d, item) {
  if (!Array.isArray(d.pending)) d.pending = [];
  prunePending(d);
  item.id = 'P-' + openidTail() + '-' + now() + '-' + Math.floor(Math.random() * 900 + 100);
  item.at = now();
  d.pending.unshift(item);
  if (d.pending.length > 200) d.pending.length = 200;
}
/* 对 cloud-sync 暴露的包装：内部 load/save，调用方不碰状态对象 */
function cList(entity, filter) { const d = load(); const r = contractList(d, entity, filter); save(d); return r; }
function cGet(entity, id) { return contractGet(load(), entity, id); }
function cUpsert(entity, doc) { const d = load(); const r = contractUpsert(d, entity, doc); save(d); return r; }
function cUpsertMany(entity, docs) { const d = load(); const r = contractUpsertMany(d, entity, docs); save(d); return r; }
function cRemove(entity, id) { const d = load(); const r = contractRemove(d, entity, id); save(d); return r; }
function cPull(entity, sinceRev) { const d = load(); const r = contractPull(d, entity, sinceRev); save(d); return r; }
function syncGate() { return syncGateOn(load()); }
function syncWatermarkAll() { const d = load(); const s = isObj(d.__sync) ? d.__sync : { pushed: {}, pulled: {} }; return { pushed: isObj(s.pushed) ? s.pushed : {}, pulled: isObj(s.pulled) ? s.pulled : {} }; }
function setSyncWatermark(kind, entity, rev) { const d = load(); syncInit(d); if (isObj(d.__sync[kind])) d.__sync[kind][entity] = rev; save(d); }
function pendingAdd(item) { const d = load(); pushPending(d, item); save(d); return item; }
function pendingCount() { return (load().pending || []).length; }

// 审计日志只增不改，重置演示数据时保留历史
// 0.4.7.2：园区代码段由数字 01 改为拼音首字母 CD（用户 2026-12-08 裁定：园区码一律取
// 园区名首字母，蔡甸 → CD）。本机演示数据就地改写，点检/隐患引用的旧编码一并改写，
// 保证 scan 与历史记录仍然对得上；正式上线后无存量数据，本函数可删。
function migrateParkCode(d) {
  if (d.__cdPark) return;
  const re = /^01-/;
  (d.areas || []).forEach(function (a) {
    (a.points || []).forEach(function (p) { if (re.test(p.c || '')) p.c = 'CD-' + p.c.slice(3); });
  });
  (d.checks || []).forEach(function (c) {
    if (re.test(c.code || '')) {
      c.code = 'CD-' + c.code.slice(3);
      if (c.id) c.id = 'CD-' + c.id.slice(3);
      if (c.key) c.key = 'CD-' + c.key.slice(3);
    }
  });
  (d.hazards || []).forEach(function (h) {
    if (re.test(h.code || '')) h.code = 'CD-' + h.code.slice(3);
  });
  d.__cdPark = true;
}

// 0.4.7.1：把旧版「日期 时间 [姓名/岗位] 正文」字符串日志迁移为结构化对象。
// 迁移只为保住开发机上的历史，正式上线后不存在存量日志，可删除本函数。
function migrateLogs(d) {
  if (!Array.isArray(d.logs)) { d.logs = []; return; }
  d.logs = d.logs.map(function (x, i) {
    if (isObj(x) && x.id && typeof x.text === 'string') return x;
    const line = String(x === null || x === undefined ? '' : x);
    const m = line.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}(?::\d{2})?)\s+\[([^\]]+)\]\s*([\s\S]*)$/);
    if (m) {
      const inner = m[3];
      const p = inner.split('/');
      return {
        id: 'L-mig-' + i + '-' + m[1].replace(/-/g, '') + m[2].replace(/:/g, ''),
        at: m[1] + ' ' + m[2],
        user: p[0] || '',
        role: p.slice(1).join('/') || '',
        text: m[4],
        migrated: true,
      };
    }
    return { id: 'L-mig-' + i, at: '', user: '', role: '', text: line, migrated: true };
  });
}

// 0.4.7.1：日志改为结构化对象，按 id 去重才可能安全合并（契约见《0.4.7_接口契约》）
// 取本机 openid 后 6 位做设备侧前缀，用于生成不跨设备碰撞的 id
function getOpenid() {
  try {
    const p = wx.getStorageSync('myProfile');
    return p && p.openid ? String(p.openid) : '';
  } catch (e) { return ''; }
}
function openidTail() {
  const oid = getOpenid();
  return oid ? oid.slice(-8) : 'anon';
}
// 0.4.7.1：客户端生成的全局唯一主键，离线可用，用于跨设备合并（不参与展示）
function newLocalId(prefix) {
  const rand = Math.floor(Math.random() * 900) + 100;
  return (prefix || 'ID') + '-' + openidTail() + '-' + now() + '-' + rand;
}
let LOG_SEQ = 0;
function log(d, t) {
  const ts = now();
  LOG_SEQ = (LOG_SEQ + 1) % 1000;
  d.logs.unshift({
    id: 'L-' + openidTail() + '-' + ts + '-' + LOG_SEQ,
    at: ymdDash() + ' ' + stamp(),
    user: d.currentUser,
    role: titleOf(d.role, d.currentUser),
    text: t,
  });
  if (d.logs.length > 500) d.logs.length = 500;
}
function findArea(d, key) {
  const r = d.areas.filter(function (a) { return a.key === key; });
  return r.length ? r[0] : null;
}
const equip = require('./equipment')({ now, CYCLE_DAYS, isObj });
/* ================================================================
   运行时外部点位（2026-12-17 任务2：扫码接云端查询）
   ---------------------------------------------------------------
   云端点位只在内存中临时挂载，供 findPoint / scan / submitCheck / hazard
   统一使用，因此点检全链路（扫码 → 提交 → 隐患上报）一处口径，不分叉。
   严格边界：
     ① 挂载对象是模块级变量，不进 d，绝不会被 save() 写进本地台账——
        云端才是唯一真实来源，本地台账不因扫码而长出新点位；
     ② 挂载内容仍走原有校验：区域停用、点位停用、责任人是否本人，
        一条都不放宽；
     ③ 刷新或冷启动即失效（内存态），会话与提交都在同一次运行内完成。
   ================================================================ */
const RUNTIME_EXT = {};
function setRuntimePoint(code, point, areaKey) {
  const c = String(code || '').trim().toUpperCase();
  if (!c || !point) return false;
  RUNTIME_EXT[c] = {
    area: { key: areaKey || '', points: [point], disabled: false },
    point: point,
  };
  return true;
}
function clearRuntimePoint(code) {
  delete RUNTIME_EXT[String(code || '').trim().toUpperCase()];
}
/* 本地优先：本地台账命中即返回；未命中才看运行时外部点位（云端）。 */
function findPoint(d, code) {
  const r = equip.findPoint(d, code);
  if (r) return r;
  const ext = RUNTIME_EXT[String(code || '').trim().toUpperCase()];
  return ext ? { area: ext.area, point: ext.point } : null;
}
const { isOverdue, lastInfo } = equip;

function waitCount(a) {
  return a.points.filter(function (p) { return !p.owner && !p.disabled; }).length;
}
// 超期：已指派 + 未完成 + 距上次检查超过检查周期。未指派点位计入「待指派」，不计超期。
function recalc(a, base) {
  const b = base || now();
  a.should = a.points.filter(function (p) { return !p.disabled; }).length;
  a.done = a.points.filter(function (p) { return p.done && !p.disabled; }).length;
  a.over = a.points.filter(function (p) { return isOverdue(p, b); }).length;
  const owners = {};
  a.points.forEach(function (p) { if (p.owner && !p.disabled) owners[p.owner] = 1; });
  const ks = Object.keys(owners);
  a.owner = (waitCount(a) === 0 && ks.length === 1) ? ks[0] : '';
}
function pushMsg(d, to, title, body, hz) {
  d.messages.unshift({
    /* 0.4.7.1：id 用完整 openid，不截断，避免两台设备毫秒相同时撞号 */
    id: 'M-' + (getOpenid() || 'anon') + '-' + now() + '-' + Math.floor(Math.random() * 900 + 100),
    to: to, title: title, body: body, hz: hz || '',
    unread: true, time: ymdDash() + ' ' + stamp(),
  });
}
function reset(d) {
  const prev = (d && d.logs) ? d.logs.slice(0, 480) : [];
  /* 0.4.2：身份来自微信核验，不属于演示数据，重置时必须保留；
     否则开发者点一次「重置演示数据」会把自己变成访客，且因非开发者身份无法再切回。 */
  const id = (d && isObj(d.identity)) ? d.identity : null;
  const role = (d && d.role) || ROLE.GUEST;
  const user = (d && d.currentUser) || '';
  const n = blank();
  n.logs = prev;
  if (id) n.identity = id;
  n.role = role;
  n.currentUser = user;
  log(n, '演示数据重置为初始状态（审计日志与身份保留）');
  /* 0.4.7.12：点检记录已分片存放，重置必须连分片一起清，否则下次加载会把旧记录复活 */
  clearAllCheckShards();
  save(n);
  /* 0.4.7.7 修复：load 改为内存单例后，reset 造出的新对象必须同步进缓存。
     否则 reset 之后 load() 仍返回重置前的旧对象：界面看不到重置结果，
     且随后任意一次 save 会把旧数据整库写回，重置被静默回滚。 */
  _loadCache = n;
  return n;
}

/* ---------------- 指派（域管理员） ---------------- */

function assignWhole(d, key, name, cat, people) {
  return assignArea(d, key, name, cat, policy, people);
}
function assignArea(d, key, name, cat, scope, people) {
  /* 0.4.7.5 P1 修复：指派链路收窄为域管理员+开发者（isManagerRole），
     园区负责人 LEADER 不再有指派/改派/催办权（与角色定义表一致） */
  if (!isManagerRole(d.role)) return deny('ROLE_NOT_ALLOWED', '仅域管理员可指派');
  /* 候选名单默认本地 PEOPLE；接线层（ASSIGN_FROM_CLOUD 开关开）时由页面传入云端名册，
     让负责人新增的执行岗也能被指派。权限判定仍只看 role，不在这里放权。 */
  const candidates = Array.isArray(people) ? people : PEOPLE;
  if (candidates.indexOf(name) < 0) return deny('BAD_TARGET', '指派对象不是现场执行人员');
  const a = findArea(d, key);
  if (!a) return deny('AREA_NOT_FOUND', '区域不存在');
  if (a.disabled) return deny('AREA_DISABLED', '该区域已停用，不可指派');
  const targets = a.points.filter(p => !p.disabled && scope.assignable(p, cat));
  if (!targets.length) {
    return deny('NOTHING_TO_ASSIGN', '该区域没有可指派点位');
  }
  targets.forEach(function (p) { p.owner = name; });
  /* 0.4.7.1：整片指派推高版本号；跨设备拉取时若云端 rev 更高，说明本次指派已被覆盖 */
  a.assignRev = (typeof a.assignRev === 'number' ? a.assignRev : 0) + 1;
  a.assignedAt = ymdDash() + ' ' + stamp();
  recalc(a);
  pushMsg(d, name, '责任分配通知', '域管理员已将【' + key + '】点位指派给您，共 ' + targets.length + ' 处。');
  if (d.flowStep < 1) d.flowStep = 1;
  log(d, key + ' 整片指派给 ' + name + '（' + targets.length + ' 处）');
  save(d);
  return {};
}

function assignSingle(d, key, code, name, people) {
  return assignPoint(d, key, code, name, policy, people);
}
function assignPoint(d, key, code, name, scope, people) {
  if (!isManagerRole(d.role)) return deny('ROLE_NOT_ALLOWED', '仅域管理员可改派');
  const candidates = Array.isArray(people) ? people : PEOPLE;
  if (candidates.indexOf(name) < 0) return deny('BAD_TARGET', '改派对象不是现场执行人员');
  const r = findPoint(d, code);
  if (!r) return deny('POINT_NOT_FOUND', '点位不存在');
  if (r.area.disabled) return deny('AREA_DISABLED', '所属区域已停用，不可改派');
  if (r.point.disabled) return deny('POINT_DISABLED', '该点位已停用，不可改派');
  if (!scope.assignable(r.point)) return deny('MODULE_DISABLED', '该点位暂无可用业务');
  if (r.area.key !== key) return deny('AREA_MISMATCH', '点位与所选区域不一致');
  r.point.owner = name;
  /* 0.4.7.16 修复：单点改派必须推高 assignRev，否则云端 C 类按 assignRev 裁决时
     会以同版本不同归属判 ASSIGN_SUPERSEDED，改派永远推不上云 */
  r.area.assignRev = (typeof r.area.assignRev === 'number' ? r.area.assignRev : 0) + 1;
  r.area.assignedAt = ymdDash() + ' ' + stamp();
  recalc(r.area);
  pushMsg(d, name, '单点改派通知', '【' + r.point.n + '】（' + code + '）已改派给您，请及时点检。');
  log(d, r.point.n + ' 改派给 ' + name);
  save(d);
  return {};
}

function remind(d, key) {
  if (!isManagerRole(d.role)) return deny('ROLE_NOT_ALLOWED', '仅域管理员可催办');
  const a = findArea(d, key);
  if (!a) return deny('AREA_NOT_FOUND', '区域不存在');
  if (!a.points.some(p => policy.canCheck(p))) return deny('MODULE_DISABLED', '区域暂无点检任务');
  a.pushed = !a.pushed;
  log(d, key + (a.pushed ? ' 已催办' : ' 取消催办'));
  save(d);
  return {};
}

/* ---------------- 任务消息（网格员本人） ---------------- */

function acceptTask(d, msgId) {
  const m = d.messages.filter(function (x) { return x.id === msgId; })[0];
  if (!m) return deny('MSG_NOT_FOUND', '消息不存在');
  if (m.to !== d.currentUser) return deny('NOT_RECIPIENT', '该消息不是发给您的，无法接受');
  m.unread = false;
  m.accepted = true;
  if (d.flowStep < 2) d.flowStep = 2;
  log(d, '接受点检任务（' + m.title + '）');
  save(d);
  return {};
}

/* ---------------- 扫码（网格员 + 本人点位） ---------------- */

/* ---------------- 点检提交（检查项集合以本文件为准） ---------------- */

const { scan, scanValid } = require('./scan-session')({ ROLE, SCAN_TTL, deny, now, isObj, save, log, findPoint });
const { checklist, itemIds, needPhoto, submitCheck } = require('./inspection')({ ROLE, REASON_DICT, reasonAllow, itemsFor, deny, now, save, log, findPoint, scanValid, recalc, stamp, ymd, ymdDash });
const { reportHazard, reportGuest, touchHazard, findHazard, stripChannelSuffix, canTransit, verifyPass, verifyBack, reReport } = require('./hazard')({ ROLE, isAdminRole, isLeaderRole, isManagerRole, titleOf, REASON_DICT, REPAIR_MIN_LEN, REPAIR_MIN_GAP, HZ_FLOW, nextHzId, deny, now, isObj, save, newLocalId, log, findPoint, pushMsg, scanValid });

const createModules = require('./module-registry')({
  findPoint, lastInfo, isOverdue, scan, scanValid, checklist, itemIds, needPhoto, submitCheck,
  /* 2026-12-17 任务2：云端点位运行时挂载（内存，不落盘） */
  setRuntimePoint, clearRuntimePoint,
  reportHazard, reportGuest, findHazard, verifyPass, verifyBack, reReport, deny,
  get templates() { return module.exports.TEMPLATES; }
});
const modules = createModules(require('./module-config'));
const policy = require('./module-policy')(modules);
const actions = require('./module-actions')(modules, findPoint, deny);

/* ---------------- 会话 ---------------- */

function switchAccount(d, name) {
  /* 0.4.2：身份已与微信 openid 绑定，业务上不该再有「换个人登录」。
     此函数仅保留给开发者做演示调试，其余角色一律拒绝。 */
  if (d.role !== ROLE.DEV) {
    return deny('ROLE_NOT_ALLOWED', '身份已与微信绑定，不可切换账号');
  }
  const role = roleOf(name);
  if (!role) return deny('ACCOUNT_NOT_FOUND', '账号不存在');
  d.role = role;
  d.currentUser = name;
  log(d, '切换当前账号为 ' + name + '（' + titleOf(role, name) + '）');
  save(d);
  return { role: role };
}

/* ---------------- 演示身份函数（0.4.7.18 演示页已下线，保留仅为历史兼容） ----------------
   pages/demo 层级选择页与各页演示身份条已删除，以下三个函数现已无调用方。
   保留原因：它们是 store 对外 API（见 MODULE_MAP 身份权限函数清单），删除会动内核接口；
   migrate 已强制 demo.on=false，applyIdentity 已移除演示拦截分支，故这些函数运行时不会被触发。
   日后确认无历史数据依赖，可连同导出一并清理。 */
function setDemoRole(d, role, name) {
  if (!isObj(d)) return deny('BAD_ARGS', '数据为空');
  const allow = [ROLE.LEADER, ROLE.ADMIN, ROLE.WORKER, ROLE.GUEST];
  if (allow.indexOf(role) < 0) return deny('DEMO_ROLE', '该层级不能作为演示身份');
  const on = !!(isObj(d.demo) && d.demo.on);
  if (d.role !== ROLE.DEV && !on) return deny('ROLE_NOT_ALLOWED', '仅开发者可切换演示层级');
  /* 访客不是一个真人，是「未登记」这个状态本身，故不校验姓名 */
  const nm = role === ROLE.GUEST ? ''
    : (name || (role === ROLE.LEADER ? '秦磊' : (role === ROLE.ADMIN ? '崔波' : '高雪露')));
  if (role !== ROLE.GUEST && roleOf(nm) !== role) return deny('ACCOUNT_NOT_FOUND', '该姓名与层级不匹配：' + nm);
  const saved = on && isObj(d.demo.saved) ? d.demo.saved : { role: d.role, user: d.currentUser };
  d.demo = { on: true, role: role, name: nm, saved: saved, at: now() };
  d.role = role;
  d.currentUser = nm;
  log(d, '进入演示层级：' + (role === ROLE.GUEST ? '访客（未登记）' : titleOf(role, nm) + '（' + nm + '）'));
  save(d);
  return { role: role, name: nm };
}

function exitDemo(d) {
  if (!isObj(d)) return deny('BAD_ARGS', '数据为空');
  if (!isObj(d.demo) || !d.demo.on) return deny('NO_DEMO', '当前不在演示层级');
  const sv = isObj(d.demo.saved) ? d.demo.saved : { role: ROLE.DEV, user: '刘伟' };
  d.role = sv.role || ROLE.DEV;
  d.currentUser = sv.user || '';
  d.demo = { on: false, role: '', name: '', saved: null, at: 0 };
  log(d, '退出演示层级，还原为 ' + (d.currentUser || '本人') + '（' + titleOf(d.role, d.currentUser) + '）');
  save(d);
  return { role: d.role, user: d.currentUser };
}

function isDemo(d) { return !!(isObj(d) && isObj(d.demo) && d.demo.on); }

/* ---------------- 查询口径 ---------------- */

function myMessages(d, user) {
  return d.messages.filter(function (m) { return m.to === user; });
}
function myAreas(d, user) {
  const out = [];
  d.areas.forEach(function (a) {
    if (a.disabled) return;
    const pts = a.points.filter(function (p) { return p.owner === user && !p.disabled; });
    if (!pts.length) return;
    out.push({
      key: a.key, code: a.code,
      should: pts.length,
      done: pts.filter(function (p) { return p.done; }).length,
      points: pts,
    });
  });
  return out;
}
// 待办口径：待初审、待终审、退回整改都算未完成，只有 closed 才退出待办
function hazardWait(d) {
  return d.hazards.filter(function (h) {
    return h.status === 'wait' || h.status === 'first' || h.status === 'back';
  }).length;
}
// 完成率：分母只计启用区域
function doneRate(d) {
  let should = 0, done = 0;
  d.areas.forEach(function (a) {
    if (a.disabled) return;
    should += a.should; done += a.done;
  });
  return should ? Math.round(done * 100 / should) : 0;
}
// 超期数：只计启用区域，由 recalc 实算
function overdueCount(d) {
  let n = 0;
  d.areas.forEach(function (a) { if (!a.disabled) n += (a.over || 0); });
  return n;
}
function closeRate(d) {
  const total = d.hazards.length;
  const closed = d.hazards.filter(function (h) { return h.status === 'closed'; }).length;
  return total ? Math.round(closed * 100 / total) : 0;
}
function unassigned(d) {
  let un = 0, assigned = 0, total = 0;
  d.areas.forEach(function (a) {
    if (a.disabled) return;
    total += a.should;
    a.points.forEach(function (p) { if (p.disabled) return; if (p.owner) assigned++; else un++; });
  });
  return { un: un, assigned: assigned, total: total };
}
// 今日口径：今日已检（按 checks.day 实算，同点位当日幂等天然不重复）与今日待检（启用点位 − 今日已检）
function todayStat(d) {
  let total = 0;
  d.areas.forEach(function (a) {
    if (a.disabled) return;
    a.points.forEach(function (p) { if (!p.disabled) total++; });
  });
  const day = ymdDash();
  const seen = {};
  d.checks.forEach(function (c) { if (c.day === day) seen[c.code] = 1; });
  const done = Object.keys(seen).length;
  return { done: done, total: total, left: Math.max(0, total - done) };
}

/* ---------------- 反例断言自检 ----------------
   每条用例构造一个应当被拒绝的操作，断言它确实被拒绝；
   断言失败才说明规则漏了。全部在内存沙箱执行，不影响真实数据。 */

// 固定全开仅用于内部自检及内存演示，不改变运行配置。
const exampleScope = require('./module-policy')(createModules());
function sandbox() {
  const s = blank();
  s.__sandbox = true;
  s.role = ROLE.ADMIN;
  s.currentUser = '崔波';
  assignArea(s, '2号库', '潘健', '', exampleScope);
  return s;
}
function asWorker(s, name) { s.role = ROLE.WORKER; s.currentUser = name; }
function asAdmin(s, name) { s.role = ROLE.ADMIN; s.currentUser = name; }
function asLeader(s, name) { s.role = ROLE.LEADER; s.currentUser = name; }
function allIds(std) { return itemIds('fire', std); }   // 消防按类别码 std 取子模板；缺省仍为消火栓 c 系

function selfTest() {
  const out = [];
  function add(t, pass, note) { out.push({ t: t, pass: !!pass, note: note || '' }); }

  // ① 非收件人接受他人任务消息
  (function () {
    const s = sandbox();
    const m = s.messages[0];
    asWorker(s, '徐哲');
    const r = acceptTask(s, m.id);
    add('非收件人不得接受他人任务消息', !!r.error && m.unread === true && !m.accepted, r.error || '未被拒绝');
  })();

  // ② 域管理员扫码巡检
  (function () {
    const s = sandbox();
    asAdmin(s, '崔波');
    const r = scan(s, 'CD-02-A-403-01');
    add('域管理员不得执行扫码巡检', !!r.error, r.error || '未被拒绝');
  })();

  // ③ 检查项可部分勾选提交（2026-12-16 用户裁定取消「全部勾选才能提交」），清单外项仍拦截
  (function () {
    const s = sandbox();
    asWorker(s, '潘健');
    scan(s, 'CD-02-A-403-01');
    const bad = submitCheck(s, 'CD-02-A-403-01', ['m1', 'x9'], true, 'p.jpg');
    /* 403 灭火器：清单外 c1、跨类别标签「水压不足」与未知标签均须拦截 */
    const ok = submitCheck(s, 'CD-02-A-403-01', ['m1'], true, 'p.jpg', ['压力指针在红区', '水压不足', '不存在的标签']);
    const rec = s.checks[0];
    const rsOk = !!rec && Array.isArray(rec.reasons) && rec.reasons.length === 1 && rec.reasons[0] === '压力指针在红区';
    add('检查项可部分勾选入账，清单外项与未知标签不得入账',
      !!bad.error && !ok.error && s.checks.length === 1 && rec.items.length === 1 && rsOk,
      bad.error || JSON.stringify(rec && rec.reasons));
  })();

  // ④ 同一点位同一自然日重复提交
  (function () {
    const s = sandbox();
    asWorker(s, '潘健');
    scan(s, 'CD-02-A-403-01');
    submitCheck(s, 'CD-02-A-403-01', allIds('403'), true, 'p.jpg');
    const r = submitCheck(s, 'CD-02-A-403-01', allIds(), true, 'p.jpg');
    add('同一点位当日只入账 1 笔（幂等）', !!r.error && s.checks.length === 1, r.error || '重复入账');
  })();

  // ⑤ 未拍照提交，且不得污染自检状态
  (function () {
    const s = sandbox();
    asWorker(s, '潘健');
    scan(s, 'CD-02-A-403-01');
    const before = JSON.stringify(Object.keys(s).sort());
    const r = submitCheck(s, 'CD-02-A-403-01', allIds(), false, '');
    const after = JSON.stringify(Object.keys(s).sort());
    add('A 级未拍照被拦截，且不改写任何自检标记', !!r.error && s.checks.length === 0 && before === after, r.error || '被放行');
  })();

  // ⑥ 网格员对 A 级隐患签字销项
  (function () {
    const s = sandbox();
    asWorker(s, '潘健');
    scan(s, 'CD-02-A-403-01');
    const h = reportHazard(s, 'CD-02-A-403-01', { level: 'A', reason: '水压不足', desc: '消火栓压力表读数低于下限' });
    const r = verifyPass(s, h.id);
    const hz = findHazard(s, h.id);
    add('网格员不得对 A 级隐患签字销项', !!r.error && hz.status === 'wait', r.error || '销项成功');
  })();

  // ⑦ 已闭环单据退回整改
  (function () {
    const s = sandbox();
    const st = seedClosed(s);
    asAdmin(s, '崔波');
    const r = verifyBack(s, st.id);
    add('已闭环单据不得退回整改', !!r.error && findHazard(s, st.id).status === 'closed', r.error || '被重开');
  })();

  // ⑧ 已闭环单据重新上报
  (function () {
    const s = sandbox();
    const st = seedClosed(s);
    asWorker(s, '潘健');
    const r = reReport(s, st.id, '已按要求更换水带并复测压力，现场恢复正常');
    add('已闭环单据不得重新上报', !!r.error && findHazard(s, st.id).status === 'closed', r.error || '被重开');
  })();

  // ⑨ 隐患单号按当日日期生成
  (function () {
    const s = sandbox();
    asWorker(s, '潘健');
    scan(s, 'CD-02-A-403-01');
    const h = reportHazard(s, 'CD-02-A-403-01', { level: 'B', reason: '栓体锈蚀', desc: '消火栓箱体表面锈蚀，需要除锈涂装' });
    const ok = !!h.id && h.id.indexOf('H-' + ymd() + '-') === 0;
    add('隐患单号日期取当日（' + ymd() + '）', ok, h.id || '未生成');
  })();

  // ⑩ 已停用点位单点改派
  (function () {
    const s = sandbox();
    const a = findArea(s, '2号库');
    a.points[0].disabled = true;
    recalc(a);
    asAdmin(s, '崔波');
    const r = assignPoint(s, '2号库', a.points[0].c, '高雪露', exampleScope);
    add('已停用点位不得单点改派', !!r.error && a.points[0].owner === '潘健', r.error || '改派成功');
  })();

  // ⑪ 完成率不受已停用区域残留数据影响
  // 2026-12-11：不再假设 areas[4] 停用（真实数据 5号库有 42 条有效点位且启用）；
  //             显式停用该区域后再注入脏数据，测试口径自洽、不依赖种子具体状态。
  (function () {
    const s = sandbox();
    s.areas[4].disabled = true;
    const base = doneRate(s);
    s.areas[4].done = 999;           // 停用区域注入脏数据
    s.areas[4].should = 999;
    add('完成率排除已停用区域', doneRate(s) === base, doneRate(s) + '% / 基线 ' + base + '%');
  })();

  // ⑫ 整改说明字数与自复间隔
  (function () {
    const s = sandbox();
    asWorker(s, '潘健');
    scan(s, 'CD-02-A-403-01');
    const h = reportHazard(s, 'CD-02-A-403-01', { level: 'B', reason: '阀门渗漏', desc: '阀门接口处持续渗水，地面有积水' });
    asAdmin(s, '崔波');
    verifyBack(s, h.id, '请补充整改照片');
    asWorker(s, '潘健');
    const r1 = reReport(s, h.id, '已修好');
    const r2 = reReport(s, h.id, '已更换阀门密封垫并复测压力，现场无渗漏，照片已上传');
    add('整改说明不足 15 字或间隔不足 5 分钟不得上报', !!r1.error && !!r2.error && findHazard(s, h.id).status === 'back', r1.error || r2.error || '被放行');
  })();

  // ⑬ 未扫码直接提交（v0.3.7 的漏洞：只要责任人对得上就能入账）
  (function () {
    const s = sandbox();
    asWorker(s, '潘健');
    const r = submitCheck(s, 'CD-02-A-403-01', allIds(), true, 'p.jpg');
    add('未取得扫码会话不得提交点检', !!r.error && s.checks.length === 0, r.error || '未扫码仍入账');
  })();

  // ⑭ 未扫码直接上报隐患（v0.3.7 同样未校验）
  (function () {
    const s = sandbox();
    asWorker(s, '潘健');
    const r = reportHazard(s, 'CD-02-A-403-01', { level: 'B', reason: '水压不足', desc: '压力表读数偏低需要整改处理' });
    add('未取得扫码会话不得上报隐患', !!r.error && s.hazards.length === 0, r.error || '未扫码仍上报');
  })();

  // ⑮ 版本升级保留历史数据，不清库
  (function () {
    const s = sandbox();
    asWorker(s, '潘健');
    scan(s, 'CD-02-A-403-01');
    submitCheck(s, 'CD-02-A-403-01', allIds('403'), true, 'p.jpg');
    s.hazards.push({ id: 'H-20261129-001', code: 'CD-02-A-403-01', status: 'wait', user: '潘健', owner: '潘健' });
    s.version = '0.3.6';
    delete s.scans;
    const m = migrate(s);
    const ok = !!m && m.checks.length === 1 && m.hazards.length === 1
      && m.version === VERSION && m.hazards[0].level === 'B'
      && m.counters.hz['20261129'] === 1;
    add('版本升级迁移历史数据而非重建演示库', ok,
      m ? ('记录 ' + m.checks.length + ' · 单据 ' + m.hazards.length + ' · 补等级 ' + m.hazards[0].level) : '迁移失败');
  })();

  // ⑯ A 级单未附整改后照片不得销项（S3 改屏规则，2026-11-30 确认）
  (function () {
    const s = sandbox();
    asWorker(s, '潘健');
    scan(s, 'CD-02-A-403-01');
    const h = reportHazard(s, 'CD-02-A-403-01', { level: 'A', reason: '水压不足', desc: '消火栓压力表读数低于下限' });
    asAdmin(s, '崔波');
    const r = verifyPass(s, h.id);
    add('A 级无整改后照片不得验收销项', r.code === 'NO_PHOTO' && findHazard(s, h.id).status === 'wait', r.error || '被销项');
  })();

  // ⑰ A 级初审与终审分离（0.4.4-r13）
  (function () {
    const s = sandbox();
    asWorker(s, '潘健');
    scan(s, 'CD-02-A-403-01');
    const h = reportHazard(s, 'CD-02-A-403-01', { level: 'A', reason: '水压不足', desc: '消火栓压力表读数低于下限' });
    findHazard(s, h.id).rephoto = 'fix.jpg';   // 模拟整改重报已附照片，否则被 NO_PHOTO 拦截
    asLeader(s, '秦磊');
    const r0 = verifyPass(s, h.id);
    add('园区负责人不得越过域管理员初审 A 级', !!r0.error && findHazard(s, h.id).status === 'wait', r0.error || '越过初审');
    asAdmin(s, '崔波');
    const r1 = verifyPass(s, h.id);
    const mid = findHazard(s, h.id);
    add('域管理员初审 A 级只到待终审，不计闭环', !r1.error && mid.status === 'first' && !mid.verifiedBy, r1.error || mid.status);
    const r2 = verifyPass(s, h.id);
    add('域管理员不得对已初审 A 级终审', !!r2.error && findHazard(s, h.id).status === 'first', r2.error || '终审成功');
    asLeader(s, '秦磊');
    const r3 = verifyPass(s, h.id);
    const end = findHazard(s, h.id);
    add('园区负责人终审后归档且留双签', !r3.error && end.status === 'closed' && end.firstBy === '崔波' && end.verifiedBy === '秦磊', r3.error || end.status);
  })();

  // ⑱ 园区负责人不得销 B 级（0.4.4-r13）
  (function () {
    const s = sandbox();
    asWorker(s, '潘健');
    scan(s, 'CD-02-A-403-01');
    const h = reportHazard(s, 'CD-02-A-403-01', { level: 'B', reason: '阀门渗漏', desc: '阀门接口处持续渗水，地面有积水' });
    asLeader(s, '秦磊');
    const r = verifyPass(s, h.id);
    add('园区负责人不得销 B 级隐患', !!r.error && findHazard(s, h.id).status === 'wait', r.error || '销项成功');
  })();

  // ⑲ 任务2：云端点位可扫码建会话、提交入账，且不污染本地台账（2026-12-17）
  (function () {
    const cp = require('./cloud-point.js');
    const s = sandbox();
    asWorker(s, '潘健');
    const code = 'CD-09-B-403-99';
    const pt = cp.toLocalPoint({
      parkId: 'P001', pointCode: code, deviceName: '云端灭火器', category: '灭火器',
      categoryCode: '403', biz: 'fire', place: '9号库B区', owner: '潘健', cycle: '月检', enabled: true,
    });
    const before = s.areas.reduce(function (n, a) { return n + a.points.length; }, 0);
    const mounted = setRuntimePoint(code, pt, '9号库');
    const after = s.areas.reduce(function (n, a) { return n + a.points.length; }, 0);
    const hit = findPoint(s, code);
    add('云端点位只挂内存、不写进本地台账', mounted && before === after && !!hit && s.areas.every(function (a) {
      return a.points.every(function (p) { return p.c !== code; });
    }), '挂载失败或污染本地台账');

    const r = scan(s, code);
    const sv = scanValid(s, code);
    const sub = submitCheck(s, code, ['m1'], true, 'p.jpg');
    const rec = s.checks[0];
    add('云端点位可扫码建会话并提交点检入账',
      !r.error && !!r.point && r.point.c === code && sv && !sub.error && !!rec && rec.code === code,
      r.error || sub.error || '未入账');
    clearRuntimePoint(code);
    add('云端点位撤下后立即不可查', !findPoint(s, code), '撤下后仍可查');
  })();

  // ⑳ 库级归属 parkId（2026-12-17 任务2 修复链）：新建与迁移后都必须带，云端按 parkId 过滤
  (function () {
    const s = sandbox();
    const before = s.areas.map(function (a) { return a.key + ':' + a.parkId; }).join(',');
    const all = s.areas.length > 0 && s.areas.every(function (a) { return a.parkId === 'P001'; });
    const one = s.areas[0];
    if (one && !one.parkId) one.parkId = 'P001';   // 模拟历史本机：缺 parkId 的库文档
    const m = migrate(s);
    const fixed = s.areas.every(function (a) { return a.parkId === 'P001'; });
    add('库文档一律带 parkId（新建与迁移都兜底）', all && fixed,
      'before=[' + before + '] all=' + all + ' fixed=' + fixed);
  })();

  return out;
}
// 构造一张已闭环单据（B 级，由非上报人的域管理员销项）
function seedClosed(s) {
  asWorker(s, '潘健');
  scan(s, 'CD-02-A-403-01');
  const h = reportHazard(s, 'CD-02-A-403-01', {
    level: 'B', reason: '水带缺失', desc: '消火栓箱内水带缺失，需要补齐配置',
  });
  asAdmin(s, '崔波');
  verifyPass(s, h.id);
  return h;
}

/* ---------------- 演示：按真实角色逐节点走完 ---------------- */

function demoRun() {
  const s = blank();
  s.__sandbox = true;

  asAdmin(s, '崔波');
  assignArea(s, '2号库', '潘健', '', exampleScope);

  asWorker(s, '潘健');
  const m = s.messages[0];
  if (m) acceptTask(s, m.id);

  const a = findArea(s, '2号库');
  const pt = a.points[0];
  scan(s, pt.c);

  submitCheck(s, pt.c, allIds(), false, '');      // 演示：无照片被拦截
  submitCheck(s, pt.c, allIds(), true, 'demo.jpg');

  const hz = reportHazard(s, pt.c, {
    level: 'A', reason: '水压不足', desc: '消火栓压力表读数低于 0.15MPa，需整改',
  });

  asAdmin(s, '崔波');
  verifyBack(s, hz.id, '请补充现场照片');
  demoFastForward(s, hz.id);

  asWorker(s, '潘健');
  reReport(s, hz.id, '已联系维保更换水带并复测，压力恢复至 0.32MPa', 'demo_fix.jpg');

  asAdmin(s, '崔波');
  verifyPass(s, hz.id);      // A 级初审 → first
  asLeader(s, '秦磊');
  verifyPass(s, hz.id);      // A 级终审 → closed

  const r = selfTest();
  const ok = r.filter(function (x) { return x.pass; }).length;
  log(s, '演示全程结束，反例断言自检 ' + ok + '/' + r.length + ' 通过');
  /* 0.4.7.12 P0 修复：演示结果不落盘。
     原实现 delete s.__sandbox 后 save(s)，用 blank() 造出的全新状态整库覆盖本机数据——
     真实点检/隐患被清空，且落盘后 demo.on=false，同步闸门敞开，演示记录（pic=demo.jpg、
     A 级 closed 隐患）会被推到生产集合，污染全域数据。
     改为：沙箱标记保留、直接返回内存对象，由 flow 页用返回值渲染，磁盘与云端均零影响。 */
  return s;
}
// 演示用时间快进：把退回时间前移 6 分钟，让「自复间隔 5 分钟」规则可被演示，
// 属于显式的时间模拟，不是绕过校验。
function demoFastForward(d, id) {
  const h = findHazard(d, id);
  if (!h) return;
  h.backAt = now() - 6 * 60 * 1000;
  log(d, '演示时间快进 6 分钟（用于演示自复间隔校验）');
}

/* ---------------- 安全告知书签署（2026-11-30 落地） ----------------
   依据《相关方特殊作业 简化模式修订建议》第六节 + 对接说明：
   三条硬校验：①签署人数=实到人数 ②讲解<90 秒标记过快 ③提交后不可修改、作废须带原因；
   交互硬规则 R2（未读到底不解锁）/ R6（未到场不可签）/ R8（签完锁定）/ R9（双签）/ R12（整单锁定）。
   签署时间按服务端时间口径记录（本模拟环境即本机时钟，接云后换服务端）。 */
function findNotice(d, recId) { return (d.notices || []).filter(function (x) { return x.id === recId; })[0]; }

// 作业备案单清单（本模块只读）
function noticeFilings(d) { d = d || load(); return d.filings || []; }

// P1 建草稿：按备案单自动生成签字行（R6），页头信息由备案单带入
function noticeDraft(filingNo, tplId) {
  const d = load();
  const f = (d.filings || []).filter(function (x) { return x.filingNo === filingNo; })[0];
  const tpl = noticeTemplate(tplId);
  if (!f) return deny('NO_FILING', '未找到备案单 ' + filingNo);
  if (!tpl || !tpl.enabled) return deny('NO_TEMPLATE', '告知书模板不存在或已停用');
  if (f.status !== 'active') return deny('FILING_CLOSED', '备案单已归档，不能再组织告知');
  const crew = f.crew || [];
  const rec = {
    id: 'nr' + ymd() + pad3((d.counters.notice || 0) + 1) + pad2((new Date().getSeconds())),
    filingNo: f.filingNo, templateId: tpl.id, templateVersion: tpl.version,
    startAt: new Date().toISOString(), endAt: '',
    durationSec: 0, fastFlag: false, unlocked: false, largeFont: false,
    highlight: [],
    expected: crew.length, actual: crew.filter(function (c) { return c.present; }).length,
    rows: crew.map(function (c) {
      return { name: c.name, job: c.job, certTail: c.certTail, present: c.present, signed: false, fileId: '', signAt: '' };
    }),
    informer: { name: d.currentUser, signed: false, fileId: '', signAt: '' },
    leader: { name: f.leader, signed: false, fileId: '', signAt: '' },
    noticeNo: '', qrToken: '', status: 'draft', voidReason: '',
  };
  d.counters.notice = (d.counters.notice || 0) + 1;
  d.notices.push(rec);
  log(d, '发起「' + tpl.name + '」安全告知（备案 ' + f.filingNo + '，应到 ' + rec.expected + ' 实到 ' + rec.actual + '）');
  save(d);
  return { rec: rec, tpl: tpl, filing: f };
}

function noticeGet(recId) {
  const d = load();
  const rec = findNotice(d, recId);
  if (!rec) return deny('NOT_FOUND', '告知记录不存在');
  return { rec: rec, tpl: noticeTemplate(rec.templateId) };
}

// R2：滚动到正文末尾由页面调用，解锁签字区与提交
function noticeUnlock(recId) {
  const d = load();
  const rec = findNotice(d, recId);
  if (!rec) return deny('NOT_FOUND', '告知记录不存在');
  rec.unlocked = true;
  save(d);
  return { rec: rec };
}

// R3：段落标记重点，再点取消；导出 PDF 时加底纹
function noticeHighlight(recId, seq) {
  const d = load();
  const rec = findNotice(d, recId);
  if (!rec) return deny('NOT_FOUND', '告知记录不存在');
  if (rec.status !== 'draft') return deny('LOCKED', '已提交的告知书不可修改，只能作废重签');
  const i = rec.highlight.indexOf(seq);
  if (i >= 0) rec.highlight.splice(i, 1); else rec.highlight.push(seq);
  save(d);
  return { rec: rec };
}

// R6/R7/R8：逐人签名。未到场拒签、签完即锁定、名单外不可签
function noticeSign(recId, name) {
  const d = load();
  const rec = findNotice(d, recId);
  if (!rec) return deny('NOT_FOUND', '告知记录不存在');
  if (rec.status !== 'draft') return deny('LOCKED', '已提交的告知书不可修改，只能作废重签');
  if (!rec.unlocked) return deny('NOT_UNLOCKED', '滑动阅读至正文末尾后解锁签字');
  const row = rec.rows.filter(function (r) { return r.name === name; })[0];
  if (!row) return deny('NOT_IN_LIST', '该人员不在备案名单内，临时增补请走备案变更');
  if (!row.present) return deny('NOT_PRESENT', '该人员未到场，签字行已置灰');
  if (row.signed) return deny('ROW_LOCKED', '该行已签署锁定，重签须作废整单并填原因');
  row.signed = true;
  row.fileId = 'sim://sign/' + rec.id + '/' + name + '.png';
  row.signAt = new Date().toISOString();
  save(d);
  return { rec: rec };
}

// R9：告知人（网格员）/ 作业负责人双签，固定两行不可跳过
function noticeDoubleSign(recId, role) {
  const d = load();
  const rec = findNotice(d, recId);
  if (!rec) return deny('NOT_FOUND', '告知记录不存在');
  if (rec.status !== 'draft') return deny('LOCKED', '已提交的告知书不可修改，只能作废重签');
  if (!rec.unlocked) return deny('NOT_UNLOCKED', '滑动阅读至正文末尾后解锁签字');
  const line = role === 'leader' ? rec.leader : role === 'informer' ? rec.informer : null;
  if (!line) return deny('BAD_ROLE', '双签角色只能是告知人或作业负责人');
  if (line.signed) return deny('ROW_LOCKED', '双签行已签署锁定');
  line.signed = true;
  line.fileId = 'sim://sign/' + rec.id + '/' + (role === 'leader' ? 'leader' : 'informer') + '.png';
  line.signAt = new Date().toISOString();
  save(d);
  return { rec: rec };
}

// 提交：三条硬校验 + 编号 + 二维码。R5：讲解 <90 秒首次点击只提示（fast=true），二次点击带 confirmFast 才提交
function noticeSubmit(recId, opts) {
  opts = opts || {};
  const d = load();
  const rec = findNotice(d, recId);
  if (!rec) return deny('NOT_FOUND', '告知记录不存在');
  if (rec.status !== 'draft') return deny('LOCKED', '已提交的告知书不可修改，只能作废重签');
  if (!rec.unlocked) return deny('NOT_UNLOCKED', '滑动阅读至正文末尾后解锁签字');
  const signed = rec.rows.filter(function (r) { return r.signed; }).length;
  if (signed !== rec.actual) return deny('COUNT_MISMATCH', '签署人数 ' + signed + ' 与实到人数 ' + rec.actual + ' 不一致，不允许提交');
  if (!rec.informer.signed) return deny('NO_INFORMER_SIGN', '告知人未签字，双签齐全才能提交');
  if (!rec.leader.signed) return deny('NO_LEADER_SIGN', '作业负责人未签字，双签齐全才能提交');
  const endAt = new Date();
  const sec = Math.round((endAt.getTime() - new Date(rec.startAt).getTime()) / 1000);
  if (sec < NOTICE_FAST_SEC && !opts.confirmFast) {
    return { fast: true, code: 'FAST', error: '讲解时长 ' + sec + ' 秒，少于 90 秒。请组织工人听完全部正文后再提交；再次点击提交将带「讲解过快」标记入档。' };
  }
  rec.endAt = endAt.toISOString();
  rec.durationSec = sec;
  rec.fastFlag = sec < NOTICE_FAST_SEC;
  const seq = (d.notices || []).filter(function (x) {
    return x.filingNo === rec.filingNo && x.status !== 'draft';
  }).length + 1;
  rec.noticeNo = rec.filingNo + '-' + pad2(seq);
  rec.qrToken = 'QRCHECK-' + rec.noticeNo + '-' + rec.id.slice(-6);
  rec.status = 'submitted';
  log(d, '安全告知书 ' + rec.noticeNo + ' 签署提交（' + signed + '/' + rec.expected + '，讲解 ' + sec + ' 秒）' + (rec.fastFlag ? '【讲解过快】' : ''));
  save(d);
  return { rec: rec };
}

// R12：作废重签。必须填原因；原记录与笔迹全部保留（只改状态，不动 rows）
function noticeVoid(recId, reason) {
  const d = load();
  const rec = findNotice(d, recId);
  if (!rec) return deny('NOT_FOUND', '告知记录不存在');
  if (rec.status === 'void') return deny('ALREADY_VOID', '该记录已作废');
  if (!reason || !String(reason).trim()) return deny('NO_REASON', '作废必须填写原因，原记录与笔迹将全部保留');
  rec.status = 'void';
  rec.voidReason = String(reason).trim();
  log(d, '告知书 ' + (rec.noticeNo || '（草稿）') + ' 作废重签：' + rec.voidReason);
  save(d);
  return { rec: rec };
}


function briefingTemplate(code) { return BRIEFINGS.filter(function (x) { return x.code === code; })[0]; }
function briefingList() {
  return BRIEFINGS.map(function (x) { return { id: x.id, code: x.code, name: x.name, count: x.items.length }; });
}
function findBriefing(d, recId) { return (d.briefings || []).filter(function (x) { return x.id === recId; })[0]; }

// 发起交底：生成培训单号（PJ-类型码-日期-当日流水），条款按模板版本快照进记录
function briefingStart(code) {
  const tpl = briefingTemplate(code);
  if (!tpl) return deny('NO_TEMPLATE', '交底单不存在');
  const d = load();
  if (!Array.isArray(d.briefings)) d.briefings = [];
  d.counters.briefing = (d.counters.briefing || 0) + 1;
  const rec = {
    id: 'br' + ymd() + pad3(d.counters.briefing) + pad2(new Date().getSeconds()),
    no: 'PJ-' + tpl.code + '-' + ymd() + '-' + pad3(d.counters.briefing),
    briefCode: tpl.code, briefName: tpl.name, briefVersion: tpl.version,
    items: tpl.items.slice(), laws: tpl.laws,
    informer: { name: d.currentUser, signed: false, fileId: '', signAt: '' },
    signers: [], startedAt: new Date().toISOString(), submittedAt: '',
    status: 'draft', voidReason: '',
  };
  d.briefings.unshift(rec);
  log(d, '发起「' + tpl.name + '」安全交底（单号 ' + rec.no + '）');
  save(d);
  return { rec: rec, tpl: tpl };
}

// 多人同场依次签署：逐个添加签订人（重名拒、draft 才可加）
function briefingAddSigner(recId, name, phone, org) {
  name = (name || '').trim(); phone = (phone || '').trim(); org = (org || '').trim();
  if (!name) return deny('NO_NAME', '请填写签订人姓名');
  const d = load();
  const rec = findBriefing(d, recId);
  if (!rec) return deny('NOT_FOUND', '交底记录不存在');
  if (rec.status !== 'draft') return deny('LOCKED', '已提交的交底单不可增人，请另发一单');
  if (rec.signers.some(function (x) { return x.name === name; })) return deny('DUP', '该姓名已在签订名单中');
  rec.signers.push({ name: name, phone: phone, org: org, signed: false, fileId: '', signAt: '' });
  log(d, '交底单 ' + rec.no + ' 增加签订人 ' + name + (org ? '（' + org + '）' : ''));
  save(d);
  return { rec: rec };
}

// 逐人签名：签完即锁定；交底人与签订人同一签名板逻辑
function briefingSign(recId, who, role) {
  const d = load();
  const rec = findBriefing(d, recId);
  if (!rec) return deny('NOT_FOUND', '交底记录不存在');
  if (rec.status !== 'draft') return deny('LOCKED', '已提交的交底单不可重签，重签须作废整单');
  const line = role === 'informer' ? rec.informer : rec.signers.filter(function (x) { return x.name === who; })[0];
  if (!line) return deny('NOT_IN_LIST', '签订人不在名单中，请先添加');
  if (line.signed) return deny('ROW_LOCKED', '该签署行已锁定');
  line.signed = true;
  line.fileId = 'sim://sign/' + rec.id + '/' + (role === 'informer' ? 'informer' : who) + '.png';
  line.signAt = new Date().toISOString();
  save(d);
  return { rec: rec };
}

// 提交：交底人已签 + 至少一名签订人已签
function briefingSubmit(recId) {
  const d = load();
  const rec = findBriefing(d, recId);
  if (!rec) return deny('NOT_FOUND', '交底记录不存在');
  if (rec.status !== 'draft') return deny('LOCKED', '该交底单已提交');
  if (!rec.informer.signed) return deny('INFORMER_NOT_SIGNED', '交底人尚未签名确认');
  const done = rec.signers.filter(function (x) { return x.signed; }).length;
  if (!done) return deny('NO_SIGNER', '至少一名签订人完成签名后才能提交');
  rec.status = 'done';
  rec.submittedAt = new Date().toISOString();
  rec.actual = done;
  log(d, '交底单 ' + rec.no + ' 提交：签订 ' + done + ' 人，云端存档');
  save(d);
  return { rec: rec };
}

function briefingVoid(recId, reason) {
  const d = load();
  const rec = findBriefing(d, recId);
  if (!rec) return deny('NOT_FOUND', '交底记录不存在');
  if (rec.status === 'void') return deny('ALREADY_VOID', '该记录已作废');
  if (!reason || !String(reason).trim()) return deny('NO_REASON', '作废必须填写原因');
  rec.status = 'void';
  rec.voidReason = String(reason).trim();
  log(d, '交底单 ' + rec.no + ' 作废：' + rec.voidReason);
  save(d);
  return { rec: rec };
}

function briefingRecords() { const d = load(); return d.briefings || []; }


module.exports = {
  createModules, modules, policy,
  KEY: KEY, VERSION: VERSION, BASE_VERSION: BASE_VERSION,
  PARK_PROFILE: PARK_PROFILE, CORP: CORP, RISK_MIX: RISK_MIX, riskMix: riskMix,
  PARKS: PARKS, CURRENT_PARK_ID: CURRENT_PARK_ID, parkOf: parkOf, currentPark: currentPark,
  ROLE: ROLE, ACCOUNTS: ACCOUNTS, PEOPLE: PEOPLE,
  CODE_DICT: CODE_DICT, CHECK_ITEMS: CHECK_ITEMS, REASON_DICT: REASON_DICT,
  /* 2026-12-04 补：培训模板此前只在 itemsFor 内部使用、未对外导出，导致模板清单缺一类。
     现在全部 12 类模板一律对外可读，供「模板上传」与云端比对使用。 */
  TEMPLATES: {
    fire: CHECK_ITEMS, training: TRAINING_CHECK_ITEMS, forklift: FORKLIFT_CHECK_ITEMS,
    lift: LIFT_CHECK_ITEMS, vessel: VESSEL_CHECK_ITEMS, warehouse: WAREHOUSE_CHECK_ITEMS,
    electric_room: ELECTRIC_ROOM_CHECK_ITEMS, electric_cab: ELECTRIC_CAB_CHECK_ITEMS,
    tenant: TENANT_CHECK_ITEMS, contractor: CONTRACTOR_CHECK_ITEMS,
    dorm: DORM_CHECK_ITEMS, dining: DINING_CHECK_ITEMS,
  },
  TEMPLATE_NAMES: {
    fire: '消防器材', training: '安全培训', forklift: '叉车（场内车辆）', lift: '电梯',
    vessel: '压力容器', warehouse: '仓库', electric_room: '配电房', electric_cab: '配电柜',
    tenant: '相关方/租户', contractor: '承包商', dorm: '宿舍', dining: '餐饮',
  },
  DORM_CHECK_ITEMS: DORM_CHECK_ITEMS, DINING_CHECK_ITEMS: DINING_CHECK_ITEMS, FORKLIFT_CHECK_ITEMS: FORKLIFT_CHECK_ITEMS,
  LIFT_CHECK_ITEMS: LIFT_CHECK_ITEMS, VESSEL_CHECK_ITEMS: VESSEL_CHECK_ITEMS, LAW_REF: LAW_REF,
  WAREHOUSE_CHECK_ITEMS: WAREHOUSE_CHECK_ITEMS, ELECTRIC_ROOM_CHECK_ITEMS: ELECTRIC_ROOM_CHECK_ITEMS,
  ELECTRIC_CAB_CHECK_ITEMS: ELECTRIC_CAB_CHECK_ITEMS, TENANT_CHECK_ITEMS: TENANT_CHECK_ITEMS,
  CONTRACTOR_CHECK_ITEMS: CONTRACTOR_CHECK_ITEMS,
  NOTICE_TEMPLATES: NOTICE_TEMPLATES, NOTICE_FAST_SEC: NOTICE_FAST_SEC,
  noticeFilings: noticeFilings, noticeDraft: noticeDraft, noticeGet: noticeGet, noticeUnlock: noticeUnlock,
  noticeHighlight: noticeHighlight, noticeSign: noticeSign, noticeDoubleSign: noticeDoubleSign,
  noticeSubmit: noticeSubmit, noticeVoid: noticeVoid, addFiling: addFiling, NOTICE_CAT_LEVEL: NOTICE_CAT_LEVEL,
  briefingList: briefingList, briefingStart: briefingStart, briefingAddSigner: briefingAddSigner,
  briefingSign: briefingSign, briefingSubmit: briefingSubmit, briefingVoid: briefingVoid,
  briefingRecords: briefingRecords, BRIEFINGS: BRIEFINGS,
  HAZARD_LEVEL: HAZARD_LEVEL, HZ_FLOW: HZ_FLOW,
  load: load, save: save, reset: reset, log: log, migrate: migrate,
  findArea: findArea, findPoint: findPoint, findHazard: findHazard,
  waitCount: waitCount, recalc: recalc, scanValid: scanValid,
  assignWhole: assignWhole, assignSingle: assignSingle, remind: remind,
  acceptTask: acceptTask, scan: actions.scan,
  itemsFor: itemsFor, checklist: checklist, itemIds: itemIds, needPhoto: needPhoto, lawFor: lawFor,
  reasonGroups: reasonGroups, reasonAllow: reasonAllow,
  submitCheck: actions.submitCheck, reportHazard: actions.reportHazard, reportGuest: actions.reportGuest, lastInfo: lastInfo,
  verifyPass: actions.verifyPass, verifyBack: actions.verifyBack, reReport: actions.reReport,
  switchAccount: switchAccount, roleOf: roleOf,
  setDemoRole: setDemoRole, exitDemo: exitDemo, isDemo: isDemo,
  isAdminRole: isAdminRole, isLeaderRole: isLeaderRole, isManagerRole: isManagerRole, titleOf: titleOf, displayTitle: displayTitle, setIdentityModules: setIdentityModules,
  applyIdentity: applyIdentity, isGuest: isGuest,
  myMessages: myMessages, myAreas: myAreas,
  hazardWait: hazardWait, doneRate: doneRate, overdueCount: overdueCount,
  closeRate: closeRate, unassigned: unassigned, todayStat: todayStat,
  selfTest: selfTest, demoRun: demoRun,
  monthEnd: monthEnd, ymdDash: ymdDash, ymd: ymd,
  /* 0.4.7.3 阶段②：六个契约函数（list/get/upsert/upsertMany/remove/pull）+ 同步基础设施 */
  list: cList, get: cGet, upsert: cUpsert, upsertMany: cUpsertMany,
  remove: cRemove, pull: cPull,
  pushPending: pendingAdd, pendingCount: pendingCount,
  syncGate: syncGate, syncWatermarkAll: syncWatermarkAll, setSyncWatermark: setSyncWatermark,
  mergeDecision: mergeDecision, SYNC_ENTITIES: SYNC_ENTITIES, STATUS_RANK: STATUS_RANK,
};
