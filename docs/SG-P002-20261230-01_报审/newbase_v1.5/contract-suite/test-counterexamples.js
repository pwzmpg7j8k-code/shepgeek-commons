/**
 * DoT 17:30 独立验收 8 项反证（N01–N08）逐项复现与修复后断言
 * 运行：node newbase/test-counterexamples.js → 结果写入 newbase/test-counterexamples-results.json
 * 性质：纯离线内存合成，非云端实测；原 51 项断言不删不改弱，本脚本独立追加。
 */
'use strict';
let __ctx, __auth;
const sync = (o, pid, extra) => Object.assign({ restoreEpoch: (__ctx.restoreEpoch[pid] || 0),
  accountId: o === 'ADM_P003' || pid === 'P003' ? 'A3' : 'A1',
  deviceId: o === 'ADM_P003' || pid === 'P003' ? 'D3' : 'D1' }, extra || {});
const cp = pid => __auth.authorizeControlPlane('ADM_' + pid, pid, 'route_admin');
const fs = require('fs');
const path = require('path');
const { createContext, ROLES, assert, sha, clone } = require('../core.js');
const { createAuth } = require('../m1-auth.js');
const { createRouter } = require('../m2-router.js');
const { createCards } = require('../m3-cards.js');
const { createData } = require('../m4-data.js');
const { createScheduler } = require('../m5-scheduler.js');

const cases = [];
function counterexample(id, title, fn) {
  const t = process.hrtime.bigint();
  try {
    const evidence = fn();
    cases.push({ id, title, status: 'PASS', evidence, ms: Number((Number(process.hrtime.bigint() - t) / 1e6).toFixed(3)) });
  } catch (e) {
    cases.push({ id, title, status: 'FAIL', error: e.message, ms: Number((Number(process.hrtime.bigint() - t) / 1e6).toFixed(3)) });
  }
}

function fixture() {
  const ctx = createContext('counterexamples-offline');
  const auth = createAuth(ctx);
  const router = createRouter(ctx, auth);
  const cards = createCards(ctx, auth);
  const data = createData(ctx, auth);
  const scheduler = createScheduler(ctx, auth);
  __ctx = ctx; __auth = auth;
  ['P002', 'P003'].forEach(pid => auth.registerPark({ parkId: pid, group: 'G1',
    layout: { buildings: [{ code: 'B1', name: pid + '库', zones: [['A', 'A区']] }] } }));
  [
    ['ADM_P002', ROLES.ADMIN, ['P002']], ['ADM_P003', ROLES.ADMIN, ['P003']],
    ['AREA_P002', ROLES.AREA_ADMIN, ['P002']], ['LEAD_P002', ROLES.LEADER, ['P002']],
  ].forEach(([o, r, ps]) => {
    auth.registerIdentity(o, { role: r, parkIds: ps });
    auth.registerDeviceBinding(o, { accountId: o === 'ADM_P003' ? 'A3' : 'A1', deviceIds: [o === 'ADM_P003' ? 'D3' : 'D1'] });
  });
  const pub = auth.authorize('ADM_P002', 'P002', 'card_publish');
  cards.publishCard(pub, 'fire.402', '1', [{ id: 'c1', lv: 'A', t: 'V1' }], true);
  cards.subscribe(auth.authorize('ADM_P002', 'P002', 'park_write'), 'fire.402', '1');
  cards.subscribe(auth.authorize('ADM_P003', 'P003', 'park_write'), 'fire.402', '1');
  return { ctx, auth, router, cards, data, scheduler,
    imp: pid => auth.authorize('ADM_' + pid, pid, 'point_import'),
    wr: pid => auth.authorize('ADM_' + pid, pid, 'park_write'),
    rd: pid => auth.authorize('ADM_' + pid, pid, 'park_read'),
    bak: pid => auth.authorize('ADM_' + pid, pid, 'park_backup'),
    res: pid => auth.authorize('ADM_' + pid, pid, 'park_restore'),
    op: pid => auth.authorize('ADM_' + pid, pid, 'route_admin'),
  };
}
const pt = (pid, n) => ({ id: 'PT-' + pid + '-' + n, parkId: pid, displayCode: '01-A-402-' + n, qrToken: 'QR-' + pid + '-' + n });

