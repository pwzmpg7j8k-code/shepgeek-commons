/**
 * SG-P002-20261230-01 补充轮 —— 双服务基座主备容灾（A 主 / B 低成本共享备用）
 * 依据：2026-12-30 13:39 负责人补充批准；不改变 13:03 产品架构。
 * 性质：纯离线内存合成数据模拟（非云端实测、不创建云资源、不写生产库、不改正式代码、不新增费用）。
 * 保留 sim.js(15) / sim-resilience.js(18) / sim-final.js(7) 全部结果与证据，不重复已通过实验。
 * 运行：node sim-dr.js  →  sim-dr-results.json
 */
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const V3_HEADER = ['建筑', '区域', '检查类别', '具体对象名称', '点位编号'];
const clone = x => JSON.parse(JSON.stringify(x));
const sha = o => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex').slice(0, 16);
let seq = 0;
const tick = () => 20261230140000 + (++seq);
const ms = t => Number((Number(process.hrtime.bigint() - t) / 1e6).toFixed(3));
const assert = (c, m) => { if (!c) throw new Error(m); };

/* 一套公共卡版本接口（只读注册表，A/B 共用，不做分叉） */
const CARD_REGISTRY = {
  'fire.402': {
    '1': [{ id: 'c1', lv: 'A', t: '栓体完好[V1]' }],
    '5': [{ id: 'c1', lv: 'A', t: '栓体完好[V5]' }, { id: 'c2', lv: 'A', t: '水带齐全[V5]' }],
  },
};
const CARD_HASH = sha(CARD_REGISTRY);

function makeSite(envId, region, faultDomain, role) {
  return {
    envId, region, faultDomain, role,
    DB: {}, SUB: {}, ROLES: {}, LAYOUTS: {},
    health: 'healthy', dbAvailable: true,
    coll(k) { if (!this.DB[k]) this.DB[k] = []; return this.DB[k]; },
    add(k, d) { const c = clone(d); c._id = c._id || 'D' + tick(); this.coll(k).push(c); return c; },
    docs(k, p) { return this.coll(k).filter(d => d.parkId === p); },
    hash(p) {
      const out = {};
      Object.keys(this.DB).sort().forEach(k => {
        out[k] = this.DB[k].filter(d => d.parkId === p)
          .sort((a, b) => String(a._id).localeCompare(String(b._id)))
          .map(d => ({ _id: d._id, parkId: d.parkId, hash: sha(d) }));
      });
      return sha(out);
    },
  };
}

