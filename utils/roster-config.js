/* ============================================================
 * roster-config.js —— 人员名单模块（积木 B05，2026-12-16）
 *
 * 把「人员名单」从 base-data.ACCOUNTS 硬编码里独立出来，成为可单独维护的配置模块。
 * 核心设计：职务名称 与 能力角色 解耦。
 *   - 能力角色（CAPABILITY）：固定 3 档（管理/指挥/执行），权限内核只认它；不做新增、不改内核。
 *   - 访客不进名册：临时访客走独立通道（扫码上报 / 看最近点检），无需提前录入姓名电话。
 *   - 职务（POSITION）：每个园区自己定义叫法、绑到某一档能力角色；改名/增删是数据。
 * 这就是 multi-park 讨论里「加层级=加职务绑已有档，永不改后台」的落地底座。
 *
 * 积木开关（默认全关 = 维持现状）：
 *   SELF_MANAGE=false：负责人页不显示增减入口，名册仍只读（来自 store.ACCOUNTS）。
 *   开通三步：① 部署 cloudfunctions/roster ② 这里改 true ③ 负责人重新扫码。
 *
 * 本文件只描述配置与开关，不含权限判定（判定仍在 store.js 内核），
 * 不触碰 module-config / module-registry / module-policy 三件套。
 * ============================================================ */

/* 能力角色字典：与 store.ROLE 的业务身份对应，只列需在岗位栏建档的 3 档。
   dev/guest 不在此 exposed 列表——开发者是内部身份，访客是临时人员，都不进名册。
   权限内核不读这里，本表只给管理页「选职务绑哪一档」时展示用。
   kind=能力档位称呼（管理/指挥/执行），仅供配置层与岗位栏说明显示；
   权限只认 role 编号，页面既有文案（导航/按钮里的「指派」）按用户要求保持不变。
   2026-12-16：① 第 2 档称呼由「指派」改为「指挥」，编号 role='admin' 不变；
               ② 移除访客档——访客扫码上报/看最近点检走独立通道，不查名册，无需提前录入。 */
const CAPABILITY = Object.freeze([
  { role: 'leader', kind: '管理职责', label: '管理职责', power: '定义岗位、模块范围及人员权限' },
  { role: 'admin', kind: '指挥职责', label: '指挥职责', power: '在授权模块内配置业务项、组织业务' },
  { role: 'worker', kind: '执行职责', label: '执行职责', power: '按任务开展检查、上报和整改' },
]);

/* 当前园区职务模板：职务名 → 能力角色。负责人可自助改名/增删，都是改数据。
   三类现场执行人（网格员/电工/相关方联络人）都绑 worker，平权、由域管理员指派。 */
const POSITION_MAP = Object.freeze({
  '园区负责人': 'leader',
  '域管理员': 'admin',
  '网格员': 'worker',
  '电工': 'worker',
  '相关方安全联络人': 'worker',
});

/* 可见模块字典 —— 已于 2026-12-17 从本文件抽离。
   原为 B01-B04 四项（消防点检/安全检查/设备管理/隐患管理），是自拟清单，
   与 GB/T 33000—2025 十大要素不对应，不应继续留在代码里充当权威定义。
   抽离记录与目标对照见：安全标准化/02_目标体系/可见模块四项_抽离记录与目标对照.md

   目标态：该字典由 GB/T 33000—2025 十大要素（M01–M10）取代，
   落点 utils/module-elements.js（一期地基落地时重建）。
   在那之前本文件不持有该字典：legalModule() 一律返回 false，
   modules() 返回空数组 —— 因 SELF_MANAGE 与 FILTER_BY_MODULE 均为关闭，
   抽离不改变任何运行行为（负责人页人员表单入口不可达、导航过滤首行即 return）。 */

/* 表单四项字段开关（2026-12-17 用户裁定：四个全部打开）。
   SELF_MANAGE       负责人页「＋新增人员」与每行「改/停用」出现，写云端名册。
   SHOW_REAL_TITLE   界面显示云端名册里的真实职务名，不再兜底「网格员/域管理员」。
   ASSIGN_FROM_CLOUD 指派页候选名单读云端名册（roster 云函数已部署，11 人已绑定）。
   FILTER_BY_MODULE  导航按职务的 visibleModules 过滤。
   开通前置条件已核实：
     · roster 云函数 2026-12-16 已部署（Deployment completed）；
     · 云端 RoleMatrix 11 人 visibleModules 全为 null → normalizeModules 归一后为空数组
       → filterByVisible 首句「空=不限制」直接 return items → 行为与现状一致，不会误过滤；
     · ASSIGN_FROM_CLOUD 拉取失败保留本地 PEOPLE（assign.js 内已做降级）；
     · ui.js 的 NAV_MODULE 是字面量映射，不依赖已抽离的 VISIBLE_MODULES 字典。 */
const SELF_MANAGE = true;
const SHOW_REAL_TITLE = true;       // 显示层读云端 title 真实职务名，不再兜底"网格员/域管理员"
const ASSIGN_FROM_CLOUD = true;     // 指派候选名单读云端名册（roster 云函数已部署）
const FILTER_BY_MODULE = true;      // 导航按职务的 visibleModules 过滤（A 方案）
const CLOUD_FN = 'roster';

/* 只读查询：职务对应的能力角色（未登记的职务返回空串） */
function roleOfPosition(title) {
  return POSITION_MAP[title] || '';
}

/* 只读查询：某能力角色下有哪些职务名（管理页下拉用） */
function positionsOfRole(role) {
  return Object.keys(POSITION_MAP).filter(function (t) { return POSITION_MAP[t] === role; });
}

/* 只读查询：可见模块 id 是否合法（云函数与前端共用同一白名单口径）
   2026-12-17：可见模块字典已从本文件抽离（见文件头说明）。
   在 utils/module-elements.js 落地（一期地基）之前，一律返回 false ——
   即「没有合法的可见模块 id」，云端传入的旧 B0x 会被归一化过滤掉。
   因 SELF_MANAGE 与 FILTER_BY_MODULE 均为关闭态，运行时无任何行为变化。 */
function legalModule(id) {
  if (['B01', 'B02', 'B03', 'B04'].indexOf(String(id || '')) >= 0) return true;
  var list = null;
  try {
    list = require('./module-elements.js');
  } catch (e) {
    list = null;
  }
  if (!list || !Array.isArray(list.ELEMENTS)) return false;
  return list.ELEMENTS.some(function (m) { return m.id === id; });
}

/* 归一化可见模块：过滤非法值、去空、去重；空数组=不限制（兼容老数据）。
   只做数据规整，不含权限判定。 */
function normalizeModules(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  list.forEach(function (id) {
    const s = String(id || '');
    if (legalModule(s) && out.indexOf(s) < 0) out.push(s);
  });
  return out;
}

module.exports = {
  CAPABILITY: CAPABILITY,
  POSITION_MAP: POSITION_MAP,
  SELF_MANAGE: SELF_MANAGE,
  SHOW_REAL_TITLE: SHOW_REAL_TITLE,
  ASSIGN_FROM_CLOUD: ASSIGN_FROM_CLOUD,
  FILTER_BY_MODULE: FILTER_BY_MODULE,
  CLOUD_FN: CLOUD_FN,
  roleOfPosition: roleOfPosition,
  positionsOfRole: positionsOfRole,
  legalModule: legalModule,
  normalizeModules: normalizeModules,
};
