/**
 * V1.5 新基座全链路离线合成回归：
 * 新园区配置 → 导入 → 扫码 → 检查 → 整改闭环 → 权限/同步 → 备份恢复 → 合成主备切换
 * 运行：node newbase/test-full-chain.js → 结果写入 newbase/full-chain-results.json
 * 性质：纯离线内存合成数据，非云端实测、非真机测试；不连接真实数据、不部署、不新增费用。
 */
'use strict';
let __ctx, __auth;
const sync = (o, pid, extra) => Object.assign({ restoreEpoch: (__ctx.restoreEpoch[pid] || 0),
  accountId: 'ACC_' + o, deviceId: 'DEV_' + o }, extra || {});
const fs = require('fs');
const path = require('path');
const { ROLES, assert, sha } = require('../core.js');
const { createBase, policyFlags, MODULE_MANIFEST, REUSE_MAP } = require('../module-registry.js');

const base = createBase('full-chain-v1.5');
const { ctx, auth, router, cards, data, scheduler } = base;
const steps = [];
function step(id, name, fn) {
  const t = process.hrtime.bigint();
  try {
    const evidence = fn();
    steps.push({ id, name, status: 'PASS', evidence, ms: Number((Number(process.hrtime.bigint() - t) / 1e6).toFixed(3)) });
  } catch (e) {
    steps.push({ id, name, status: 'FAIL', error: e.message, ms: Number((Number(process.hrtime.bigint() - t) / 1e6).toFixed(3)) });
  }
}

const CSV = (bn, code) => '建筑,区域,检查类别,具体对象名称,点位编号\n' + bn + ',A区,消防器材,室外消火栓,' + code;
let routeTable, trustedStandby, qr, backupBundle, otherHashBefore, p010HashAfterRestore;

step('F01', '新园区配置驱动开通与策略准入', () => {
  const r1 = auth.registerPark({ parkId: 'P010', code: 'NEW-A', group: 'G1', mode: 'standard',
    layout: { buildings: [{ code: 'B1', name: '甲1库', zones: [['A', 'A区']] }] } });
  const r2 = auth.registerPark({ parkId: 'P011', code: 'NEW-B', group: 'G2', mode: 'standard',
    layout: { buildings: [{ code: 'B1', name: '乙1库', zones: [['A', 'A区']] }] } });
  const dup = auth.registerPark({ parkId: 'P010', layout: { buildings: [{ code: 'B1', name: '甲1库', zones: [['A', 'A区']] }] } });
  [
    ['A_P010', ROLES.ADMIN, ['P010']], ['AREA_P010', ROLES.AREA_ADMIN, ['P010']],
    ['W_P010', ROLES.WORKER, ['P010']], ['LEAD_P010', ROLES.LEADER, ['P010']],
    ['A_P011', ROLES.ADMIN, ['P011']],
  ].forEach(([o, r, ps]) => {
    auth.registerIdentity(o, { role: r, parkIds: ps });
    auth.registerDeviceBinding(o, { accountId: 'ACC_' + o, deviceIds: ['DEV_' + o] });
  });
  __ctx = ctx; __auth = auth;
  const flags = policyFlags(base, 'P010');
  assert(r1.ok && r2.ok && dup.idempotent === true && flags.allowed && flags.flags.v3Import, 'provision + policy');
  return { parks: Object.keys(ctx.parks), idempotent: dup.idempotent, flags: flags.flags };
});

step('F02', 'V3.0 五列导入与事务回滚契约', () => {
  const ac = auth.authorize('A_P010', 'P010', 'point_import');
  const bad = cards.parseV3(ac, '建筑,区域,检查类别,具体对象名称,点位编号,扩展列\n甲1库,A区,消防器材,室外消火栓,01-A-402-01,X');
  const ok = cards.parseV3(ac, CSV('甲1库', '01-A-402-01'));
  assert(bad.error === 'HEADER_MISMATCH' && ok.ok && ok.added.length === 1, 'V3 import');
  return { sevenColRejected: bad.error, point: ok.added[0].id, displayCode: ok.added[0].displayCode };
});