/* 每个用例独立一套合成双基座，避免相互污染 */
function makeCluster() {
  const A = makeSite('env-primary-01', 'ap-shanghai', 'FD-A', 'primary');
  const B = makeSite('env-standby-01', 'ap-beijing', 'FD-B', 'standby');
  const C = {
    A, B, SITES: { A, B },
    epoch: 1, activeSite: 'A',
    verifiedParks: new Set(),
    ops: {},            // opId -> result（幂等去重）
    limits: {},         // siteKey:parkId -> 令牌计数
    queues: {},         // siteKey:parkId -> 待处理任务
    offlineQueue: [],   // DB 不可用时的离线待同步队列（按 parkId）
    handover: [],       // 切换时由旧主移交的任务
    logs: [],
    print: 0,
  };
  ['P002', 'P003'].forEach((pid, i) => {
    [A, B].forEach(s => {
      s.LAYOUTS[pid] = { buildings: [{ code: 'B1', name: '甲' + (i + 1) + '库', zones: [['A', 'A区']] }] };
      s.SUB[pid] = { 'fire.402': '5' };
      s.ROLES['U_' + pid + '_ADMIN'] = { role: 'admin', active: true, parkIds: [pid] };
      s.ROLES['U_CROSS_' + pid] = { role: 'admin', active: true, parkIds: [pid, 'P009'] };
      s.ROLES['U_NONE_' + pid] = { role: 'worker', active: true, parkIds: [] };
    });
  });
  // 用 V3.0 五列合成数据在主基座写入点位与检查记录，再同步到经验证的备用基座
  const csv = (bn, code) => ['建筑,区域,检查类别,具体对象名称,点位编号', bn + ',A区,消防器材,室外消火栓,' + code].join('\n');
  const importV3 = (s, openid, text) => {
    const lines = text.replace(/\r/g, '').split('\n').filter(Boolean);
    if (lines[0].split(',').map(x => x.trim()).join(',') !== V3_HEADER.join(',')) return { ok: false, error: 'HEADER_MISMATCH' };
    const [bn, , , name, code] = lines[1].split(',').map(x => x.trim());
    const pid = s.ROLES[openid].parkIds[0];
    const metaId = 'UID_SEQ:' + pid;
    const meta = s.coll('pp_meta').find(d => d._id === metaId);
    const n = meta ? meta.n + 1 : 1;
    if (meta) meta.n = n; else s.add('pp_meta', { _id: metaId, parkId: pid, n });
    const uid = 'UID-' + pid + '-' + String(n).padStart(4, '0');
    const d = s.add('pp_areas', { parkId: pid, uid, displayCode: code, qrToken: 'QR-' + sha(uid), building: bn, name, crev: n });
    return { ok: true, parkId: pid, uid, qrToken: d.qrToken, crev: n };
  };
  const r2 = importV3(A, 'U_P002_ADMIN', csv('甲1库', '01-A-402-01'));
  const r3 = importV3(A, 'U_P003_ADMIN', csv('甲2库', '01-A-402-01'));
  A.add('pp_checks', { parkId: 'P002', cardKey: 'fire.402', cardVersion: '5',
    itemsSnapshot: clone(CARD_REGISTRY['fire.402']['5']), note: '切换前历史', at: tick() });
  A.add('pp_checks', { parkId: 'P003', cardKey: 'fire.402', cardVersion: '5',
    itemsSnapshot: clone(CARD_REGISTRY['fire.402']['5']), note: '切换前历史', at: tick() });
  // 备用基座只承接经验证的目标园区数据集（同步后校验哈希）
  ['P002', 'P003'].forEach(pid => {
    Object.keys(A.DB).forEach(k => { B.DB[k] = (B.DB[k] || []).concat(clone(A.DB[k].filter(d => d.parkId === pid))); });
    C.verifiedParks.add(pid);
    assert(A.hash(pid) === B.hash(pid), 'verified standby copy ' + pid);
  });
  C.seed = { P002: { hash: A.hash('P002'), uid: r2.uid, qrToken: r2.qrToken }, P003: { hash: A.hash('P003'), uid: r3.uid, qrToken: r3.qrToken } };
  return C;
}

/* 健康检查 → 故障路由：仅当主服务不健康时切换到备用，epoch 递增建立唯一写权 */
function failover(C, reason) {
  if (C.activeSite === 'A' && C.A.health !== 'healthy') {
    C.epoch += 1;
    C.activeSite = 'B';
    C.logs.push({ action: 'failover', from: 'A', to: 'B', epoch: C.epoch, reason, at: tick() });
    return { ok: true, activeSite: 'B', epoch: C.epoch };
  }
  return { ok: false, error: 'FAILOVER_NOT_NEEDED' };
}
function failback(C, reason) {
  if (C.activeSite !== 'B' || C.B.health !== 'healthy' || C.A.health !== 'healthy') return { ok: false, error: 'FAILBACK_BLOCKED' };
  C.epoch += 1;
  C.activeSite = 'A';
  C.logs.push({ action: 'failback', from: 'B', to: 'A', epoch: C.epoch, reason, at: tick() });
  return { ok: true, activeSite: 'A', epoch: C.epoch };
}