counterexample('N01', '同园区多实体交织变更序号：按实体连续确认，不误报缺口、不断流', () => {
  const { ctx, data, rd } = fixture();
  ctx.appendChange('P002', 'point_index', 'add', 'PT-1', pt('P002', '01'));
  ctx.appendChange('P002', 'pp_checks', 'add', 'CHK-1', { id: 'CHK-1', parkId: 'P002' });
  ctx.appendChange('P002', 'point_index', 'add', 'PT-2', pt('P002', '02'));
  const r = data.pull(rd('P002'), 'point_index', 'down', sync('ADM_P002', 'P002'));
  assert(r.ok && r.ops.length === 2 && r.watermark === 2, 'entity-continuous pull without gap');
  assert(r.ops.map(e => e.entitySeq).join(',') === '1,2' && r.ops.map(e => e.seq).join(',') === '1,3', 'global vs entity seq');
  assert(r.ops.every(e => e.entity === 'point_index' && e.parkId === 'P002'), 'entity scoped');
  return { globalSeqs: r.ops.map(e => e.seq), entitySeqs: r.ops.map(e => e.entitySeq), watermark: r.watermark, gap: false };
});

counterexample('N02', '备份内容哈希/可信来源/目标园区：篡改阻断且全局零变化', () => {
  const { ctx, data, bak, res, imp } = fixture();
  data.importTransactional(imp('P002'), 'point_index', [pt('P002', '01'), pt('P002', '02')], 'op-c-20');
  data.importTransactional(imp('P003'), 'point_index', [pt('P003', '01')], 'op-c-21');
  const good = data.backupPark(bak('P002'), 'P002');
  assert(good.ok && good.bundle.dataHash === sha(good.bundle.data), 'signed backup');
  const snapshot = JSON.stringify({ data: ctx.data, seq: ctx.seq, entitySeq: ctx.entitySeq,
    conflicts: ctx.conflicts, watermarks: ctx.watermarks, parks: ctx.parks });
  const p2Hash = ctx.parkHash('P002'), p3Hash = ctx.parkHash('P003');

  const tamperedData = clone(good.bundle);
  tamperedData.data.point_index[0].displayCode = 'TAMPERED';
  const r1 = data.restorePark(res('P002'), 'P002', tamperedData);
  const tamperedHash = clone(good.bundle);
  tamperedHash.hash = 'deadbeefdeadbeef';
  const r2 = data.restorePark(res('P002'), 'P002', tamperedHash);
  const forged = clone(good.bundle);
  forged.data.point_index[0].displayCode = 'FORGED-BUT-HASHED';
  forged.dataHash = sha(forged.data);
  const { hash: ignored, ...forgedBody } = forged;
  forged.hash = sha(forgedBody);
  const r3 = data.restorePark(res('P002'), 'P002', forged);
  const cross = clone(good.bundle);
  cross.parkId = 'P003';
  const r4 = data.restorePark(res('P002'), 'P002', cross);

  assert(r1.error === 'BACKUP_CONTENT_TAMPERED', 'content hash enforced');
  assert(r2.error === 'BACKUP_HASH_INVALID', 'bundle hash enforced');
  assert(r3.error === 'UNTRUSTED_BACKUP_SOURCE', 'trusted source enforced');
  assert(r4.error === 'INVALID_BACKUP_BUNDLE', 'target park enforced');
  assert(JSON.stringify({ data: ctx.data, seq: ctx.seq, entitySeq: ctx.entitySeq,
    conflicts: ctx.conflicts, watermarks: ctx.watermarks, parks: ctx.parks }) === snapshot, 'global unchanged');
  assert(ctx.parkHash('P002') === p2Hash && ctx.parkHash('P003') === p3Hash, 'park hashes unchanged');
  const legit = data.restorePark(res('P002'), 'P002', good.bundle);
  assert(legit.ok, 'legit backup still restorable');
  return { contentTampered: r1.error, hashTampered: r2.error, untrusted: r3.error,
    crossPark: r4.error, globalUnchanged: true, legitRestore: legit.ok };
});

