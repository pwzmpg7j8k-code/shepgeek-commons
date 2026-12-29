// ============================================================
// 0.4.7.3 阶段②：云端同步编排层
// 契约见《0.4.7_接口契约_20261208.md》：
// - 只通过 store 暴露的六个契约函数（list/get/upsert/upsertMany/remove/pull）
//   与数据交互，不直接读写 d.checks / d.hazards 等内部字段（契约第二节）
// - 推送 = 本机增量（store.pull 按水位取）→ 云函数 sync 落库
// - 拉取 = 云函数 sync 按云端 crev 水位取增量 → store.upsert 合并
// - 冲突一律进 pending 待确认队列，本地版本保留 7 天不销毁（契约第四节）
// - 沙箱/演示数据三道闸之闸1 在此实现（契约第五节）；闸2/闸3 在 sync 云函数
// - 本阶段页面零改动：无弹窗、无新入口
// ============================================================
const store = require('./store.js');

const ENTITIES = ['checks', 'messages', 'logs', 'hazards', 'notices', 'filings', 'briefings', 'areas'];
const CHUNK = 100;          // 每次 upsertMany 最多带 100 条，避免云函数超时
let running = false;
/* 0.4.7.11 补同步触发点：页面切回（onShow）开始拉增量。
   8 个实体串行拉一轮 = 8 次云调用，不加节流会被页面来回切换打成风暴，
   故整轮拉取做 30 秒新鲜度节流：30 秒内各页面重复调用只认第一轮。
   冷启动/网络恢复由 runAll 传 force 绕过（那是真正需要立刻对齐的时刻）。 */
const FRESH_MS = 30 * 1000;
let lastPullAt = 0;

function callSync(payload) {
  return new Promise(function (resolve) {
    if (typeof wx === 'undefined' || !wx.cloud || !wx.cloud.callFunction) {
      return resolve({ ok: false, error: 'NO_CLOUD' });
    }
    wx.cloud.callFunction({ name: 'sync', data: payload })
      .then(function (r) { resolve(r && r.result ? r.result : { ok: false, error: 'BAD_RESULT' }); })
      .catch(function (e) {
        resolve({ ok: false, error: 'NET', msg: (e && e.errMsg) || String(e) });
      });
  });
}

/* 云端文档与本地文档的字段映射：hazards 的本地主键 _id 在云数据库是保留字段名，
   入云时改放 hzKey；本地 _rev 只在本机有意义，不入云。 */
function toCloud(ent, doc) {
  const c = JSON.parse(JSON.stringify(doc));
  delete c._rev;
  if (ent === 'hazards') { c.hzKey = c._id; delete c._id; }
  return c;
}
function fromCloud(ent, doc) {
  const c = Object.assign({}, doc);
  delete c._id;                       // 云端文档 id 不进本地状态
  delete c.crev;                      // 云端流水位不进本地状态
  if (ent === 'hazards') { if (c.hzKey) c._id = c.hzKey; delete c.hzKey; }
  return c;
}

/* 冲突留痕：本地版本另存 pending，不销毁（契约第四节） */
function parkPending(entity, localVer, cloudVer, reason) {
  store.pushPending({
    entity: entity,
    entityId: (localVer && (localVer._id || localVer.id || localVer.key)) ||
              (cloudVer && (cloudVer._id || cloudVer.id || cloudVer.key)) || '',
    local: localVer || null,
    cloud: cloudVer || null,
    reason: reason || '',
  });
}