/* 统一写入口：身份→园区限域→唯一写权/epoch→经验证数据→按园限流/队列→DB 可用性→幂等落库 */
function submit(C, req) {
  const { siteKey, openid, parkId, opId, epoch, action, payload } = req;
  if (C.ops[opId]) return Object.assign({ ok: true, idempotent: true }, C.ops[opId]);
  const s = C.SITES[siteKey];
  const m = s && s.ROLES[openid];
  if (!m || m.active === false || !m.parkIds.length) return { ok: false, error: 'IDENTITY_DENIED' };
  if (parkId && m.parkIds.indexOf(parkId) < 0) return { ok: false, error: 'PARK_DENIED' };
  const pid = parkId || (m.parkIds.length === 1 ? m.parkIds[0] : null);
  if (!pid) return { ok: false, error: 'PARK_AMBIGUOUS' };
  if (epoch !== C.epoch) return { ok: false, error: 'STALE_EPOCH_DENIED' };
  if (C.activeSite !== siteKey) return { ok: false, error: 'NO_WRITE_LEASE' };
  if (!C.verifiedParks.has(pid)) return { ok: false, error: 'UNVERIFIED_PARK_DATA' };
  const key = siteKey + ':' + pid;
  C.queues[key] = C.queues[key] || [];
  if (C.queues[key].length >= 200) return { ok: false, error: 'PARK_QUEUE_SATURATED', parkId: pid };
  if ((C.limits[key] || 0) >= 60) return { ok: false, error: 'PARK_RATE_LIMITED', parkId: pid };
  C.limits[key] = (C.limits[key] || 0) + 1;
  if (!s.dbAvailable) {
    C.offlineQueue.push({ opId, parkId: pid, siteKey, epoch, action, payload });
    return { ok: false, error: 'DB_UNAVAILABLE_DEGRADED', parkId: pid };
  }
  let result;
  if (action === 'importPoint') {
    const metaId = 'UID_SEQ:' + pid;
    const meta = s.coll('pp_meta').find(d => d._id === metaId);
    const n = meta ? meta.n + 1 : 1;
    if (meta) meta.n = n; else s.add('pp_meta', { _id: metaId, parkId: pid, n });
    const uid = 'UID-' + pid + '-' + String(n).padStart(4, '0');
    const d = s.add('pp_areas', { parkId: pid, uid, displayCode: payload.code, qrToken: 'QR-' + sha(uid), building: payload.bn, name: payload.name, crev: n });
    result = { ok: true, parkId: pid, uid, qrToken: d.qrToken, crev: n };
  } else if (action === 'check') {
    const ver = s.SUB[pid]['fire.402'];
    const d = s.add('pp_checks', { parkId: pid, cardKey: 'fire.402', cardVersion: ver,
      itemsSnapshot: clone(CARD_REGISTRY['fire.402'][ver]), note: payload.note, at: tick() });
    result = { ok: true, parkId: pid, id: d._id, cardVersion: ver };
  } else return { ok: false, error: 'UNKNOWN_ACTION' };
  C.ops[opId] = result;
  C.logs.push({ action, opId, parkId: pid, siteKey, epoch, at: tick() });
  return result;
}

/* 离线待同步对账：DB 恢复后按 parkId 重放，受 opId 幂等与 epoch 写权约束 */
function flushOffline(C, siteKey, epoch) {
  let flushed = 0, rejected = 0;
  const pending = C.offlineQueue.slice();
  C.offlineQueue = [];
  pending.forEach(item => {
    const r = submit(C, { siteKey, openid: 'U_' + item.parkId + '_ADMIN', parkId: item.parkId,
      opId: item.opId, epoch, action: item.action, payload: item.payload });
    if (r.ok) flushed++; else rejected++;
  });
  return { flushed, rejected, left: C.offlineQueue.length };
}

const cases = [];
function run(id, group, name, exp, evidenceGuide, improvement, fn) {
  const t = process.hrtime.bigint();
  const c = { id, group, name, status: 'PASS', expectation: exp, evidenceGuide, improvement };
  try {
    const ret = fn();
    c.evidence = ret;
    if (ret && ret.status) c.status = ret.status;
  }
  catch (e) { c.status = 'FAIL'; c.evidence = { error: e.message }; }
  c.durationMs = ms(t);
  cases.push(c);
}
function mark(status, extra) { return Object.assign({ status }, extra); }

/* DR01：独立运行资源校验 —— 不得以两份代码或同一故障域冒充独立容灾 */
run('DR01', '独立运行资源', '拒绝同环境两份代码或同故障域冒充双基座',
  'A/B 必须 envId 不同、故障域不同；相同 envId 或相同故障域须 fail-closed',
  '分别以 envId 相同、faultDomain 相同发起双基座校验，核对均被拒绝且无写权交接',
  '在 CloudBase 环境绑定层用 envId + 故障域元数据双校验，不靠代码目录区分',
  () => {
    const C = makeCluster();
    const verify = (a, b) => {
      if (!a.envId || !b.envId || a.envId === b.envId) return { ok: false, error: 'SAME_ENV_NOT_INDEPENDENT' };
      if (a.faultDomain === b.faultDomain) return { ok: false, error: 'SAME_FAULT_DOMAIN' };
      return { ok: true };
    };
    const sameEnv = verify(C.A, makeSite(C.A.envId, 'ap-beijing', 'FD-B', 'standby'));
    const sameFd = verify(C.A, makeSite('env-standby-01', 'ap-shanghai', C.A.faultDomain, 'standby'));
    const good = verify(C.A, C.B);
    assert(!sameEnv.ok && sameEnv.error === 'SAME_ENV_NOT_INDEPENDENT', 'same env rejected');
    assert(!sameFd.ok && sameFd.error === 'SAME_FAULT_DOMAIN', 'same fault domain rejected');
    assert(good.ok && C.activeSite === 'A', 'valid pair passes');
    return { sameEnv, sameFd, good, envA: C.A.envId, envB: C.B.envId, faultDomains: [C.A.faultDomain, C.B.faultDomain] };
  });

