// ============================================================
// 0.4.7.3 阶段②：通用同步云函数
// 契约见《0.4.7_接口契约_20261208.md》：
// - 闸2（契约第五节）：OPENID 必须在 OpenidRegistry 在册且非演示身份
// - 闸3：落库文档打 env 标记（prod / sandbox），便于按标记清理
// - 合并裁决与 utils/store.js 的 mergeDecision 为同一套规则的镜像：
//   A 类主键去重 / B 类 updatedAt + 状态序位（wait=1 back=1 first=2 closed=3）
//   / C 类 areas 按 assignRev 整片取舍
// - 云端用 crev（云端自增流水）做增量水位，客户端本机 _rev 不入云
// 0.4.7.7 修复：crev 计数器原为非事务读-改-写，并发推送会产生重复/跳跃 crev 导致
//   增量拉取漏单；现改为事务内读-改-写（冲突自动重试 3 次），重试耗尽才退化为原逻辑。
// ============================================================
const cloud = require('wx-server-sdk');
const roster = require('./roster.js');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

/* 0.4.7.13 P1 实体级权限：角色 → 允许推送的实体集合。
   与 utils/store.js 的实体口径一致；pull 侧不做角色过滤（读取仍对全部在册用户开放，见 P1-5）。
   dev 生产按 worker 看待，仅 sandbox 演示给全权限。 */
const PUSH_ALLOW = {
  admin:  ['checks', 'messages', 'logs', 'hazards', 'notices', 'filings', 'briefings', 'areas'],
  leader: ['checks', 'messages', 'logs', 'hazards', 'notices', 'filings', 'briefings'],
  worker: ['checks', 'messages', 'logs', 'hazards'],
  dev:    ['checks', 'messages', 'logs', 'hazards'],
};
const PULL_ALLOW = {
  admin:  ['checks', 'messages', 'logs', 'hazards', 'notices', 'filings', 'briefings', 'areas'],
  leader: ['checks', 'messages', 'logs', 'hazards', 'notices', 'filings', 'briefings', 'areas'],
  worker: ['checks', 'messages', 'logs', 'hazards', 'notices', 'filings', 'briefings', 'areas'],
  dev:    ['checks', 'messages', 'logs', 'hazards', 'notices', 'filings', 'briefings', 'areas'],
};
/* hazards 销项（status=closed）仅这两个角色可做 */
const CLOSE_ROLES = ['admin', 'leader'];

const COLL = {
  checks: 'pp_checks', messages: 'pp_messages', logs: 'pp_logs', hazards: 'pp_hazards',
  notices: 'pp_notices', filings: 'pp_filings', briefings: 'pp_briefings', areas: 'pp_areas',
};
/* hazards 本地主键 _id 是云数据库保留字段名，入云前已由客户端改放 hzKey */
const PK = { checks: 'id', messages: 'id', logs: 'id', hazards: 'hzKey', notices: 'id', filings: 'id', briefings: 'id', areas: 'key' };
const KIND = { checks: 'A', messages: 'A', logs: 'A', hazards: 'B', notices: 'B', filings: 'B', briefings: 'B', areas: 'C' };
const RANK = { wait: 1, back: 1, first: 2, closed: 3 };
const META_COLL = 'pp_meta';
const REG_COLL = 'OpenidRegistry';
/* 批量查询分片大小：in 的数组长度与单次返回条数都有上限，
   分片后每片最多 100 条，既不触顶也不会把「超出上限误判为不存在」变成重复插入 */
const KEY_CHUNK = 100;

async function ensureColl(name) {
  try { await db.createCollection(name); } catch (e) { /* 已存在则忽略 */ }
}
/* 同一容器生命周期内只建一次，避免每次推送都白跑一次 createCollection */
const ensuredColls = {};
async function ensureCollOnce(name) {
  if (ensuredColls[name]) return;
  await ensureColl(name);
  ensuredColls[name] = true;
}

