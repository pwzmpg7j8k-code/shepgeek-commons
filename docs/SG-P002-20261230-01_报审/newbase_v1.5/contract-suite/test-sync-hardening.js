/**
 * 17:42 负责人复验裁定两项同步专项补强（N01 上推连续确认 / N05 恢复后纪元与日志隔离）
 * 运行：node newbase/test-sync-hardening.js → 结果写入 newbase/test-sync-hardening-results.json
 * 性质：纯离线内存合成，非云端实测；原 51 项与 8 项反证不删不改弱，本脚本独立追加。
 */
'use strict';
let __ctx, __auth;
const sync = (pid, extra) => Object.assign({ restoreEpoch: (__ctx.restoreEpoch[pid] || 0),
  accountId: pid === 'P003' ? 'A3' : 'A1', deviceId: pid === 'P003' ? 'D3' : 'D1' }, extra || {});
const fs = require('fs');
const path = require('path');
const { createContext, ROLES, assert, sha, clone } = require('../core.js');
const { createAuth } = require('../m1-auth.js');
const { createCards } = require('../m3-cards.js');
const { createData } = require('../m4-data.js');
const { createScheduler } = require('../m5-scheduler.js');

const cases = [];
function check(id, title, fn) {
  const t = process.hrtime.bigint();
  try {
    const evidence = fn();
    cases.push({ id, title, status: 'PASS', evidence, ms: Number((Number(process.hrtime.bigint() - t) / 1e6).toFixed(3)) });
  } catch (e) {
    cases.push({ id, title, status: 'FAIL', error: e.message, ms: Number((Number(process.hrtime.bigint() - t) / 1e6).toFixed(3)) });
  }
}

function fixture() {
  const ctx = createContext('sync-hardening-offline');
  const auth = createAuth(ctx);
  const cards = createCards(ctx, auth);
  const data = createData(ctx, auth);
  const scheduler = createScheduler(ctx, auth);
  __ctx = ctx; __auth = auth;
  ['P002', 'P003'].forEach(pid => auth.registerPark({ parkId: pid, group: 'G1',
    layout: { buildings: [{ code: 'B1', name: pid + '库', zones: [['A', 'A区']] }] } }));
  [
    ['ADM_P002', ROLES.ADMIN, ['P002']], ['ADM_P003', ROLES.ADMIN, ['P003']],
  ].forEach(([o, r, ps]) => {
    auth.registerIdentity(o, { role: r, parkIds: ps });
    auth.registerDeviceBinding(o, { accounts: [
      { accountId: 'A1', deviceIds: ['D1'] }, { accountId: 'A2', deviceIds: ['D2'] },
      { accountId: 'A3', deviceIds: ['D3'] },
    ] });
  });
  const pub = auth.authorize('ADM_P002', 'P002', 'card_publish');
  cards.publishCard(pub, 'fire.402', '1', [{ id: 'c1', lv: 'A', t: 'V1' }], true);
  cards.subscribe(auth.authorize('ADM_P002', 'P002', 'park_write'), 'fire.402', '1');
  cards.subscribe(auth.authorize('ADM_P003', 'P003', 'park_write'), 'fire.402', '1');
  return { ctx, auth, cards, data, scheduler,
    imp: pid => auth.authorize('ADM_' + pid, pid, 'point_import'),
    wr: pid => auth.authorize('ADM_' + pid, pid, 'park_write'),
    rd: pid => auth.authorize('ADM_' + pid, pid, 'park_read'),
    bak: pid => auth.authorize('ADM_' + pid, pid, 'park_backup'),
    res: pid => auth.authorize('ADM_' + pid, pid, 'park_restore'),
  };
}
const pt = (pid, n) => ({ id: 'PT-' + pid + '-' + n, parkId: pid, displayCode: '01-A-402-' + n, qrToken: 'QR-' + pid + '-' + n });
const opOf = (n, seq, extra) => Object.assign({ opId: 'up-' + n, restoreEpoch: 0, doc: { id: 'R' + n, parkId: 'P002', v: n }, localSeq: seq }, extra || {});