/* DR02：健康检查与故障路由 —— 服务故障切 B，二维码与历史不变 */
run('DR02', '健康检查与故障路由', 'A 服务故障自动路由至 B，二维码映射与检查历史哈希不变',
  'A 健康时全部走 A；A 服务不可用时 epoch 递增、唯一写权交 B，B 上 P002/P003 数据与 A 切换前一致',
  '在 A 执行一次检查后令 A.health="down"，触发 failover，在 B 执行检查并比对二维码与历史哈希',
  '健康检查间隔与连续失败阈值须在隔离环境标定，避免抖动导致频繁切换',
  () => {
    const C = makeCluster();
    const before = { P002: C.A.hash('P002'), P003: C.A.hash('P003') };
    const pre = submit(C, { siteKey: 'A', openid: 'U_P002_ADMIN', opId: 'op-dr02-pre', epoch: 1, action: 'check', payload: { note: '故障前' } });
    assert(pre.ok, 'primary write ok');
    C.A.health = 'down';
    const f = failover(C, 'SERVICE_DOWN');
    assert(f.ok && C.activeSite === 'B' && C.epoch === 2, 'failover with new epoch');
    const post = submit(C, { siteKey: 'B', openid: 'U_P002_ADMIN', opId: 'op-dr02-post', epoch: C.epoch, action: 'check', payload: { note: '备用接管' } });
    assert(post.ok, 'standby write ok');
    const p3 = submit(C, { siteKey: 'B', openid: 'U_P003_ADMIN', opId: 'op-dr02-p3', epoch: C.epoch, action: 'check', payload: { note: 'P003接管' } });
    assert(p3.ok, 'P003 standby write ok');
    const areas = C.B.docs('pp_areas', 'P002').filter(d => d.uid === C.seed.P002.uid);
    assert(areas.length === 1 && areas[0].qrToken === C.seed.P002.qrToken, 'qr mapping unchanged');
    assert(C.B.hash('P003') !== before.P003, 'P003 history advanced on B');
    return { failover: f, qrToken: areas[0].qrToken, cardHash: CARD_HASH,
      p2HistoryCount: C.B.docs('pp_checks', 'P002').length, p3HistoryCount: C.B.docs('pp_checks', 'P003').length,
      logs: C.logs.filter(l => l.action === 'failover').length };
  });

/* DR03：备用接管后的园区身份与权限校验 */
run('DR03', '园区身份权限验证', 'B 接管后仍执行身份归属与园区限域，跨园与无权限 fail-closed',
  '未登记/空 parkIds/指定非授权园区/未经验证园区在 B 上全部拒绝',
  'B 接管后分别用无权限身份、跨园指定、未验证 P009 与合法身份提交写操作',
  '跨环境角色与名册保持同一鉴权链路，禁止以环境切换绕过 RoleMatrix',
  () => {
    const C = makeCluster();
    C.A.health = 'down'; failover(C, 'SERVICE_DOWN');
    const e = C.epoch;
    const none = submit(C, { siteKey: 'B', openid: 'U_NONE_P002', opId: 'dr03-1', epoch: e, action: 'check', payload: {} });
    const cross = submit(C, { siteKey: 'B', openid: 'U_P002_ADMIN', parkId: 'P009', opId: 'dr03-2', epoch: e, action: 'check', payload: {} });
    const unverified = submit(C, { siteKey: 'B', openid: 'U_CROSS_P002', parkId: 'P009', opId: 'dr03-3', epoch: e, action: 'check', payload: {} });
    const ok = submit(C, { siteKey: 'B', openid: 'U_P002_ADMIN', opId: 'dr03-4', epoch: e, action: 'check', payload: { note: '合法' } });
    assert(none.error === 'IDENTITY_DENIED' && cross.error === 'PARK_DENIED', 'identity/park deny');
    assert(unverified.error === 'UNVERIFIED_PARK_DATA' && ok.ok, 'unverified park deny, legal pass');
    return { none, cross, unverified, legal: { ok: ok.ok, parkId: ok.parkId }, standbyEnvId: C.B.envId };
  });