/* 每实体一个 crev 计数器，返回本批次可用的起始流水号（0.4.7.7：事务化） */
async function nextCrev(entity, count) {
  const inc = Math.max(count, 1);
  /* 0.4.7.7 修复：pp_meta 集合此前无任何地方创建，计数器文档 set 会因集合不存在失败，
     事务 get 也随之抛错 → 重试耗尽 → 退化路径同样失败 → crev 恒为 1，增量拉取整体失效。
     这里显式建集合，代价一次，失败也不阻塞后续流程。 */
  await ensureCollOnce(META_COLL);
  const meta = db.collection(META_COLL);
  /* 预热：确保计数器文档存在（事务内 get 不存在的文档会抛错） */
  try { await meta.doc(entity).get(); } catch (e) {
    try { await meta.doc(entity).set({ data: { rev: 0, entity: entity } }); } catch (e2) { /* 忽略 */ }
  }
  /* 事务内读-改-写：并发推送不再产生重复/跳跃 crev */
  let lastErr = null;
  for (let t = 0; t < 3; t++) {
    try {
      return await db.runTransaction(async function (tran) {
        const r = await tran.collection(META_COLL).doc(entity).get();
        const cur = (r.data && typeof r.data.rev === 'number') ? r.data.rev : 0;
        await tran.collection(META_COLL).doc(entity).update({ data: { rev: cur + inc } });
        return cur + 1;
      });
    } catch (e) { lastErr = e; /* 事务冲突自动重试 */ }
  }
  /* 重试耗尽：退化为原读-改-写，保证推送不被阻塞（低并发下可接受）。
     0.4.7.7：必须留日志，否则事务不可用（旧基础环境/未开通）时线上无迹可查 */
  console.error('[sync] crev 事务三次失败，退化为非事务读改写（可能导致 crev 重复，需排查）：',
    String((lastErr && lastErr.errMsg) || lastErr));
  let cur = 0;
  try {
    const r = await meta.doc(entity).get();
    if (r.data && typeof r.data.rev === 'number') cur = r.data.rev;
  } catch (e) { /* 无计数器文档，从 0 起 */ }
  const next = cur + inc;
  try { await meta.doc(entity).set({ data: { rev: next, entity: entity } }); } catch (e) { /* 忽略 */ }
  return cur + 1;
}

/* 与 store.mergeDecision 同一套规则的镜像（云端视角：incoming=客户端提交，existing=云端现值） */
function decide(kind, incoming, existing) {
  if (kind === 'A') return { act: existing ? 'skip' : 'insert' };
  if (kind === 'C') {
    if (!existing) return { act: 'insert' };
    const ir = incoming.assignRev || 0, er = existing.assignRev || 0;
    if (ir > er) return { act: 'replace' };
    if (ir === er) {
      /* 同版本：归属一致=幂等重推；归属不同=两台设备同时指派的真冲突，不得静默跳过 */
      if (incoming.owner === existing.owner) return { act: 'skip' };
      return { act: 'conflict', reason: 'ASSIGN_SUPERSEDED' };
    }
    return { act: 'conflict', reason: 'ASSIGN_SUPERSEDED' };
  }
  if (!existing) return { act: 'insert' };
  if ((RANK[incoming.status] || 0) < (RANK[existing.status] || 0)) {
    return { act: 'conflict', reason: 'STATUS_ROLLBACK' };
  }
  if ((incoming.updatedAt || 0) >= (existing.updatedAt || 0)) return { act: 'replace' };
  return { act: 'conflict', reason: 'B_OLDER' };
}