check('S01', 'N01 补强上推：空水位直接 localSeq=5 被拒，仅连续且持久确认才推进，不跳号', () => {
  const { ctx, data, wr } = fixture();
  const w = wr('P002');
  const jump = data.push(w, 'pp_logs', 'up', [opOf(5, 5)], sync('P002'));
  assert(jump.ok === false && jump.error === 'UPLOAD_WATERMARK_GAP' && jump.expected === 1
    && jump.watermark === 0 && jump.confirmed === 0, 'gap from empty watermark rejected');
  assert(ctx.coll('P002', 'pp_logs').length === 0 && data.watermarkOf('P002', 'pp_logs', 'up') === 0, 'no doc, no watermark advance');

  const ordered = data.push(w, 'pp_logs', 'up', [opOf(1, 1), opOf(3, 3)], sync('P002'));
  assert(ordered.ok === false && ordered.error === 'UPLOAD_WATERMARK_GAP' && ordered.expected === 2
    && ordered.got === 3 && ordered.confirmed === 1 && ordered.watermark === 1, 'mid-sequence gap stops');
  assert(ctx.coll('P002', 'pp_logs').map(d => d.id).join(',') === 'R1', 'only contiguous doc persisted');

  const replay = data.push(w, 'pp_logs', 'up', [opOf(99, 1)], sync('P002'));
  assert(replay.ok === false && replay.error === 'UPLOAD_WATERMARK_OUT_OF_ORDER'
    && replay.watermark === 1 && replay.confirmed === 0, 'stale seq rejected');
  assert(ctx.coll('P002', 'pp_logs').length === 1, 'no duplicate on replay');

  const resumed = data.push(w, 'pp_logs', 'up', [opOf(2, 2), opOf(3, 3)], sync('P002'));
  assert(resumed.ok && resumed.confirmed === 2 && resumed.watermark === 3, 'resume from breakpoint');
  assert(ctx.coll('P002', 'pp_logs').map(d => d.id).join(',') === 'R1,R2,R3', 'no loss no dup');
  return { jump: jump.error + '@expected' + jump.expected, midGap: ordered.error + '@' + ordered.expected,
    replay: replay.error, resumedWatermark: resumed.watermark, docs: ctx.coll('P002', 'pp_logs').map(d => d.id) };
});

check('S02', 'N01 补强上推：按账号/设备/园区/实体/方向隔离水位，错误后重试无丢失', () => {
  const { ctx, data, wr } = fixture();
  const w = wr('P002');
  const devA = sync('P002');
  const devB = sync('P002', { accountId: 'A2', deviceId: 'D2' });
  const r1 = data.push(w, 'pp_logs', 'up', [opOf(1, 1)], devA);
  const bad = data.push(w, 'pp_logs', 'up', [opOf(2, 2), { opId: 'up-bad', restoreEpoch: 0, doc: { id: 'X', parkId: 'P003' }, localSeq: 3 }], devA);
  assert(r1.ok && r1.watermark === 1 && bad.ok === false && bad.error === 'PUSH_STOPPED'
    && bad.watermark === 2 && bad.confirmed === 1, 'stop without skipping');
  assert(data.watermarkOf('P002', 'pp_logs', 'up', 'A1', 'D1') === 2
    && data.watermarkOf('P002', 'pp_logs', 'up', 'A2', 'D2') === 0
    && data.watermarkOf('P002', 'pp_logs', 'down') === 0
    && data.watermarkOf('P003', 'pp_logs', 'up') === 0, 'scoped watermark keys');
  const retry = data.push(w, 'pp_logs', 'up', [opOf(3, 3)], devA);
  const otherDev = data.push(w, 'pp_logs', 'up', [opOf(4, 1)], devB);
  assert(retry.ok && retry.watermark === 3 && otherDev.ok && otherDev.watermark === 1, 'retry no loss, other device independent');
  assert(ctx.coll('P002', 'pp_logs').map(d => d.id).join(',') === 'R1,R2,R3,R4', 'all four persisted once');
  assert(data.watermarkKey('P002', 'pp_logs', 'up', 'A1', 'D1') !== data.watermarkKey('P002', 'pp_logs', 'up', 'A2', 'D2'),
    'distinct keys per device');
  return { keys: [data.watermarkKey('P002', 'pp_logs', 'up', 'A1', 'D1'),
    data.watermarkKey('P002', 'pp_logs', 'up', 'A2', 'D2')], retryWatermark: retry.watermark,
    otherDeviceWatermark: otherDev.watermark, docs: ctx.coll('P002', 'pp_logs').map(d => d.id) };
});

