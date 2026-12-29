// roster —— 人员名单管理云函数（2026-12-16，积木 B05，独立云函数）
// 职责：园区负责人 / 域管理员在应用内自助维护 RoleMatrix 名册——
//   list   读全量名册（含停用）
//   add    新增一人（姓名 + 能力角色 + 职务名）
//   update 改职务名 / 能力角色 / 停用（active:false）
//
// 服务端授权（前端判断不可信，这里再校验一遍）：
//   调用者 OPENID → OpenidRegistry 查 name → roster 查 role；
//   list：leader（园区负责人）/ admin（域管理员）放行（域管理员按负责人维护的名册指派）；
//   add / update：仅 leader 放行（管人与指派职责分离）；
//   moduleConfig / setModule / setBusinessItem：leader / admin 放行；其余一律 DENIED。
//   2026-12-22 方案 A：修复域管理员读不到云端名册、指派页静默回落本地旧名单的问题。
//
// 边界：不做删除（停用代替删除，保留历史留痕）；不碰 sync/register/whoami/template/dbinit/guest；
//       不新增角色档位（role 只接受 leader/admin/worker/guest 四档，dev 不开放管理员自助授予）；
//       写入只改 RoleMatrix 集合，不写本地业务数据。
// 部署时机由用户决定（当前先写好代码、不部署）。
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const roster = require('./roster.js')

const COL_MATRIX = 'RoleMatrix'
const COL_REG = 'OpenidRegistry'
const COL_LOG = 'pp_logs'
const COL_MODULES = 'ParkModuleConfig'
const ALLOW_ROLES = ['leader', 'admin', 'worker', 'guest']
const ALLOW_MODULES = ['B01', 'B02', 'B03', 'B04']
const PARK_ID = 'P001' // Current pilot environment; do not trust parkId from client.
const ITEMS_BY_MODULE = {
  B01: ['fire_equipment'],
  B02: ['warehouse_handling', 'related_party_safety', 'power_distribution', 'dormitory_catering'],
  B03: ['special_equipment_inspection', 'equipment_ledger'],
  B04: ['hazard_lifecycle'],
}
const DEFAULT_MODULE_CONFIG = {
  schemaVersion: 1, parkId: PARK_ID, configVersion: 1,
  modules: {
    B01: { enabled: true, items: { fire_equipment: { enabled: true, status: 'ready' } } },
    B02: { enabled: true, items: {
      warehouse_handling: { enabled: true, status: 'template' },
      related_party_safety: { enabled: true, status: 'template' },
      power_distribution: { enabled: true, status: 'template' },
      dormitory_catering: { enabled: true, status: 'template' },
    } },
    B03: { enabled: true, items: {
      special_equipment_inspection: { enabled: true, status: 'template' },
      equipment_ledger: { enabled: false, status: 'planned' },
    } },
    B04: { enabled: true, items: { hazard_lifecycle: { enabled: true, status: 'ready' } } },
  },
}

/* 手机号只校验格式，不验真、不参与匹配（与 register 登记链路口径一致） */
function legalPhone(p) {
  if (!p) return true
  return /^1\d{10}$/.test(String(p).trim())
}
/* 可见模块白名单：负责人只能勾已有 4 块，不能自造模块 */
function normalizeModules(list) {
  if (!Array.isArray(list)) return []
  const out = []
  list.forEach(function (id) {
    const s = String(id || '')
    if (ALLOW_MODULES.indexOf(s) >= 0 && out.indexOf(s) < 0) out.push(s)
  })
  return out
}

/* 校验调用者身份，返回 { ok, name, role } 或 { ok:false, error, code } */
async function auth() {
  const { OPENID } = cloud.getWXContext()
  if (!OPENID) return { ok: false, code: 'NO_OPENID', error: '无法获取微信身份' }
  let name = ''
  try {
    const r = await db.collection(COL_REG).where({ openid: OPENID }).limit(1).get()
    name = (r.data && r.data[0] && r.data[0].name) || ''
  } catch (e) { /* 未登记 */ }
  if (!name) return { ok: false, code: 'NOT_REGISTERED', error: '调用者未登记' }
  const m = await roster.get(name)
  if (!m || m.active === false || (m.role !== 'leader' && m.role !== 'admin')) {
    return { ok: false, code: 'DENIED', error: '仅园区负责人或域管理员可管理人员名册' }
  }
  let visibleModules = normalizeModules(m.visibleModules)
  if (m.role === 'leader') visibleModules = ALLOW_MODULES.slice()
  return { ok: true, name: name, role: m.role, visibleModules: visibleModules }
}

/* 审计日志：失败不影响主流程 */
async function audit(actor, action, target, detail) {
  try {
    await db.collection(COL_LOG).add({ data: {
      t: 'roster.' + action, by: actor, target: target || '',
      detail: detail || '', at: new Date().toISOString(),
    } })
  } catch (e) { /* 日志失败不回滚主操作 */ }
}

