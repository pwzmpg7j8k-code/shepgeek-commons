/**
 * template —— 模板云函数（2026-12-04 落地）
 *
 * 职责：把云存储里的 Excel 母表解析成库内数据，供小程序与后台共用一张表维护。
 *   点检模板 → InspectionItem（按 biz 分组，点位扫码后按点位 biz 取这套）
 *   法规依据 → LawRef
 *   告知书   → NoticeTemplate（8 类作业，按节归类）
 *
 * 为什么走「表 → 库」而不是直接读表：
 *   小程序端解析 xlsx 需要额外运行库且吃内存，表放云存储只作母表，运行时一律读库。
 *
 * 写法说明：
 *   母表是唯一权威。每次导入按「类别/模板」整组替换（先删该组旧数据再写新数据），
 *   这样表里删掉一行、库里就跟着少一行，不会留下表里已经没有的僵尸项。
 *
 * 调用：
 *   { action:'import', path:'templates/template_master_v1.0.xlsx', dryRun:true }
 *   { action:'check' }
 *   host 可覆盖存储域名（换环境时用），默认取当前环境的存储域名。
 */
const cloud = require('wx-server-sdk')
const XLSX = require('xlsx')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

/* 0.4.7.4 P0 修复：不再硬编码 dev 存储域名。母表 host 必须显式传入，
   防止生产环境误从开发桶拉母表。 */
const DEFAULT_HOST = ''
const DEFAULT_PATH = 'templates/template_master_v1.0.xlsx'
const CHUNK = 20

const BIZ = ['fire', 'training', 'forklift', 'lift', 'vessel', 'warehouse',
  'electric_room', 'electric_cab', 'tenant', 'contractor', 'dorm', 'dining']
const LV = ['A', 'B', 'C']

function str(v) { return String(v === undefined || v === null ? '' : v).trim() }
function chunks(arr, n) {
  const out = []
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n))
  return out
}

// 逐行取表：第 1 行为表头，数据从第 2 行开始；行号按 Excel 真实行号返回，便于报错定位
function readSheet(wb, name) {
  const ws = wb.Sheets[name]
  if (!ws) return null
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', blankrows: false })
  const out = []
  for (let i = 1; i < rows.length; i++) {
    out.push({ row: i + 1, cells: (rows[i] || []).map(str) })
  }
  return out
}

async function fetchBuffer(host, path) {
  const url = host.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '')
  const res = await fetch(url)
  if (!res.ok) throw new Error('母表下载失败 HTTP ' + res.status + '：' + url)
  const ab = await res.arrayBuffer()
  return { buf: Buffer.from(ab), url }
}

// 整组替换：先按条件删干净，再分批写入
async function replaceGroup(colName, where, docs) {
  const col = db.collection(colName)
  let removed = 0
  try {
    const r = await col.where(where).remove()
    removed = (r && r.stats && r.stats.removed) || 0
  } catch (e) {
    const msg = String((e && (e.errMsg || e.message)) || '')
    if (msg.indexOf('not exist') < 0 && msg.indexOf('-502005') < 0) throw e
  }
  let added = 0
  for (const c of chunks(docs, CHUNK)) {
    await Promise.all(c.map(function (d) { return col.add({ data: d }) }))
    added += c.length
  }
  return { removed, added }
}