check('S03', 'N05 补强恢复：before→备份→新增after→恢复，旧纪元日志仅留审计不重新下发', () => {
  const { ctx, data, imp, wr, rd, bak, res } = fixture();
  data.importTransactional(imp('P002'), 'point_index', [pt('P002', '01')], 'op-before-1');
  data.submitRecord(wr('P002'), 'pp_hazards', { id: 'HZ-BEFORE', parkId: 'P002', status: 'open' }, 'op-before-hz');
  data.importTransactional(imp('P003'), 'point_index', [pt('P003', '01')], 'op-p3-1');
  const p3Before = ctx.parkHash('P003');
  const b = data.backupPark(bak('P002'), 'P002');
  assert(b.ok && b.bundle.changelog.length === 2 && Object.keys(b.bundle.ops).length > 0, 'trusted snapshot has changelog & ops');
  // 备份后新增 after（旧纪元 0 的新日志）
  data.importTransactional(imp('P002'), 'point_index', [pt('P002', '02')], 'op-after-1');
  data.submitRecord(wr('P002'), 'pp_hazards', { id: 'HZ-AFTER', parkId: 'P002', status: 'open' }, 'op-after-hz');
  assert(ctx.coll('P002', 'point_index').length === 2 && ctx.changelog.P002.length === 4, 'after exists before restore');

  const r = data.restorePark(res('P002'), 'P002', b.bundle);
  assert(r.ok && ctx.restoreEpoch.P002 === 1 && ctx.watermarkEpoch.P002 === 1, 'epoch advanced & bound');
  assert(ctx.coll('P002', 'point_index').map(d => d.id).join(',') === 'PT-P002-01', 'actual state only before');
  assert(ctx.coll('P002', 'pp_hazards').map(d => d.id).join(',') === 'HZ-BEFORE', 'confirmed docs only before');
  assert(Object.keys(ctx.confirmed).filter(k => k.indexOf('P002|') === 0).join(',') === 'P002|pp_hazards|HZ-BEFORE',
    'confirmed ledger only before');
  assert(ctx.changelog.P002.length === 2 && ctx.changelog.P002.every(e => e.restoreEpoch === 1)
    && ctx.changelog.P002.map(e => e.id).sort().join(',') === 'HZ-BEFORE,PT-P002-01', 'sync changelog only trusted snapshot');
  assert(ctx.auditChangelog.P002.length === 4 && ctx.auditChangelog.P002.some(e => e.id === 'PT-P002-02')
    && ctx.auditChangelog.P002.some(e => e.id === 'HZ-AFTER'), 'old epoch logs archived for audit only');
  assert(r.check.oldChangelogArchivedForAuditOnly === 4 && r.check.syncChangelogFromTrustedSnapshot === 2
    && r.check.staleEpochOpsPurged > 0, 'restore evidence');

  const pull1 = data.pull(rd('P002'), 'point_index', 'down', sync('P002'));
  const pull2 = data.pull(rd('P002'), 'point_index', 'down', sync('P002'));
  assert(pull1.ok && pull1.ops.length === 1 && pull1.ops[0].id === 'PT-P002-01'
    && pull1.ops[0].restoreEpoch === 1 && pull1.watermark === 1, 'resync only valid data');
  assert(pull2.ok && pull2.ops.length === 0 && pull2.watermark === 1, 'retry no duplicate delivery');
  assert(ctx.parkHash('P003') === p3Before, 'other park unchanged');
  return { restoreEpoch: ctx.restoreEpoch.P002, actualDocs: ctx.coll('P002', 'point_index').map(d => d.id),
    confirmedLedger: Object.keys(ctx.confirmed).filter(k => k.indexOf('P002|') === 0),
    syncChangelog: ctx.changelog.P002.map(e => e.id), auditOnly: ctx.auditChangelog.P002.map(e => e.id),
    pulledIds: pull1.ops.map(e => e.id), retryOps: pull2.ops.length, p3Unchanged: ctx.parkHash('P003') === p3Before };
});