counterexample('N03', '调度幂等键绑定授权园区/动作/载荷，跨园同 opId 明确拒绝', () => {
  const { ctx, data, scheduler, wr, rd } = fixture();
  const lease = scheduler.lease();
  const req = Object.assign({ opId: 'SAME-OP-001', payload: { v: 1 } }, lease);
  const first = scheduler.submitLeased(wr('P002'), 'syncTask', req, () => ({ ok: true, parkId: 'P002', v: 1 }));
  const repeat = scheduler.submitLeased(wr('P002'), 'syncTask', req, () => ({ ok: true, parkId: 'P002', v: 1 }));
  const otherPark = scheduler.submitLeased(wr('P003'), 'syncTask', req, () => ({ ok: true, parkId: 'P003', v: 1 }));
  const otherAction = scheduler.submitLeased(wr('P002'), 'otherTask', req, () => ({ ok: true, parkId: 'P002', v: 1 }));
  const otherPayload = scheduler.submitLeased(wr('P002'), 'syncTask',
    Object.assign({ opId: 'SAME-OP-001', payload: { v: 2 } }, lease),
    () => ({ ok: true, parkId: 'P002', v: 2 }));
  assert(first.ok && first.parkId === 'P002' && repeat.ok && repeat.idempotent && repeat.parkId === 'P002', 'same scope idempotent');
  assert(otherPark.error === 'IDEMPOTENCY_KEY_CONFLICT' && otherAction.error === 'IDEMPOTENCY_KEY_CONFLICT' &&
    otherPayload.error === 'IDEMPOTENCY_KEY_CONFLICT', 'cross scope conflict');
  // 数据侧同 opId 跨园也须拒绝
  const d1 = data.submitRecord(wr('P002'), 'pp_logs', { id: 'L1', parkId: 'P002', v: 1 }, 'DATA-SAME-OP', 'op-c-22');
  const d2 = data.submitRecord(wr('P003'), 'pp_logs', { id: 'L1', parkId: 'P003', v: 1 }, 'DATA-SAME-OP', 'op-c-23');
  assert(d1.ok && d2.error === 'IDEMPOTENCY_KEY_CONFLICT', 'data idempotency scope');
  assert(data.pull(rd('P003'), 'pp_logs', 'down', sync('ADM_P003', 'P003')).ops.length === 0, 'no P002 result leaked into P003');
  return { repeat: repeat.idempotent, crossPark: otherPark.error, crossAction: otherAction.error,
    crossPayload: otherPayload.error, dataCrossPark: d2.error, lease };
});

counterexample('N04', 'A 恢复健康但未显式回切：路由仍留在 B，不得隐式回 A', () => {
  const { ctx, auth, router, scheduler, op } = fixture();
  const qr = router.makeQrPayload('P002', 'UID-P002-0001');
  const pub = router.publishRouteTable({ version: 'RT-N04', epoch: 1, issuedAt: 1000, ttlSec: 600,
    primary: { site: 'A', endpoint: 'entry/a' }, standby: { site: 'B', endpoint: 'entry/b' } });
  ctx.sites.A.health = 'down';
  const f = scheduler.failover(cp('P002'), 'SERVICE_DOWN');
  ctx.sites.A.health = 'healthy'; // A 恢复，但未调用 failback
  const before = router.resolve(auth.authorize('ADM_P002', 'P002', 'park_read'), qr,
    { cache: pub.table, nowSec: 1010, intent: 'read' });
  assert(f.ok && f.epoch === 2 && ctx.activeSite === 'B', 'still on B');
  assert(before.ok && before.site === 'B' && before.reason === 'PRIMARY_RECOVERED_AWAIT_EXPLICIT_FAILBACK' &&
    before.epoch === 2, 'no implicit failback');
  const fb = scheduler.failback(cp('P002'), 'EXPLICIT_RECOVERY');
  const after = router.resolve(auth.authorize('ADM_P002', 'P002', 'park_read'), qr,
    { cache: pub.table, nowSec: 1010, intent: 'read' });
  assert(fb.ok && fb.epoch === 3 && after.ok && after.site === 'A' && after.epoch === 3, 'explicit failback only');
  return { beforeFailback: before.site + ':' + before.reason, afterFailback: after.site + '@' + after.epoch };
});