async function doImport(event) {
  const host = str(event.host) || DEFAULT_HOST
  if (!host) return { ok: false, error: 'MISSING_HOST：请显式传入母表所在环境的存储域名 host 参数' }
  const path = str(event.path) || DEFAULT_PATH
  const dryRun = event.dryRun !== false ? true : false
  // 分段导入：命令行同步调用只有 3 秒，整表一次写不完。
  // scope 取 items/laws/notices 可只导其中一张表；tids 可指定只导某几类告知书。
  const scope = Array.isArray(event.scope) && event.scope.length ? event.scope : ['items', 'laws', 'notices']
  const wantTids = Array.isArray(event.tids) && event.tids.length ? event.tids : null
  const at = new Date().toISOString()

  const { buf, url } = await fetchBuffer(host, path)
  const wb = XLSX.read(buf, { type: 'buffer' })

  const errors = []
  const warn = []

  // ---- 点检模板 ----
  const sItems = readSheet(wb, '点检模板')
  if (!sItems) return { ok: false, error: '母表缺少工作表「点检模板」', sheets: wb.SheetNames }
  const items = []
  const seen = {}
  for (const r of sItems) {
    const [biz, cname, id, g, lv, t, photo] = r.cells
    if (!biz && !id && !t) continue
    if (BIZ.indexOf(biz) < 0) { errors.push({ sheet: '点检模板', row: r.row, msg: '类别码不在字典内：' + biz }); continue }
    if (!id) { errors.push({ sheet: '点检模板', row: r.row, msg: '检查项ID为空' }); continue }
    if (!g) { errors.push({ sheet: '点检模板', row: r.row, msg: '分组为空' }); continue }
    if (LV.indexOf(lv) < 0) { errors.push({ sheet: '点检模板', row: r.row, msg: '等级只能是 A/B/C，实为：' + lv }); continue }
    if (!t) { errors.push({ sheet: '点检模板', row: r.row, msg: '检查内容为空' }); continue }
    const key = biz + '#' + id
    if (seen[key]) { errors.push({ sheet: '点检模板', row: r.row, msg: '同类别的检查项ID重复：' + id }); continue }
    seen[key] = true
    items.push({ biz, cname: cname || biz, id, cat: g, lv, text: t, photo: photo || (lv === 'A' ? '必拍' : '按需'), ver: path, at })
  }

  // ---- 法规依据 ----
  const sLaws = readSheet(wb, '法规依据')
  const laws = []
  if (sLaws) {
    for (const r of sLaws) {
      const [biz, cname, no, c, t] = r.cells
      if (!biz && !c && !t) continue
      if (BIZ.indexOf(biz) < 0) { errors.push({ sheet: '法规依据', row: r.row, msg: '类别码不在字典内：' + biz }); continue }
      if (!c) { errors.push({ sheet: '法规依据', row: r.row, msg: '条文出处为空' }); continue }
      if (!t) { errors.push({ sheet: '法规依据', row: r.row, msg: '条文内容为空' }); continue }
      laws.push({ biz, cname: cname || biz, no: Number(no) || 0, code: c, text: t, ver: path, at })
    }
  } else {
    warn.push('母表无「法规依据」工作表，本次不导入法规')
  }

  // ---- 告知书模板 ----
  const sNotices = readSheet(wb, '告知书模板')
  const notices = []
  if (sNotices) {
    for (const r of sNotices) {
      const [tid, name, prefix, version, enabled, sec, no, t] = r.cells
      if (!tid && !t) continue
      if (!tid) { errors.push({ sheet: '告知书模板', row: r.row, msg: '模板ID为空' }); continue }
      if (!sec) { errors.push({ sheet: '告知书模板', row: r.row, msg: '章节为空' }); continue }
      if (!t) { errors.push({ sheet: '告知书模板', row: r.row, msg: '告知内容为空' }); continue }
      notices.push({
        tid, name: name || tid, prefix: prefix || '', version: version || '1.0',
        enabled: enabled === '停用' ? false : true,
        sec, no: Number(no) || 0, text: t, ver: path, at,
      })
    }
  } else {
    warn.push('母表无「告知书模板」工作表，本次不导入告知书')
  }

  // 模板清单必须覆盖全部类别，缺类别要报出来，不能静默少一类
  const covered = {}
  items.forEach(function (x) { covered[x.biz] = 1 })
  const missing = BIZ.filter(function (b) { return !covered[b] })
  if (missing.length) warn.push('以下类别在母表中没有任何检查项：' + missing.join(', '))

  const summary = {
    ok: errors.length === 0,
    dryRun,
    source: url,
    sheets: wb.SheetNames,
    parsed: { items: items.length, laws: laws.length, notices: notices.length },
    errors,
    warn,
  }
  if (dryRun) {
    summary.note = '预演模式，未写库。传 { dryRun: false } 才真正导入。'
    return summary
  }
  if (errors.length) {
    summary.note = '存在错误行，已中止写库（不做部分导入）。修好母表后重试。'
    return summary
  }

  const written = { items: {}, laws: {}, notices: {} }
  if (scope.indexOf('items') >= 0) {
    for (const biz of BIZ) {
      const d = items.filter(function (x) { return x.biz === biz })
      if (!d.length) continue
      written.items[biz] = await replaceGroup('InspectionItem', { biz }, d)
    }
  }
  if (scope.indexOf('laws') >= 0) {
    for (const biz of BIZ) {
      const d = laws.filter(function (x) { return x.biz === biz })
      if (!d.length) continue
      written.laws[biz] = await replaceGroup('LawRef', { biz }, d)
    }
  }
  if (scope.indexOf('notices') >= 0) {
    let tids = Array.from(new Set(notices.map(function (x) { return x.tid })))
    if (wantTids) tids = tids.filter(function (t) { return wantTids.indexOf(t) >= 0 })
    for (const tid of tids) {
      const d = notices.filter(function (x) { return x.tid === tid })
      written.notices[tid] = await replaceGroup('NoticeTemplate', { tid }, d)
    }
    summary.doneTids = tids
  }

  summary.scope = scope
  summary.written = written
  summary.note = '已按组整替换写入。表里删掉的行，库里同步消失。'
  return summary
}