/* DR04：按园区限流与隔离任务队列（Bulkhead） */
run('DR04', '按园区限流与隔离队列', 'B 上 P002 队列饱和与限流不牵连 P003',
  '按 (siteKey,parkId) 独立令牌桶与任务队列；P002 达上限后 P003 请求仍成功',
  '在 B 上把 P002 令牌打满并将队列塞满 200 条，随后提交 P003 检查与导入',
  '参考舱壁隔离模式按园区划分队列与配额，并优先使用平台限流控制而非手写全局计数器',
  () => {
    const C = makeCluster();
    C.A.health = 'down'; failover(C, 'SERVICE_DOWN');
    const e = C.epoch;
    C.limits['B:P002'] = 60;
    const p2Limit = submit(C, { siteKey: 'B', openid: 'U_P002_ADMIN', opId: 'dr04-p2-limit', epoch: e, action: 'check', payload: {} });
    C.queues['B:P002'] = new Array(200).fill('busy');
    const p2Queue = submit(C, { siteKey: 'B', openid: 'U_P002_ADMIN', opId: 'dr04-p2-queue', epoch: e, action: 'check', payload: {} });
    const p3 = submit(C, { siteKey: 'B', openid: 'U_P003_ADMIN', opId: 'dr04-p3', epoch: e, action: 'check', payload: { note: 'P003不受影响' } });
    const p3b = submit(C, { siteKey: 'B', openid: 'U_P003_ADMIN', opId: 'dr04-p3b', epoch: e,
      action: 'importPoint', payload: { bn: '甲2库', code: '01-A-402-02', name: '室外消火栓2' } });
    assert(p2Limit.error === 'PARK_RATE_LIMITED' && p2Queue.error === 'PARK_QUEUE_SATURATED' && p3.ok && p3b.ok, 'park-scoped throttling');
    return { p2LimitError: p2Limit.error, p2QueueError: p2Queue.error, p3Check: p3.ok,
      p3ImportUid: p3b.uid, p3Tokens: C.limits['B:P003'], p2Queue: C.queues['B:P002'].length };
  });

/* DR05：唯一写权与旧主恢复防双写 */
run('DR05', '唯一写权与防双写', '旧主 A 恢复后持旧 epoch 的写请求被拒，B 保持唯一写权',
  '切换 epoch=2 后，A 恢复不得自动抢写权；携带 epoch=1 的写请求须 STALE_EPOCH_DENIED',
  '切至 B 后令 A.health="healthy"，用 epoch=1 与 epoch=2 分别向 A 提交写，核对均不落地且 B 仍为 activeSite',
  '用单调 fencing token（epoch）绑定写租约，旧主恢复后须显式回切且完成任务对账',
  () => {
    const C = makeCluster();
    C.A.health = 'down'; failover(C, 'SERVICE_DOWN');
    C.A.health = 'healthy';
    const stale = submit(C, { siteKey: 'A', openid: 'U_P002_ADMIN', opId: 'dr05-stale', epoch: 1, action: 'check', payload: {} });
    const noLease = submit(C, { siteKey: 'A', openid: 'U_P002_ADMIN', opId: 'dr05-nolease', epoch: 2, action: 'check', payload: {} });
    const bWrite = submit(C, { siteKey: 'B', openid: 'U_P002_ADMIN', opId: 'dr05-b', epoch: 2, action: 'check', payload: { note: 'B独占写' } });
    assert(stale.error === 'STALE_EPOCH_DENIED' && noLease.error === 'NO_WRITE_LEASE' && bWrite.ok, 'single writer enforced');
    assert(C.activeSite === 'B' && C.A.docs('pp_checks', 'P002').length === 1, 'old primary did not double write');
    return { stale, noLease, activeSite: C.activeSite, epoch: C.epoch, bCheckId: bWrite.id, aCheckCount: C.A.docs('pp_checks', 'P002').length };
  });