check('S04', 'N05 补强恢复：水位/账本与可信快照一致，拒绝旧纪元上传，重启重试不污染', () => {
  const { ctx, data, imp, wr, rd, bak, res } = fixture();
  data.importTransactional(imp('P002'), 'point_index', [pt('P002', '01')], 'op-before-1');
  const devOpt = sync('P002');
  assert(data.pull(rd('P002'), 'point_index', 'down', devOpt).watermark === 1, 'pre-restore device watermark');
  assert(data.push(wr('P002'), 'pp_logs', 'up', [opOf(1, 1)], devOpt).ok,
    'pre-restore push accepted');
  const b = data.backupPark(bak('P002'), 'P002');
  data.importTransactional(imp('P002'), 'point_index', [pt('P002', '02')], 'op-after-1');
  data.push(wr('P002'), 'pp_logs', 'up', [opOf(2, 2)], devOpt);
  const p3Before = ctx.parkHash('P003');
  const r = data.restorePark(res('P002'), 'P002', b.bundle);
  assert(r.ok && Object.keys(ctx.watermarks.P002 || {}).length === 0
    && Object.keys(ctx.deviceWatermarks.P002 || {}).length === 0, 'all watermarks cleared and bound to new epoch');
  assert(!!ctx.ops[Object.keys(b.bundle.ops)[0]], 'snapshot ledger restored');
  assert(!Object.keys(ctx.ops).some(k => k.indexOf('op-after-1') >= 0), 'stale epoch ledger purged');

  const snap = JSON.stringify({ data: ctx.data, changelog: ctx.changelog, confirmed: ctx.confirmed, ops: ctx.ops, seq: ctx.seq });
  const stalePull = data.pull(rd('P002'), 'point_index', 'down', sync('P002', { restoreEpoch: 0 }));
  const stalePush = data.push(wr('P002'), 'pp_logs', 'up', [opOf(9, 1, { restoreEpoch: 0 })], sync('P002'));
  const stalePushOpt = data.push(wr('P002'), 'pp_logs', 'up', [opOf(9, 1)], sync('P002', { restoreEpoch: 0 }));
  assert(stalePull.error === 'STALE_RESTORE_EPOCH' && stalePush.error === 'STALE_RESTORE_EPOCH'
    && stalePushOpt.error === 'STALE_RESTORE_EPOCH', 'stale epoch rejected on pull & push');
  assert(JSON.stringify({ data: ctx.data, changelog: ctx.changelog, confirmed: ctx.confirmed, ops: ctx.ops, seq: ctx.seq }) === snap,
    'rejected stale requests leave zero mutation');

  // 模拟服务重启后按同一持久上下文重建实例，并重试同步
  const auth2 = createAuth(ctx);
  const data2 = createData(ctx, auth2);
  const reread = data2.pull(auth2.authorize('ADM_P002', 'P002', 'park_read'), 'point_index', 'down', sync('P002', { restoreEpoch: 1 }));
  const freshPush = data2.push(auth2.authorize('ADM_P002', 'P002', 'park_write'), 'pp_logs', 'up',
    [opOf(1, 1, { restoreEpoch: 1 })], sync('P002', { restoreEpoch: 1 }));
  assert(reread.ok && reread.ops.length === 1 && reread.ops[0].id === 'PT-P002-01', 'restart resync valid only');
  assert(freshPush.ok && freshPush.watermark === 1 && ctx.changelog.P002.every(e => e.restoreEpoch === 1),
    'new epoch writes tagged with current epoch');
  assert(ctx.parkHash('P003') === p3Before, 'other park still unchanged');
  return { restoreEpoch: ctx.restoreEpoch.P002, stalePull: stalePull.error, stalePush: stalePush.error,
    stalePushOpt: stalePushOpt.error, restartPullIds: reread.ops.map(e => e.id), freshPushWatermark: freshPush.watermark,
    changelogEpochs: [...new Set(ctx.changelog.P002.map(e => e.restoreEpoch))], p3Unchanged: ctx.parkHash('P003') === p3Before };
});

const pass = cases.filter(c => c.status === 'PASS').length;
const result = {
  summary: { total: cases.length, pass, fail: cases.length - pass,
    mode: 'LOCAL_OFFLINE_SYNTHETIC_NOT_CLOUD_TEST',
    baseline: { version: '0.4.7.55', commit: 'd986750', branch: 'feature/new-base-v1.5-20261230' },
    generatedAt: '2026-12-30' },
  cases,
};
fs.writeFileSync(path.join(__dirname, 'test-sync-hardening-results.json'), JSON.stringify(result, null, 2), 'utf8');
console.log('=== 17:42 两项同步专项补强独立复现（离线合成）===');
cases.forEach(c => console.log('[' + c.status + '] ' + c.id + ' ' + c.title + ' (' + c.ms + 'ms) → ' + JSON.stringify(c.evidence || c.error)));
console.log('SUMMARY: ' + pass + '/' + cases.length + ' PASS');
process.exit(pass === cases.length ? 0 : 1);