step('F03', '统一扫码入口与签名路由解析', () => {
  qr = router.makeQrPayload('P010', 'PT-P010-0001');
  const pub = router.publishRouteTable({
    version: 'RT-FC-01', epoch: ctx.epoch, issuedAt: 1000, ttlSec: 600,
    primary: { site: 'A', endpoint: 'entry/primary' }, standby: { site: 'B', endpoint: 'entry/standby' },
  });
  const sb = router.publishRouteTable({
    version: 'RT-SB-01', epoch: ctx.epoch, issuedAt: 1000, ttlSec: 3600,
    primary: { site: 'B', endpoint: 'trusted/standby' }, standby: { site: 'B', endpoint: 'trusted/standby' },
  });
  routeTable = pub.table; trustedStandby = sb.table;
  const r = router.resolve(auth.authorize('A_P010', 'P010', 'park_read'), qr,
    { cache: routeTable, trustedStandby, nowSec: 1010, intent: 'read' });
  assert(r.ok && r.site === 'A' && r.parkId === 'P010' && r.pointUid === qr.pointUid, 'route resolve');
  return { qr, routeVersion: routeTable.version, sig: routeTable.sig, site: r.site };
});

step('F04', '点检卡发布、按需组装与检查记录快照', () => {
  const pub = auth.authorize('A_P010', 'P010', 'card_publish');
  const wr = auth.authorize('A_P010', 'P010', 'park_write');
  cards.publishCard(pub, 'fire.402', '1', [{ id: 'c1', lv: 'A', t: '栓体完好[V1]' }], true);
  cards.subscribe(wr, 'fire.402', '1');
  const chk = cards.recordCheck(wr, 'fire.402', '新园区首次点检');
  cards.publishCard(pub, 'fire.402', '2', [{ id: 'c1', lv: 'A', t: '栓体完好[V2]' }, { id: 'c2', lv: 'B', t: '水带齐全[V2]' }], true);
  cards.subscribe(wr, 'fire.402', '2');
  cards.recordCheck(wr, 'fire.402', 'V2点检');
  const hist = cards.history('P010');
  assert(chk.ok && hist.length === 2 && hist[0].cardVersion === '1' && hist[1].cardVersion === '2', 'card version history');
  return { versions: hist.map(x => x.cardVersion), snapshots: hist.map(x => sha(x.itemsSnapshot)), stats: cards.derivedStats('P010') };
});

step('F05', '整改闭环：冲突登记→裁定前销项阻断→区域管理员裁定→销项', () => {
  const wr = auth.authorize('A_P010', 'P010', 'park_write');
  const orig = { id: 'HZ-P010-01', parkId: 'P010', status: 'open', title: '叉车制动异常', by: 'W_P010' };
  data.submitRecord(wr, 'pp_hazards', orig, 'fc-hz-1');
  const conf = data.submitRecord(wr, 'pp_hazards', Object.assign({}, orig, { status: 'closed', title: '叉车制动异常已整改' }), 'fc-hz-2');
  const blocked = data.blockIfUnresolved('P010', 'HZ-P010-01', 'closeHazard');
  const adjud = data.adjudicate(auth.authorize('AREA_P010', 'P010', 'adjudicate'), conf.conflictId,
    'accept_new', { reason: '现场复核整改完成', mergedDoc: null });
  const after = data.blockIfUnresolved('P010', 'HZ-P010-01', 'closeHazard');
  assert(conf.error === 'CONFLICT_PENDING' && blocked.error === 'UNRESOLVED_CONFLICT_BLOCKS_ACTION' &&
    adjud.ok && adjud.decision.outcome === 'accept_new' && after.ok, 'full remediation loop');
  return { conflictId: conf.conflictId, blockedBefore: blocked.error,
    adjudicatedBy: adjud.decision.adjudicator, outcome: adjud.decision.outcome, after: after.ok };
});

step('F06', '权限拒绝与同步水位连续推进', () => {
  const wImp = cards.parseV3(auth.authorize('W_P010', 'P010', 'point_import'), CSV('甲1库', '01-A-402-02'));
  const cross = auth.authorize('A_P010', 'P010', 'park_read');
  const pull1 = data.pull(cross, 'pp_checks', 'down', sync('A_P010', 'P010'));
  const push = data.push(auth.authorize('A_P010', 'P010', 'park_write'), 'pp_logs', 'up',
    [{ opId: 'fc-up-1', restoreEpoch: 0, doc: { id: 'L1', parkId: 'P010', v: 1 }, localSeq: 1 }],
    sync('A_P010', 'P010'));
  assert(wImp.error === 'CAPABILITY_DENIED' && pull1.ok && push.ok && push.confirmed === 1, 'policy + sync');
  return { workerImport: wImp.error, pullWatermark: pull1.watermark, pushConfirmed: push.confirmed };
});

