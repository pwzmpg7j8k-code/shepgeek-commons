/**
 * dbinit —— 0.4.1 建库云函数（只建结构，不导数据）
 *
 * 用途：按修订版种子 0.4.1-rev1 的集合清单创建空集合。
 * 边界：本函数不调用 add / update / remove，不写入任何一条文档；
 *       不创建索引（官方索引入口在控制台），不修改权限。
 *
 * 调用方式：
 *   preview（默认）：event = {}                 -> 只返回将要创建的集合清单，不落库
 *   apply          ：event = { mode: 'apply' } -> 真正创建集合，已存在则跳过
 *   可选过滤       ：event = { mode: 'apply', only: ['Area', 'PointGroup'] }
 *
 * 官方依据：Database.createCollection 仅支持云函数端；集合已存在会创建失败。
 *   https://developers.weixin.qq.com/miniprogram/dev/wxcloudservice/wxcloud/reference-sdk-api/database/Database.createCollection.html
 */

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

const SCHEMA_VERSION = '0.4.1-rev1'

// 21 个集合 = 数据字典 17 个核心实体 + PointGroup（裁决3）+ RoleMatrix + RuleParameters（种子配置集合）+ OpenidRegistry（身份登记，2026-12-03）
// 首期不建：SyncQueue（信号全覆盖，离线同步为伪需求）、BackupJob（改用云开发平台自带备份）——裁决5
const COLLECTIONS = [
  // 主数据（实测种子有数据）
  'Organization',
  'Area',
  'PointGroup',          // 裁决3 新增：Binding.targetId 的合法目标来源
  'Location',
  'InspectionItem',
  'Template',
  'TemplateBinding',
  'ApplicabilityRule',
  'RoleMatrix',          // 种子内为对象，导入时需展开为 4 条角色文档
  'RuleParameters',
  'NoticeTemplate',      // 2026-12-04 新增：告知书模板（8 类 155 条），与 InspectionItem 同批入库
  'LawRef',              // 2026-12-04 新增：检查项法规依据（67 条），条条有出处
  'OpenidRegistry',      // 2026-12-03 新增：身份登记（openid+姓名+手机号，方案 B 自动登记）

  // 业务数据（种子无数据，结构先建；Incident/Tenant/Training 首期标"未启用"）
  'InspectionTask',
  'InspectionRecord',
  'Hazard',
  'CorrectiveAction',
  'Incident',            // 未启用
  'Permit',
  'Contractor',
  'Tenant',              // 未启用
  'Training',            // 未启用
  'AuditLog'
]

// 集合已存在时的错误文案在不同 SDK 版本略有差异，只认明确含"存在/exist"的报错，
// 其余一律记为 failed，避免把真实故障误判为"已存在"。
function isAlreadyExists(err) {
  const msg = String((err && (err.errMsg || err.message)) || err || '')
  return /already\s*exist|collection\s+exist|已存在|exist/i.test(msg)
}

/* ---------- 0.4.7.4 P2 修复：入口鉴权（与 template/sync 同一模式） ----------
   建库/泄露集合清单面较小，任何在册用户可调 preview；apply 改库，仅管理员。
   2026-12-10：管理员判定改读统一名册 roster（RoleMatrix 集合），删除硬编码 ADMIN_NAMES。 */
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

/* 2026-12-10 新增：名册种子写入（幂等）。
   把 roster.SEED 的 10 人写进 RoleMatrix 集合，使「统一名册」从种子态切到数据库权威态。
   - 只补缺失的人，不覆盖已存在的文档——控制台手工调整过的 role/title 不会被冲掉。
   - 需要管理员权限（沿用 apply 的 gate）。
   - 调用方式：{ mode: 'seedRoster' }；先传 { mode: 'seedRoster', preview: true } 可预演。 */
async function seedRoster(preview) {
  const out = { ok: true, action: 'seedRoster', preview: !!preview, added: [], existed: [], failed: [] };
  const coll = db.collection(roster.COL);
  for (let i = 0; i < roster.SEED.length; i++) {
    const one = roster.SEED[i];
    try {
      if (!preview) {
        const q = await coll.where({ name: one.name }).count();
        if (q.total > 0) { out.existed.push(one.name); continue; }
        await coll.add({ data: {
          name: one.name, role: one.role, title: one.title, active: true,
          createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
          note: '由 dbinit seedRoster 初始化；日常加人改岗请在云开发控制台修改本集合'
        } });
      }
      out.added.push(one.name);
    } catch (e) {
      out.failed.push({ name: one.name, error: String((e && (e.errMsg || e.message)) || e) });
    }
  }
  out.ok = out.failed.length === 0;
  out.note = preview
    ? '预演模式：未写入任何文档。传 { mode: "seedRoster" } 才真正写入。'
    : '已补齐名册；RoleMatrix 现为权威来源，以后加人改岗只改此集合，无需部署云函数。';
  return out;
}

exports.main = async (event = {}) => {
  const isSeed = event.mode === 'seedRoster'
  const denied = await gate(isSeed || event.mode === 'apply')
  if (denied) return { ok: false, error: denied }
  if (isSeed) return seedRoster(event.preview === true)
  const mode = event.mode === 'apply' ? 'apply' : 'preview'
  const only = Array.isArray(event.only) && event.only.length > 0 ? event.only : null

  let targets = COLLECTIONS
  if (only) {
    const unknown = only.filter(function (n) { return COLLECTIONS.indexOf(n) === -1 })
    if (unknown.length > 0) {
      return {
        ok: false,
        mode: mode,
        error: '未知集合名，未执行任何操作',
        unknown: unknown,
        validCollections: COLLECTIONS
      }
    }
    targets = only
  }

  const result = {
    ok: true,
    mode: mode,
    schemaVersion: SCHEMA_VERSION,
    total: targets.length,
    created: [],
    existed: [],
    failed: [],
    skipped: mode === 'preview' ? targets : [],
    env: process.env.SCF_ENV || '',
    note: mode === 'preview'
      ? '预览模式：未创建任何集合。传 { mode: "apply" } 才真正建库。'
      : '已创建空集合，未写入任何文档；索引与权限需在云开发控制台按清单设置。'
  }

  if (mode !== 'apply') {
    return result
  }

  for (let i = 0; i < targets.length; i++) {
    const name = targets[i]
    try {
      await db.createCollection(name)
      result.created.push(name)
    } catch (e) {
      if (isAlreadyExists(e)) {
        result.existed.push(name)
      } else {
        result.failed.push({
          collection: name,
          error: String((e && (e.errMsg || e.message)) || e || '未知错误')
        })
      }
    }
  }

  result.ok = result.failed.length === 0
  return result
}