counterexample('N05', '恢复纪元、账号设备水位与服务端水位统一失效并需重同步', () => {
  const { ctx, data, imp, rd, bak, res } = fixture();
  data.importTransactional(imp('P002'), 'point_index', [pt('P002', '01'), pt('P002', '02')], 'op-c-24');
  const devOpt = sync('ADM_P002', 'P002');
  const pulled = data.pull(rd('P002'), 'point_index', 'down', devOpt);
  assert(pulled.ok && data.watermarkOf('P002', 'point_index', 'down', 'A1', 'D1') === 2, 'device wm advanced');
  const b = data.backupPark(bak('P002'), 'P002');
  ctx.coll('P002', 'point_index').length = 0;
  const r = data.restorePark(res('P002'), 'P002', b.bundle);
  assert(r.ok && r.check.deviceWatermarksCleared === true && r.check.resyncRequired === true, 'restore flags');
  assert((ctx.deviceWatermarks.P002 || {}).point_index === undefined ||
    Object.keys((ctx.deviceWatermarks.P002 || {}).point_index || {}).length === 0, 'device watermarks cleared');
  assert(data.watermarkOf('P002', 'point_index', 'down', 'A1', 'D1') === 0, 'old device watermark invalid');
  assert(ctx.watermarkEpoch.P002 === ctx.restoreEpoch.P002 && ctx.restoreEpoch.P002 === 1, 'epoch bound');
  const resync = data.pull(rd('P002'), 'point_index', 'down', sync('ADM_P002', 'P002', { restoreEpoch: 1 }));
  assert(resync.ok && resync.watermark === 2 && resync.ops.length === 2, 'resync from trusted snapshot');
  return { restoreEpoch: ctx.restoreEpoch.P002, watermarkEpoch: ctx.watermarkEpoch.P002,
    wmAfterRestore: 0, resyncWatermark: resync.watermark };
});

counterexample('N06', '旧主 A/epoch1 经直接业务数据写入口拒写，非仅 submitLeased 检验', () => {
  const { ctx, data, cards, scheduler, op, wr, bak, res, imp, rd } = fixture();
  data.importTransactional(imp('P002'), 'point_index', [pt('P002', '01')], 'op-c-25');
  data.submitRecord(wr('P002'), 'pp_hazards', { id: 'HZ-1', parkId: 'P002', status: 'open', by: 'OTHER' }, 'op-c-26');
  const conf = data.submitRecord(wr('P002'), 'pp_hazards',
    { id: 'HZ-1', parkId: 'P002', status: 'closed', by: 'OTHER' }, 'op-c-27');
  const b = data.backupPark(bak('P002'), 'P002');
  // 切换前签发的旧任期上下文（A/epoch1）
  const oldImp = imp('P002'), oldWr = wr('P002'), oldRes = res('P002');
  const oldArea = (() => {
    const fresh = createAuth(ctx);
    return fresh.authorize('AREA_P002', 'P002', 'adjudicate');
  })();
  ctx.sites.A.health = 'down';
  const f = scheduler.failover(cp('P002'), 'SERVICE_DOWN');
  const before = JSON.stringify({ data: ctx.data, confirmed: ctx.confirmed, conflicts: ctx.conflicts, seq: ctx.seq });
  const attempts = {
    importTransactional: data.importTransactional(oldImp, 'point_index', [pt('P002', '99')], 'op-c-28'),
    submitRecord: data.submitRecord(oldWr, 'pp_hazards', { id: 'HZ-2', parkId: 'P002', status: 'open' }, 'op-c-29'),
    adjudicate: data.adjudicate(oldArea, conf.conflictId, 'keep_original', { reason: '旧主裁定' }),
    push: data.push(oldWr, 'pp_logs', 'up', [{ opId: 'old-push', restoreEpoch: 0, doc: { id: 'OL', parkId: 'P002' }, localSeq: 1 }]),
    restorePark: data.restorePark(oldRes, 'P002', b.bundle),
    recordCheck: cards.recordCheck(oldWr, 'fire.402', '旧主检查'),
    parseV3: cards.parseV3(oldImp, '建筑,区域,检查类别,具体对象名称,点位编号\nB1,A区,消防器材,室外消火栓,01-A-402-09'),
    directGuard: createAuth(ctx).guard(oldWr, 'directWrite', 'park_write', pid => ({ ok: true, pid })),
  };
  Object.keys(attempts).forEach(k => assert(attempts[k].error === 'STALE_WRITE_LEASE', k + ' must deny stale lease'));
  assert(JSON.stringify({ data: ctx.data, confirmed: ctx.confirmed, conflicts: ctx.conflicts, seq: ctx.seq }) === before,
    'no stale write mutated state');
  // 新任期写入正常
  const fresh = data.submitRecord(wr('P002'), 'pp_hazards', { id: 'HZ-3', parkId: 'P002', status: 'open' }, 'op-c-30');
  assert(f.ok && f.epoch === 2 && fresh.ok, 'fresh lease can write');
  return { failoverEpoch: f.epoch, denied: Object.keys(attempts).map(k => k + ':' + attempts[k].error),
    noMutation: true, freshWrite: fresh.ok };
});