/* DR06：切换窗口幂等去重 */
run('DR06', '幂等去重', '同一 opId 在切换窗口重复提交只落一条，uidSeq 与 crev 不重复推进',
  'opId 全局去重缓存返回首次结果；重复提交不新增文档、不推进序列',
  '在 B 接管后以同一 opId 连续两次导入点位，随后再以该 opId 向 A 重放',
  '所有写接口强制客户端携带 opId/请求去重键，服务端在切换前后共享去重账本',
  () => {
    const C = makeCluster();
    C.A.health = 'down'; failover(C, 'SERVICE_DOWN');
    const req = { siteKey: 'B', openid: 'U_P002_ADMIN', opId: 'dr06-once', epoch: C.epoch,
      action: 'importPoint', payload: { bn: '甲1库', code: '01-A-402-09', name: '灭火器箱' } };
    const r1 = submit(C, req);
    const r2 = submit(C, req);
    const r3 = submit(C, Object.assign({}, req, { siteKey: 'A', epoch: 1 }));
    const seq = C.B.coll('pp_meta').find(d => d._id === 'UID_SEQ:P002').n;
    const pts = C.B.docs('pp_areas', 'P002').filter(d => d.displayCode === '01-A-402-09');
    assert(r1.ok && r2.ok && r2.idempotent === true && r3.ok && r3.idempotent === true, 'idempotent repeat');
    assert(seq === 2 && pts.length === 1 && pts[0].uid === r1.uid, 'no duplicate point or seq');
    return { uid: r1.uid, crev: r1.crev, uidSeq: seq, pointCount: pts.length, dedupHits: 2 };
  });

/* DR07：待处理任务交接 */
run('DR07', '待处理任务交接', '切换时旧主未执行任务移交备用并逐条确认，无丢失无重复',
  'A 的 pendingTasks 按 parkId 转入 handover，B 逐条 ack，执行计数=任务数、重复=0',
  '在 A 预置 3 条 P002 与 2 条 P003 待处理任务，触发切 B 后交接执行并核对计数',
  '交接须带 opId 与 parkId，配合 DR06 幂等账本防止旧主延迟任务二次执行',
  () => {
    const C = makeCluster();
    const pending = [
      { opId: 'dr07-1', parkId: 'P002', action: 'check', payload: { note: '任务1' } },
      { opId: 'dr07-2', parkId: 'P002', action: 'check', payload: { note: '任务2' } },
      { opId: 'dr07-3', parkId: 'P002', action: 'check', payload: { note: '任务3' } },
      { opId: 'dr07-4', parkId: 'P003', action: 'check', payload: { note: '任务4' } },
      { opId: 'dr07-5', parkId: 'P003', action: 'check', payload: { note: '任务5' } },
    ];
    pending.forEach(t => {
      const k = 'A:' + t.parkId;
      C.queues[k] = C.queues[k] || [];
      C.queues[k].push(t);
    });
    C.A.health = 'down'; failover(C, 'SERVICE_DOWN');
    ['P002', 'P003'].forEach(pid => {
      const q = C.queues['A:' + pid].slice();
      C.queues['A:' + pid] = [];
      q.forEach(t => C.handover.push(Object.assign({ fromSite: 'A', toSite: 'B' }, t)));
    });
    let executed = 0, dup = 0;
    C.handover.forEach(t => {
      const r = submit(C, { siteKey: 'B', openid: 'U_' + t.parkId + '_ADMIN', parkId: t.parkId,
        opId: t.opId, epoch: C.epoch, action: t.action, payload: t.payload });
      if (r.ok && !r.idempotent) executed++; else if (r.ok && r.idempotent) dup++;
    });
    assert(executed === 5 && dup === 0 && C.handover.length === 5, 'handover all executed once');
    return { handoverCount: C.handover.length, executed, duplicated: dup,
      p2Checks: C.B.docs('pp_checks', 'P002').length, p3Checks: C.B.docs('pp_checks', 'P003').length };
  });