async function count(colName, where) {
  try {
    const r = await db.collection(colName).where(where || {}).count()
    return r.total
  } catch (e) {
    const msg = String((e && (e.errMsg || e.message)) || '')
    if (msg.indexOf('not exist') >= 0 || msg.indexOf('-502005') >= 0) return null
    throw e
  }
}

/* ---------- 0.4.7.4 P0 修复：入口鉴权（与 sync 云函数闸2 同一模式） ----------
   check ：任何在册用户可调（只读计数，无破坏面）。
   import：仅域管理员/开发者，判定读统一名册 roster（RoleMatrix 集合）。
   修复前任意用户一次 action:import 即可整组清空重写 InspectionItem/LawRef/NoticeTemplate。
   2026-12-10：删除硬编码 ADMIN_NAMES，改读 roster.isAdmin()。 */
const roster = require('./roster.js')

async function gate(needAdmin) {
  const { OPENID } = cloud.getWXContext()
  if (!OPENID) return 'NO_OPENID'
  let reg
  try {
    reg = await db.collection('OpenidRegistry').where({ openid: OPENID }).limit(1).get()
  } catch (e) {
    return 'REG_CHECK_FAIL'
  }
  if (!reg.data || !reg.data.length) return 'NOT_REGISTERED'
  if (reg.data[0].demo === true) return 'DEMO_BLOCKED'
  if (needAdmin && !(await roster.isAdmin(reg.data[0].name))) return 'ROLE_NOT_ALLOWED'
  return null
}

exports.main = async (event = {}) => {
  const action = event.action === 'import' ? 'import' : event.action === 'check' ? 'check' : 'check'
  const denied = await gate(action === 'import')
  if (denied) return { ok: false, error: denied }
  try {
    if (action === 'import') return await doImport(event)
    const out = { ok: true, action: 'check', collections: {} }
    for (const c of ['InspectionItem', 'LawRef', 'NoticeTemplate']) {
      out.collections[c] = await count(c)
    }
    return out
  } catch (e) {
    return { ok: false, error: String((e && (e.errMsg || e.message)) || e || '未知错误') }
  }
}