async function list(actor) {
  if (actor.role !== 'leader' && actor.role !== 'admin') return { ok: false, code: 'ROLE_DENIED', error: 'Only the park manager or administrator can list staff.' }
  const r = await db.collection(COL_MATRIX).limit(100).get()
  const people = (r.data || []).map(function (x) {
    return {
      name: x.name, role: x.role || '', title: x.title || '',
      phone: x.phone || '', visibleModules: normalizeModules(x.visibleModules),
      active: x.active !== false,
    }
  }).filter(Boolean)
  return { ok: true, people: people, source: 'db' }
}

async function add(ev, actor) {
  if (actor.role !== 'leader') return { ok: false, code: 'ROLE_DENIED', error: 'Only the park manager can add staff.' }
  const name = String(ev.name || '').trim()
  const role = String(ev.role || '')
  const title = String(ev.title || '').trim()
  const phone = String(ev.phone || '').trim()
  if (!name || !title) return { ok: false, error: '姓名与职务名称不能为空' }
  if (ALLOW_ROLES.indexOf(role) < 0) return { ok: false, error: '角色不在可选范围' }
  if (!/^1\d{10}$/.test(phone)) return { ok: false, error: '新增人员须填写 11 位手机号（用于身份登记双匹配）' }
  const dup = await db.collection(COL_MATRIX).where({ name: name }).count()
  if (dup.total > 0) return { ok: false, code: 'EXISTS', error: '该姓名已在名册中，请改用「改职务」' }
  const now = new Date().toISOString()
  await db.collection(COL_MATRIX).add({ data: {
    name: name, role: role, title: title, phone: phone,
    visibleModules: normalizeModules(ev.visibleModules), active: true,
    createdAt: now, updatedAt: now,
    note: '由负责人/管理员在应用内新增（roster 云函数）',
  } })
  roster.clearCache()
  await audit(actor.name, 'add', name, title + '/' + role)
  return { ok: true, name: name }
}

async function update(ev, actor) {
  if (actor.role !== 'leader') return { ok: false, code: 'ROLE_DENIED', error: 'Only the park manager can update staff authority.' }
  const name = String(ev.name || '').trim()
  if (!name) return { ok: false, error: '缺少姓名' }
  const set = { updatedAt: new Date().toISOString() }
  if (ev.role !== undefined) {
    const role = String(ev.role)
    if (ALLOW_ROLES.indexOf(role) < 0) return { ok: false, error: '角色不在可选范围' }
    set.role = role
  }
  if (ev.title !== undefined) set.title = String(ev.title).trim()
  if (ev.phone !== undefined) {
    const phone = String(ev.phone || '').trim()
    if (!legalPhone(phone)) return { ok: false, error: '手机号格式不正确' }
    set.phone = phone
  }
  if (ev.visibleModules !== undefined) set.visibleModules = normalizeModules(ev.visibleModules)
  if (ev.active !== undefined) set.active = !!ev.active
  if (Object.keys(set).length === 1) return { ok: false, error: '没有要修改的字段' }
  const r = await db.collection(COL_MATRIX).where({ name: name }).update({ data: { $set: set } })
  if (!r || !r.stats || !r.stats.updated) return { ok: false, code: 'NOT_FOUND', error: '名册中未找到该姓名' }
  roster.clearCache()
  await audit(actor.name, 'update', name, JSON.stringify(set))
  return { ok: true, name: name }
}

async function readModuleConfig() {
  try {
    const r = await db.collection(COL_MODULES).doc(PARK_ID).get()
    if (r && r.data) return { ok: true, config: r.data }
    return { ok: false, code: 'CONFIG_NOT_FOUND' }
  } catch (e) {
    const msg = String((e && (e.errMsg || e.message)) || '')
    if (msg.indexOf('not exist') >= 0 || msg.indexOf('-502005') >= 0) return { ok: false, code: 'CONFIG_NOT_FOUND' }
    return { ok: false, code: 'CONFIG_READ_FAILED', error: msg || 'Module configuration could not be read.' }
  }
}

async function writeModuleConfig(config, actor, action, target, expectedVersion) {
  const current = await readModuleConfig()
  if (current.ok && Number(current.config.configVersion) !== Number(expectedVersion)) {
    return { ok: false, code: 'CONFIG_VERSION_CONFLICT', error: 'Configuration changed. Reload and try again.' }
  }
  if (!current.ok && current.code !== 'CONFIG_NOT_FOUND') return current
  config.configVersion = current.ok ? Number(current.config.configVersion) + 1 : 1
  config.updatedAt = new Date().toISOString()
  try {
    await db.collection(COL_MODULES).doc(PARK_ID).set({ data: config })
  } catch (e) {
    const msg = String((e && (e.errMsg || e.message)) || '')
    return { ok: false, code: 'CONFIG_WRITE_FAILED', error: msg || 'Module configuration could not be saved.' }
  }
  await audit(actor.name, action, target, JSON.stringify({ configVersion: config.configVersion }))
  return { ok: true, config: config }
}