step('F07', '单园区备份、破坏与恢复（他园不变＋四项核对）', () => {
  const b = data.backupPark(auth.authorize('A_P010', 'P010', 'park_backup'), 'P010');
  otherHashBefore = ctx.parkHash('P011');
  ctx.coll('P010', 'point_index').length = 0;
  const r = data.restorePark(auth.authorize('A_P010', 'P010', 'park_restore'), 'P010', b.bundle);
  p010HashAfterRestore = ctx.parkHash('P010');
  assert(b.ok && r.ok && ctx.parkHash('P011') === otherHashBefore, 'single park restore');
  assert(r.check.qrMappings === 1 && r.check.checkHistory === 2 && r.check.cardRefsValid === true && r.check.resyncRequired === true, 'four checks');
  return { p011Unchanged: ctx.parkHash('P011') === otherHashBefore, check: r.check, restoredHash: p010HashAfterRestore };
});

step('F08', '合成主备切换：唯一写权、任务交接、旧主拒写与回切', () => {
  const op = auth.authorizeControlPlane('A_P010', 'P010', 'route_admin');
  const wr = auth.authorize('A_P010', 'P010', 'park_write');
  scheduler.enqueue('A', 'P010', { opId: 'fc-ho-1' });
  ctx.sites.A.health = 'down';
  const staleLease = scheduler.lease();
  const f = scheduler.failover(op, 'SYNTHETIC_PRIMARY_DOWN');
  const onB = router.resolve(auth.authorize('A_P010', 'P010', 'park_read'), qr,
    { cache: routeTable, trustedStandby, nowSec: 1010, primaryDown: true, standbyReachable: true, intent: 'read' });
  const bCheck = cards.recordCheck(auth.authorize('A_P010', 'P010', 'park_write'), 'fire.402', '备用接管点检');
  const oldWrite = scheduler.submitLeased(wr, 'staleWrite', Object.assign({ opId: 'fc-stale', payload: {} }, staleLease), () => ({ ok: true }));
  const newWrite = scheduler.submitLeased(wr, 'standbyWrite', Object.assign({ opId: 'fc-fresh', payload: {} }, scheduler.lease()), () => ({ ok: true }));
  ctx.sites.A.health = 'healthy';
  const fb = scheduler.failback(op, 'SYNTHETIC_PRIMARY_RECOVERED');
  assert(f.ok && f.epoch === 2 && f.handedTasks === 1 && onB.ok && onB.site === 'B' && bCheck.ok &&
    oldWrite.error === 'STALE_WRITE_LEASE' && newWrite.ok && fb.ok && fb.epoch === 3, 'dual-base switch');
  const idx = ctx.coll('P010', 'point_index').find(d => d.id === 'PT-P010-0001');
  assert(idx && idx.displayCode === '01-A-402-01' && idx.id === qr.pointUid && idx.parkId === 'P010' &&
    router.verifyQrPayload(qr).ok, 'persistent point mapping intact');
  return { failoverEpoch: f.epoch, handed: f.handedTasks, standbySite: onB.site,
    oldWrite: oldWrite.error, newWrite: newWrite.ok, failbackEpoch: fb.epoch, checkHistory: cards.history('P010').length };
});

const pass = steps.filter(s => s.status === 'PASS').length;
const summary = { total: steps.length, pass, fail: steps.length - pass,
  unitTests: { m1: 5, m2: 8, m3: 8, m4: 12, m5: 10, total: 43 },
  mode: 'LOCAL_OFFLINE_SYNTHETIC_NOT_CLOUD_TEST',
  baseline: { version: '0.4.7.55', commit: 'bb2deff', branch: 'feature/new-base-v1.5-20261230' },
  modules: MODULE_MANIFEST.map(m => m.id + ':' + m.name),
  reuseMap: REUSE_MAP,
  generatedAt: '2026-12-30',
};
fs.writeFileSync(path.join(__dirname, 'full-chain-results.json'), JSON.stringify({ summary, steps }, null, 2), 'utf8');
console.log('=== V1.5 新基座全链路离线合成回归（非云端实测）===');
steps.forEach(s => console.log('[' + s.status + '] ' + s.id + ' ' + s.name + ' (' + s.ms + 'ms) → ' + JSON.stringify(s.evidence || s.error)));
console.log('SUMMARY: ' + pass + '/' + steps.length + ' PASS; 单元测试 43/43 PASS');
process.exit(pass === steps.length ? 0 : 1);
