// whoami —— 身份识别云函数（0.4.2 起，2026-12-04 改造）
// 原职责：仅返回 openid，用于验证链路是否打通（0.4.1）
// 现职责：按 OPENID 查 OpenidRegistry，返回「是谁、什么岗位」，小程序启动时据此认人
//
// 为什么角色放在服务端判定：
//   角色若由客户端自行决定，谁都能把自己改成管理员。故岗位由统一名册 roster 判定，
//   权威源 = 云数据库 RoleMatrix 集合；小程序端 utils/store.js 的 ACCOUNTS 只作离线兜底与显示。
//   2026-12-10 改造：删除本函数内的 ROLE_MATRIX 常量，改读 roster（集合不可用时回退固定种子）。
//
// 返回：
//   { ok, openid, registered:false }                                      —— 未登记
//   { ok, openid, registered:true, name, phoneMasked, role, title, regAt } —— 已登记且在册
//   { ok, openid, registered:true, name, ..., role:'', inMatrix:false }    —— 登记过但不在册，按无权限处理
//   { ok:false, error }                                                    —— 查询异常，客户端走离线兜底
const cloud = require('wx-server-sdk')
const roster = require('./roster.js')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const COL = 'OpenidRegistry';

function maskPhone(p) {
  const s = String(p || '')
  if (s.length !== 11) return s
  return s.slice(0, 3) + '****' + s.slice(7)
}

exports.main = async () => {
  const { OPENID, APPID } = cloud.getWXContext()
  const base = { ok: true, openid: OPENID, appid: APPID, at: new Date().toISOString() }

  if (!OPENID) {
    return Object.assign(base, { ok: false, registered: false, error: '无法获取微信身份' })
  }

  const db = cloud.database()
  let doc = null
  try {
    const r = await db.collection(COL).where({ openid: OPENID }).limit(1).get()
    doc = (r.data && r.data[0]) || null
  } catch (e) {
    // 集合尚未创建（还没人登记过）属正常，按未登记处理；其余异常如实上报，让客户端走离线兜底
    const msg = String((e && (e.errMsg || e.message)) || '')
    const notExist = msg.indexOf('not exist') >= 0 || msg.indexOf('-502005') >= 0
    if (!notExist) {
      return Object.assign(base, { ok: false, registered: false, error: msg || '查询身份失败' })
    }
    return Object.assign(base, { registered: false })
  }

  if (!doc) return Object.assign(base, { registered: false })

  const m = await roster.get(doc.name)
  return Object.assign(base, {
    registered: true,
    name: doc.name || '',
    phoneMasked: maskPhone(doc.phone),
    role: m ? m.role : '',
    title: m ? m.title : '',
    active: !!m && m.active !== false,
    visibleModules: m && Array.isArray(m.visibleModules) ? m.visibleModules : [],
    inMatrix: !!m,
    source: (await roster.load()).source,   // 'db'=来自权威集合，'seed'=集合不可用时的灾备种子
    regAt: doc.updatedAt || doc.createdAt || '',
  })
}