async function getModules(actor) {
  const loaded = await readModuleConfig()
  if (!loaded.ok && loaded.code !== 'CONFIG_NOT_FOUND') return loaded
  const initialized = loaded.ok
  const config = loaded.ok ? loaded.config : JSON.parse(JSON.stringify(DEFAULT_MODULE_CONFIG))
  /* 现场测试期：域管理员与负责人同级，返回全部模块配置（不再按名册 visibleModules 过滤） */
  if (actor.role === 'leader' || actor.role === 'admin') return { ok: true, config: config, initialized: initialized, visibleModules: ALLOW_MODULES.slice() }
  const visible = actor.visibleModules
  const filtered = Object.assign({}, config, { modules: {} })
  visible.forEach(function (id) { if (config.modules[id]) filtered.modules[id] = config.modules[id] })
  return { ok: true, config: filtered, initialized: initialized, visibleModules: visible }
}
async function setModule(ev, actor) {
  /* 现场测试期：域管理员与负责人同级，均可授权模块；审计日志记录实际操作人 */
  if (actor.role !== 'leader' && actor.role !== 'admin') return { ok: false, code: 'ROLE_DENIED', error: 'Only the park manager or administrator can authorize modules.' }
  const id = String(ev.moduleId || '')
  if (ALLOW_MODULES.indexOf(id) < 0 || typeof ev.enabled !== 'boolean') return { ok: false, error: 'Invalid module setting.' }
  /* B03 硬拦截移除：按 2026-12-21 决策"测试后暂不恢复"，首页入口仍保持待建设 */
  const loaded = await readModuleConfig()
  if (!loaded.ok && loaded.code !== 'CONFIG_NOT_FOUND') return loaded
  const config = loaded.ok ? loaded.config : JSON.parse(JSON.stringify(DEFAULT_MODULE_CONFIG))
  const expectedVersion = Number(ev.configVersion)
  if (!Number.isInteger(expectedVersion) || expectedVersion !== Number(config.configVersion)) {
    return { ok: false, code: 'CONFIG_VERSION_CONFLICT', error: 'Configuration changed. Reload and try again.' }
  }
  config.modules[id] = config.modules[id] || { enabled: false, items: {} }
  config.modules[id].enabled = ev.enabled
  if (!ev.enabled) Object.keys(config.modules[id].items || {}).forEach(function (key) { config.modules[id].items[key].enabled = false })
  return writeModuleConfig(config, actor, 'module_scope', id + ':' + ev.enabled, expectedVersion)
}

async function setBusinessItem(ev, actor) {
  if (actor.role !== 'admin') return { ok: false, code: 'ROLE_DENIED', error: 'Only an administrator can configure business items.' }
  const moduleId = String(ev.moduleId || '')
  const itemId = String(ev.itemId || '')
  if (ALLOW_MODULES.indexOf(moduleId) < 0 || (ITEMS_BY_MODULE[moduleId] || []).indexOf(itemId) < 0 || typeof ev.enabled !== 'boolean') {
    return { ok: false, error: 'Invalid business item.' }
  }
  if (actor.visibleModules.indexOf(moduleId) < 0) return { ok: false, code: 'MODULE_SCOPE_DENIED', error: 'The park manager has not authorized this module.' }
  const loaded = await readModuleConfig()
  if (!loaded.ok && loaded.code !== 'CONFIG_NOT_FOUND') return loaded
  const config = loaded.ok ? loaded.config : JSON.parse(JSON.stringify(DEFAULT_MODULE_CONFIG))
  const expectedVersion = Number(ev.configVersion)
  if (!Number.isInteger(expectedVersion) || expectedVersion !== Number(config.configVersion)) {
    return { ok: false, code: 'CONFIG_VERSION_CONFLICT', error: 'Configuration changed. Reload and try again.' }
  }
  const module = config.modules[moduleId]
  if (!module || module.enabled !== true) return { ok: false, code: 'MODULE_DISABLED', error: 'The module has not been authorized by the park manager.' }
  module.items = module.items || {}
  module.items[itemId] = module.items[itemId] || { status: 'planned' }
  module.items[itemId].enabled = ev.enabled
  return writeModuleConfig(config, actor, 'business_item', moduleId + '/' + itemId + ':' + ev.enabled, expectedVersion)
}

exports.main = async (event) => {
  const a = await auth()
  if (!a.ok) return { ok: false, code: a.code, error: a.error }
  const action = String((event && event.action) || '')
  try {
    if (action === 'self') return { ok: true, person: { name: a.name, role: a.role, visibleModules: a.visibleModules } }
    if (action === 'list') return (a.role === 'leader' || a.role === 'admin') ? await list(a) : { ok: false, code: 'ROLE_DENIED', error: 'Roster access denied.' }
    if (action === 'add') return a.role === 'leader' ? await add(event, a) : { ok: false, code: 'ROLE_DENIED', error: 'Only the park manager can add staff.' }
    if (action === 'update') return a.role === 'leader' ? await update(event, a) : { ok: false, code: 'ROLE_DENIED', error: 'Only the park manager can update staff authority.' }
    if (action === 'moduleConfig') return await getModules(a)
    if (action === 'setModule') return await setModule(event, a)
    if (action === 'setBusinessItem') return await setBusinessItem(event, a)
    return { ok: false, error: '未知操作：' + action }
  } catch (e) {
    return { ok: false, error: '操作失败：' + ((e && (e.errMsg || e.message)) || '未知错误') }
  }
}