exports.main = async (event = {}) => {
  const ctx = cloud.getWXContext();
  const openid = ctx.OPENID || '';
  if (!openid) return { ok: false, error: 'NO_OPENID' };

  /* 闸2：在册校验 + 演示名单排除 */
  let regDoc = null;
  try {
    const reg = await db.collection(REG_COLL).where({ openid: openid }).limit(1).get();
    if (!reg.data.length) return { ok: false, error: 'NOT_REGISTERED' };
    if (reg.data[0].demo === true) return { ok: false, error: 'DEMO_BLOCKED' };
    regDoc = reg.data[0];
  } catch (e) {
    return { ok: false, error: 'REG_CHECK_FAIL', msg: String((e && e.errMsg) || e) };
  }

  /* 0.4.7.13 P1：由登记姓名取角色（权威源 RoleMatrix，与 whoami 同一套 roster）。
     名册未命中按无角色处理，只能推/拉空集合，等同无权限。 */
  const member = await roster.get(regDoc.name || '');
  const role = member ? member.role : '';
  if (!member || member.active === false) return { ok: false, error: 'INACTIVE_MEMBER' };

  const entity = event.entity;
  const collName = COLL[entity];
  if (!collName) return { ok: false, error: 'BAD_ENTITY' };
  const pk = PK[entity], kind = KIND[entity];
  const envTag = event.env === 'sandbox' ? 'sandbox' : 'prod';

  /* ---------- 拉：按云端 crev 水位取增量 ---------- */
  if (event.action === 'pull') {

    /* 0.4.7.13 P1：当前策略仅"按实体"开放，各角色 PULL_ALLOW 均为全部 8 实体，读取不变。
       如角色未命中名册（role=''）则无权限——返回 ok:true 空结果而非 ok:false，
       避免客户端 pullAll 把 8 实体当网络失败重试风暴。 */
    if (!(PULL_ALLOW[role] || []).includes(entity)) {
      return { ok: true, rows: [], deleted: [], rev: Number(event.sinceRev) || 0, more: false, denied: 'ROLE_DENIED' };
    }
    await ensureColl(collName);
    const since = Number(event.sinceRev) || 0;
    const PAGE = 200;        // 云函数侧 limit 上限 1000，取 200 兼顾单次耗时
    /* 单次调用最多翻 3 页（约 600 条）。上限不是按耗时定的，而是按返回包大小定的：
       callFunction 返回值约 1MB，一条检查记录 300~600 字节，600 条约 300KB，留足余量。
       超出部分返回 more=true，由客户端接着调下一轮（utils/cloud-sync.js 的 pullEntity）。 */
    const MAX_PAGE = 3;
    const rows = [];
    const deleted = [];
    let maxCrev = since;
    let cursor = since;
    let more = false;
    try {
      /* 0.4.7.11 修复（同步 P1）：原先只取一批 200 条，却把水位直接推到本批最大值。
         旧客户端每次冷启动只拉一轮，因此积压 500 条要 3 次冷启动才追平（分批推进，
         数据不丢，但落后时间随积压量线性增长）。改为按 crev 游标翻页：满页就继续，
         不足一页才收工；撞到 MAX_PAGE 上限时返回 more=true，水位停在已拉到的 maxCrev，
         由客户端循环调用接着拉，直到 more=false。 */
      for (let page = 0; page < MAX_PAGE; page++) {
        const got = await db.collection(collName)
          .where({ crev: _.gt(cursor) })
          .orderBy('crev', 'asc')
          .limit(PAGE)
          .get();
        const batch = got.data || [];
        if (!batch.length) { more = false; break; }
        batch.forEach(function (x) {
          if ((x.crev || 0) > maxCrev) maxCrev = x.crev;
          if (x.deleted) deleted.push(x[pk]); else rows.push(x);
        });
        cursor = batch[batch.length - 1].crev;
        if (batch.length < PAGE) { more = false; break; }
        more = (page === MAX_PAGE - 1);
      }
    } catch (e) {
      return { ok: false, error: 'PULL_FAIL', msg: String((e && e.errMsg) || e) };
    }
    return { ok: true, rows: rows, deleted: deleted, rev: maxCrev, more: more };
  }

  /* ---------- 推：批量写入，逐条裁决 ---------- */
  if (event.action === 'upsertMany') {

    /* 0.4.7.13 P1：实体级写权限。
       驳回一律返回 ok:true + denied，绝不能返回 ok:false —— 否则客户端 flushEntity
       会当成网络失败、不推进 pushed 水位、无限重试，卡住正常点检提交。
       ok:true 让客户端推进水位把越权数据消费掉（本就不该由该角色推送）。 */
    if (!(PUSH_ALLOW[role] || []).includes(entity)) {
      return { ok: true, applied: 0, conflicts: [], denied: 'ROLE_DENIED', entity: entity };
    }
    await ensureColl(collName);
    const docs = Array.isArray(event.docs) ? event.docs : [];
    const dels = Array.isArray(event.deleted) ? event.deleted : [];
    let crev = await nextCrev(entity, docs.length + dels.length);
    const conflicts = [];
    let applied = 0;

    /* 0.4.7.7 优化：一次 in 批量查出现存文档，替代逐条 await 查询（N 次往返 -> N/100 次）
       0.4.7.7 修复：in 的数组长度与单次返回条数有上限，超限部分会被当作「不存在」，
       A 类主键去重随之失效并产生云端重复单据；改按 KEY_CHUNK 分片查询 */
    const keys = [];
    const seenKey = {};
    docs.forEach(function (inc) {
      const k = inc ? inc[pk] : null;
      if (k && !seenKey[k]) { seenKey[k] = true; keys.push(k); }
    });
    const existingMap = {};
    if (keys.length) {
      try {
        for (let i = 0; i < keys.length; i += KEY_CHUNK) {
          const part = keys.slice(i, i + KEY_CHUNK);
          const found = await db.collection(collName).where({ [pk]: _.in(part) }).limit(KEY_CHUNK).get();
          (found.data || []).forEach(function (x) { existingMap[x[pk]] = x; });
        }
      } catch (e) {
        /* 批量查询失败不得当作「全部不存在」继续（A 类去重会失效），整体返回失败让客户端重试 */
        return { ok: false, error: 'PUSH_FAIL', msg: String((e && e.errMsg) || e) };
      }
    }

    for (const inc of docs) {
      const key = inc ? inc[pk] : null;
      if (!key) { conflicts.push({ local: inc, cloud: null, reason: 'NO_PK' }); continue; }
      const cur = existingMap[key] || null;
      /* 0.4.7.13 P1：隐患销项（status=closed）仅 admin/leader 可做。
         worker/dev 推送的 closed 不落库、退回客户端进 pending 留痕（reason=CLOSE_DENIED），
         不推进水位由客户端按冲突处理；避免低权限角色越权销项。 */
      if (entity === 'hazards' && inc && inc.status === 'closed' && CLOSE_ROLES.indexOf(role) < 0) {
        conflicts.push({ local: inc, cloud: cur, reason: 'CLOSE_DENIED' });
        continue;
      }
      const dec = decide(kind, inc, cur);
      if (dec.act === 'skip') continue;
      if (dec.act === 'conflict') { conflicts.push({ local: inc, cloud: cur, reason: dec.reason }); continue; }
      const body = Object.assign({}, inc);
      delete body._id;                       // 云端文档 id 由数据库管理
      delete body._rev;
      body.crev = crev++;
      body.env = envTag;                     // 闸3
      body.updatedBy = openid;
      try {
        if (cur) await db.collection(collName).doc(cur._id).update({ data: body });
        else await db.collection(collName).add({ data: body });
        applied++;
      } catch (e) {
        conflicts.push({ local: inc, cloud: cur, reason: 'WRITE_FAIL' });
      }
    }

    for (const key of dels) {
      try {
        const r = await db.collection(collName).where({ [pk]: key }).limit(1).get();
        if (r.data.length) {
          await db.collection(collName).doc(r.data[0]._id).update({
            data: { deleted: true, deletedAt: Date.now(), crev: crev++, env: envTag },
          });
          applied++;
        }
      } catch (e) { /* 目标不存在视为已完成 */ }
    }

    return { ok: true, applied: applied, conflicts: conflicts, rev: crev - 1 };
  }

  return { ok: false, error: 'BAD_ACTION' };
};