/* 推：单实体本机增量 → 云端。断网/云异常时保留水位，下次重推（不丢不重） */
function flushEntity(ent) {
  const wm = store.syncWatermarkAll();
  const delta = store.pull(ent, wm.pushed[ent] || 0);
  if (!delta.rows.length && !delta.deleted.length) return Promise.resolve({ ok: true, skipped: true });
  const docs = delta.rows.map(function (r) { return toCloud(ent, r); });
  const dels = delta.deleted;
  let conflicts = 0;
  let netFail = false;
  let chain = Promise.resolve();
  for (let i = 0; i < docs.length; i += CHUNK) {
    const batch = docs.slice(i, i + CHUNK);
    const delBatch = (i === 0) ? dels : [];
    chain = chain.then(function () {
      return callSync({ action: 'upsertMany', entity: ent, docs: batch, deleted: delBatch, env: 'prod' })
        .then(function (res) {
          if (!res || !res.ok) { netFail = true; return; }
          (res.conflicts || []).forEach(function (c) {
            parkPending(ent, c.local ? fromCloud(ent, c.local) : null,
                        c.cloud ? fromCloud(ent, c.cloud) : null, c.reason);
            conflicts++;
          });
        });
    });
  }
  return chain.then(function () {
    if (netFail) return { ok: false, net: true, conflicts: conflicts };
    store.setSyncWatermark('pushed', ent, delta.rev);
    return { ok: true, pushed: docs.length + dels.length, conflicts: conflicts };
  });
}

/* 拉：单实体云端增量 → 本机合并。云端 rev 更高的整片区域以云端为准并留痕（契约 C 类） */
/* 拉一个实体。0.4.7.11 二次修正：云函数单次只回一小批（约 600 条，守 1MB 返回上限），
   超出部分带 more=true；这里按 more 循环拉，直到拉完或撞到 LOOP_MAX。
   这样「积压多少」与「要冷启动几次」彻底解耦：一次 onShow 内即可追平。
   LOOP_MAX 只防死循环（云端 crev 异常时不至于无限调），撞上限时剩余部分下次接着拉。 */
const LOOP_MAX = 8;          // 单个实体单次最多 8 轮（约 4800 条）
function pullEntity(ent) {
  let applied = 0, conflicts = 0, rounds = 0;
  function one() {
    const wm = store.syncWatermarkAll();
    return callSync({ action: 'pull', entity: ent, sinceRev: wm.pulled[ent] || 0 })
      .then(function (res) {
        if (!res || !res.ok) return { ok: false, net: true };
        let batch = 0;
        (res.rows || []).forEach(function (raw) {
          const doc = fromCloud(ent, raw);
          const before = ent === 'areas' ? doc.assignRev || 0 : 0;
          const r = store.upsert(ent, doc);
          if (r && r.conflict) {
            parkPending(ent, r.local, r.cloud, r.reason);
            conflicts++;
          } else if (r && r.ok) {
            /* C 类：云端整片覆盖了本机已有指派（本机 rev>0）→ 明确留痕，让用户知道
               「您的指派已被云端覆盖」而不是静默替换 */
            if (ent === 'areas' && before > 0 && r.doc && (r.doc.assignRev || 0) >= before && !r.deduped) {
              parkPending(ent, null, doc, 'ASSIGN_FROM_CLOUD');
            }
            applied++;
          }
        });
        (res.deleted || []).forEach(function (pk) { store.remove(ent, pk); });
        /* 水位按本批返回值推进；没拉到新数据时保持原水位，避免把水位写成 0 触发全量重拉 */
        const rev = Number(res.rev) || 0;
        if (rev > (wm.pulled[ent] || 0)) store.setSyncWatermark('pulled', ent, rev);
        rounds++;
        if (res.more && rounds < LOOP_MAX) return one();
        return { ok: true, pulled: applied, conflicts: conflicts, more: !!res.more, rounds: rounds };
      });
  }
  return one();
}

function flush() {
  if (store.syncGate()) return Promise.resolve({ ok: true, skipped: 'SANDBOX' });   // 闸1
  const out = { ok: true, entities: {}, net: false };
  let chain = Promise.resolve();
  ENTITIES.forEach(function (ent) {
    chain = chain.then(function () {
      return flushEntity(ent).then(function (r) { out.entities[ent] = r; if (r.net) out.net = true; });
    });
  });
  return chain.then(function () { return out; });
}