/* DR08：服务故障与数据库故障严格区分 */
run('DR08', '故障分类与数据灾备边界', '数据库不可用时不以服务切换代替数据灾备，走园区备份恢复或离线待同步',
  'A.dbAvailable=false 时切 B 不能把 A 数据当灾备；A 降级只读并把写转离线待同步，恢复后对账',
  '令 A 数据库不可用，提交写请求核对返回 DB_UNAVAILABLE_DEGRADED 而非静默切换；A 恢复后 flush 对账',
  '服务故障与数据故障分列告警与处置预案；数据可用性依赖各园区备份/恢复与复制，非路由切换',
  () => {
    const C = makeCluster();
    C.A.dbAvailable = false;
    const w = submit(C, { siteKey: 'A', openid: 'U_P002_ADMIN', opId: 'dr08-1', epoch: 1,
      action: 'importPoint', payload: { bn: '甲1库', code: '01-A-402-08', name: '灭火器箱' } });
    assert(w.error === 'DB_UNAVAILABLE_DEGRADED' && C.activeSite === 'A' && C.offlineQueue.length === 1, 'no fake failover for DB fault');
    C.A.dbAvailable = true;
    const f = flushOffline(C, 'A', 1);
    const seq = C.A.coll('pp_meta').find(d => d._id === 'UID_SEQ:P002').n;
    const pt = C.A.docs('pp_areas', 'P002').filter(d => d.displayCode === '01-A-402-08');
    assert(f.flushed === 1 && f.rejected === 0 && seq === 2 && pt.length === 1, 'offline reconcile');
    return { degraded: w.error, failoverTriggered: C.logs.some(l => l.action === 'failover'),
      reconcile: f, uidSeq: seq, note: '服务切换不等于数据灾备' };
  });

/* DR09：公共卡版本接口一致与历史保护 */
run('DR09', '公共卡版本接口', 'A/B 共用同一公共卡版本注册接口，接管后历史卡版本引用不变',
  'CARD_REGISTRY 哈希相等；B 上检查历史 cardKey/cardVersion/itemsSnapshot 与切换前一致',
  '切换前后比对公共卡注册表哈希与历史检查记录的版本与条款快照',
  '公共卡注册接口与版本只增不改规则在双基座统一，禁止 B 侧自行升级卡版本',
  () => {
    const C = makeCluster();
    const before = clone(C.A.docs('pp_checks', 'P002')).map(d => d.cardVersion + ':' + sha(d.itemsSnapshot));
    C.A.health = 'down'; failover(C, 'SERVICE_DOWN');
    const after = clone(C.B.docs('pp_checks', 'P002')).map(d => d.cardVersion + ':' + sha(d.itemsSnapshot));
    const regHash = sha(CARD_REGISTRY);
    assert(before.length === after.length && before.every((v, i) => v === after[i]), 'card version history unchanged');
    assert(regHash === CARD_HASH && C.B.SUB.P002['fire.402'] === '5', 'shared card registry');
    return { cardRegistryHash: regHash, historySnapshots: after, subscription: C.B.SUB.P002 };
  });

/* DR10：显式回切与审计留痕 */
run('DR10', '回切与审计', '显式回切 A 时 epoch 再递增，任务对账与回退日志完整',
  'A/B 均健康才可回切；回切后 epoch=3，旧 epoch=2 在 A 被拒，日志留痕',
  '切至 B 写入一条后令 A 恢复健康，执行 failback，核对 epoch、被拒旧请求与日志',
  '回切须人工或受控自动触发，避免在未确认数据对账前反复抖动',
  () => {
    const C = makeCluster();
    C.A.health = 'down'; failover(C, 'SERVICE_DOWN');
    submit(C, { siteKey: 'B', openid: 'U_P002_ADMIN', opId: 'dr10-b', epoch: 2, action: 'check', payload: { note: 'B期间' } });
    C.A.health = 'healthy';
    const fb = failback(C, 'PRIMARY_RECOVERED_AND_RECONCILED');
    const old = submit(C, { siteKey: 'A', openid: 'U_P002_ADMIN', opId: 'dr10-old', epoch: 2, action: 'check', payload: {} });
    const now = submit(C, { siteKey: 'A', openid: 'U_P002_ADMIN', opId: 'dr10-now', epoch: C.epoch, action: 'check', payload: { note: '回切后' } });
    assert(fb.ok && C.epoch === 3 && old.error === 'STALE_EPOCH_DENIED' && now.ok, 'controlled failback');
    const logs = C.logs.filter(l => l.action === 'failover' || l.action === 'failback');
    assert(logs.length === 2, 'audit trail');
    return { failback: fb, oldEpochRejected: old.error, events: logs.map(l => l.action + '@' + l.epoch) };
  });