counterexample('N07', '空园区首批非法导入：全事务拒绝、不抛异常、无脏状态', () => {
  const { ctx, auth, data, rd } = fixture();
  auth.registerPark({ parkId: 'P099', layout: { buildings: [{ code: 'B1', name: '新库' }] } });
  auth.registerIdentity('ADM_P099', { role: ROLES.ADMIN, parkIds: ['P099'] });
  auth.registerDeviceBinding('ADM_P099', { accountId: 'A1', deviceIds: ['D1'] });
  const imp = auth.authorize('ADM_P099', 'P099', 'point_import');
  assert(!ctx.changelog.P099 && !ctx.seq.P099, 'empty park has no changelog/seq');
  const bad = [{ id: 'OK', parkId: 'P099', displayCode: '01-A-402-01' },
               { id: 'BAD', parkId: 'P002', displayCode: '01-A-402-02' }];
  const r = data.importTransactional(imp, 'point_index', bad, 'op-n07-bad');
  assert(r && r.ok === false && r.error === 'IMPORT_ROLLED_BACK', 'rolled back without exception');
  assert((ctx.data.P099 && ctx.data.P099.point_index ? ctx.data.P099.point_index.length : 0) === 0, 'no docs');
  assert(!ctx.seq.P099 && !ctx.changelog.P099 && !ctx.entitySeq.P099, 'no seq/changelog residue');
  const ok = data.importTransactional(imp, 'point_index', [pt('P099', '01')], 'op-c-31');
  const pull = data.pull(auth.authorize('ADM_P099', 'P099', 'park_read'), 'point_index', 'down', sync('ADM_P099', 'P099'));
  assert(ok.ok && pull.ok && pull.watermark === 1 && pull.ops[0].entitySeq === 1, 'clean first valid import');
  return { rejected: r.error, reason: r.reason, residue: false, firstValidEntitySeq: pull.ops[0].entitySeq };
});

counterexample('N08', 'API/定时任务/队列消费者三组件齐全同任期，缺任一拒绝', () => {
  const { ctx, scheduler, op } = fixture();
  ctx.sites.A.health = 'down';
  const f = scheduler.failover(cp('P002'), 'SERVICE_DOWN');
  const aligned = [
    { component: 'api', site: 'B', epoch: f.epoch },
    { component: 'timer', site: 'B', epoch: f.epoch },
    { component: 'consumer', site: 'B', epoch: f.epoch },
  ];
  const empty = scheduler.consistentSwitch(cp('P002'), []);
  const partial = scheduler.consistentSwitch(cp('P002'), aligned.slice(0, 2));
  const dup = scheduler.consistentSwitch(cp('P002'), [aligned[0], aligned[0], aligned[2]]);
  const stale = scheduler.consistentSwitch(cp('P002'), aligned.map((x, i) => i === 1 ? Object.assign({}, x, { epoch: 1 }) : x));
  const ok = scheduler.consistentSwitch(cp('P002'), aligned);
  assert(empty.error === 'COMPONENT_SET_INCOMPLETE' && partial.error === 'COMPONENT_SET_INCOMPLETE' &&
    dup.error === 'COMPONENT_SET_INCOMPLETE' && stale.error === 'LEASE_INCONSISTENT' && ok.ok,
    'three required components aligned');
  return { empty: empty.error, partial: partial.error, duplicate: dup.error,
    stale: stale.error, aligned: ok.components };
});

const pass = cases.filter(c => c.status === 'PASS').length;
const result = {
  summary: { total: cases.length, pass, fail: cases.length - pass,
    mode: 'LOCAL_OFFLINE_SYNTHETIC_NOT_CLOUD_TEST',
    baseline: { version: '0.4.7.55', commit: 'bb2deff', branch: 'feature/new-base-v1.5-20261230' },
    generatedAt: '2026-12-30' },
  cases,
};
fs.writeFileSync(path.join(__dirname, 'test-counterexamples-results.json'), JSON.stringify(result, null, 2), 'utf8');
console.log('=== DoT 8 项反证逐项复现与修复后断言（离线合成）===');
cases.forEach(c => console.log('[' + c.status + '] ' + c.id + ' ' + c.title + ' (' + c.ms + 'ms) → ' + JSON.stringify(c.evidence || c.error)));
console.log('SUMMARY: ' + pass + '/' + cases.length + ' PASS');
process.exit(pass === cases.length ? 0 : 1);