function pullAll(opts) {
  if (store.syncGate()) return Promise.resolve({ ok: true, skipped: 'SANDBOX' });   // 闸1
  const force = !!(opts && opts.force);
  if (!force && (Date.now() - lastPullAt) < FRESH_MS) {
    return Promise.resolve({ ok: true, skipped: 'FRESH' });
  }
  lastPullAt = Date.now();      // 先占位，防同页并发重入
  const out = { ok: true, entities: {}, net: false };
  let chain = Promise.resolve();
  ENTITIES.forEach(function (ent) {
    chain = chain.then(function () {
      return pullEntity(ent).then(function (r) { out.entities[ent] = r; if (r.net) out.net = true; });
    });
  });
  return chain.then(function () {
    /* 整轮出现网络失败时不保留新鲜度，下次 onShow 立刻重试；只有成功才吃满 30 秒 */
    if (out.net) lastPullAt = 0;
    return out;
  });
}

/* 0.4.7.11 补同步触发点：只推指定实体（点检提交后立刻上行，不必等冷启动）。
   点检记录是 A 类只增不改，推一轮 checks 就足以让域管理员端派生「已检」。 */
function flushSome(ents) {
  if (store.syncGate()) return Promise.resolve({ ok: true, skipped: 'SANDBOX' });   // 闸1
  const out = { ok: true, entities: {}, net: false };
  const list = Array.isArray(ents) ? ents : [];
  let chain = Promise.resolve();
  list.forEach(function (ent) {
    if (ENTITIES.indexOf(ent) < 0) return;
    chain = chain.then(function () {
      return flushEntity(ent).then(function (r) { out.entities[ent] = r; if (r.net) out.net = true; });
    });
  });
  /* 链尾显式回传汇总结果：不然 Promise 会 resolve 成 undefined，调用方拿不到 entities/net */
  return chain.then(function () { return out; });
}

/* 入口：先拉后推。running 防重入（页面并发触发/网络恢复回调叠加时只跑一轮） */
function runAll() {
  if (running) return Promise.resolve({ ok: false, error: 'BUSY' });
  running = true;
  return pullAll({ force: true })
    .then(function (p) { return flush().then(function (f) { return { ok: true, pull: p, flush: f }; }); })
    .then(function (r) { running = false; return r; })
    .catch(function (e) { running = false; return { ok: false, error: String(e) }; });
}

/* ---------- 0.4.7.4 P0 修复：照片上云 ----------
   chooseMedia 返回的 tempFilePath 是微信临时文件，换机/清缓存/隔日即失效，
   取证链等于断的。提交点检前先传云存储，记录只存 fileID。
   失败不阻塞提交：退回存临时路径（与旧行为一致），由调用方降级。 */
function uploadPhoto(tempFilePath, code) {
  return new Promise(function (resolve) {
    if (!wx.cloud || !wx.cloud.uploadFile) return resolve({ ok: false, error: 'NO_CLOUD' });
    if (!tempFilePath) return resolve({ ok: false, error: 'NO_FILE' });
    const safe = String(code || 'unknown').replace(/[^A-Za-z0-9-]/g, '_');
    const cloudPath = 'photos/' + safe + '/' + Date.now() + '-' + Math.floor(Math.random() * 10000) + '.jpg';
    wx.cloud.uploadFile({
      cloudPath: cloudPath,
      filePath: tempFilePath,
      success: function (res) { resolve({ ok: true, fileID: res.fileID, cloudPath: cloudPath }); },
      fail: function (e) { resolve({ ok: false, error: (e && e.errMsg) || 'UPLOAD_FAIL' }); },
    });
  });
}

module.exports = { runAll: runAll, flush: flush, flushSome: flushSome, pullAll: pullAll, uploadPhoto: uploadPhoto };