/* DR11：冷/温备与双活取舍 —— 明确为分析判断，非实测 */
run('DR11', '成本运维取舍', '低成本冷/温备与双活方案取舍（不默认昂贵双活）',
  '给出适用条件、恢复时间/成本/一致性取舍；不得写成实测或报价',
  '依据 Azure Well-Architected Reliability Redundancy 与 Microsoft Learn Bulkhead 可核验要点作架构取舍',
  '先在隔离环境实测温备接管容量与恢复时长，再由负责人按业务容忍度裁定备型',
  () => mark('ANALYSIS', {
    coldSpare: '备用按全量规模配置但计算资源停止，运行成本低于温备，恢复时间更长（需先启动资源）',
    warmSpare: '备用以最小计算与数据规模空载运行，为主备设计中恢复时间最短、运行成本最高者',
    activeActive: '多实例同时承载流量、可即时故障转移，但成本、复杂度与跨实例数据一致性要求最高',
    recommendedForThisTicket: '先设计温备（B 为低成本共享备用服务）并按园区实测接管容量与 RTO/RPO；不默认双活，待容量实测与成本审批后定档',
    sourceNote: '以上取舍依据公开架构文档定性结论，本文未实测 RTO/RPO 数值或云费用',
  }));

/* DR12：CloudBase 环境绑定/路由、跨环境授权、配额费用与接管容量实测 */
run('DR12', '云端与真机实测', 'CloudBase 环境绑定/路由、跨环境授权、资源配额费用、备用接管容量与真机回归',
  '在获批隔离测试环境完成实测后方可判通过；离线内存模拟一律不算云端实测',
  '本轮未创建云环境、未部署、未跨环境授权、未做容量压测与真机切换',
  '阶段 0 获批后形成云端实测清单：envId 绑定与路由、跨环境授权、配额/费用、故障注入、接管容量、真机弱网',
  () => mark('UNTESTED', {
    items: ['CloudBase 环境绑定与健康路由', '跨环境授权与身份链路', '环境与配额/费用实测',
      '备用接管容量压测', '真实故障注入与 RTO/RPO 实测', '真机多端与弱网回归'],
    reason: '离线模拟无云资源与生产数据；不得据此宣称云端容灾已验证',
  }));

/* DR13：共享云基础设施故障对照（明确不计通过，呼应 F05/L03） */
run('DR13', '共享基础设施边界', '共享云基础设施或控制面故障时的双基座影响对照',
  '若 A/B 依赖同一云账号控制面或同区域共享基础设施，仍可能同时不可用，不得假称已隔离',
  '本轮仅作边界对照：双基座设计隔离业务运行资源，不消除共享云控制面故障域',
  '若要求控制面级容灾，须评估跨账号/跨区域独立环境与数据复制，另行审批资源与费用',
  () => mark('NOT_ISOLATED', {
    reason: '共享云控制面/区域级故障可同时影响 A 与 B；本项明确不计通过',
    relationToExisting: '与 F05（共享运行时/数据库进程）、L03（共享请求队列饱和）同属共享层边界',
  }));

const count = s => cases.filter(c => c.status === s).length;
const summary = {
  total: cases.length, pass: count('PASS'), fail: count('FAIL'),
  untested: count('UNTESTED'), notIsolated: count('NOT_ISOLATED'), analysis: count('ANALYSIS'),
};
const result = {
  ticket: 'SG-P002-20261230-01', round: 'DR_DUAL_BASE_ACTIVE_PASSIVE',
  mode: 'LOCAL_OFFLINE_SIMULATION_NOT_CLOUD_TEST', generatedAt: '2026-12-30',
  scope: '仅补充 13:39 双服务基座主备容灾章节，不改变 13:03 产品架构',
  preservedRounds: {
    'sim-results.json': '15/15 PASS',
    'sim-resilience-results.json': '11 PASS / 0 FAIL / 4 UNTESTED / 2 NOT_ISOLATED / 1 ANALYSIS',
    'sim-final-results.json': '6 PASS / 0 FAIL / 1 UNTESTED',
  },
  summary, cases,
};
fs.writeFileSync(path.join(__dirname, 'sim-dr-results.json'), JSON.stringify(result, null, 2), 'utf8');
console.log('=== SG-P002-20261230-01 补充轮：双服务基座主备容灾（非云端实测）===');
cases.forEach(c => console.log('[' + c.status + '] ' + c.id + ' ' + c.group + '｜' + c.name + ' (' + c.durationMs + 'ms) → ' + JSON.stringify(c.evidence)));
console.log('SUMMARY: ' + JSON.stringify(summary));
process.exit(summary.fail ? 1 : 0);
