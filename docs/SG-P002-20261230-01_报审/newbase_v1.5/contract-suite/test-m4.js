/** 模块4 最小可执行离线测试：node newbase/test-m4.js */
'use strict';
let __ctx, __auth;
const sync = (o, pid, extra) => Object.assign({ restoreEpoch: (__ctx.restoreEpoch[pid] || 0),
  accountId: o === 'ADM_P002_A2' ? 'A2' : o === 'ADM_P003' ? 'A3' : 'A1',
  deviceId: o === 'ADM_P002_A2' ? 'D2' : o === 'ADM_P003' ? 'D3' : 'D1' }, extra || {});
const { createContext, assert, ROLES, sha } = require('../core.js');
const { createAuth } = require('../m1-auth.js');
const { createCards } = require('../m3-cards.js');
const { createData } = require('../m4-data.js');

const cases = [];
function test(id, name, fn) {
  const t = Date.now();
  try { cases.push({ id, name, status: 'PASS', evidence: fn(), ms: Date.now() - t }); }
  catch (e) { cases.push({ id, name, status: 'FAIL', error: e.message, ms: Date.now() - t }); }
}

function fixture() {
  const ctx = createContext('m4-test');
  const auth = createAuth(ctx);
  const cards = createCards(ctx, auth);
  const data = createData(ctx, auth);
  __ctx = ctx; __auth = auth;
  ['P002', 'P003'].forEach(pid => auth.registerPark({ parkId: pid, group: 'G1',
    layout: { buildings: [{ code: 'B1', name: pid + '库', zones: [['A', 'A区']] }] } }));
  auth.registerIdentity('ADM_P002', { role: ROLES.ADMIN, parkIds: ['P002'] });
  auth.registerIdentity('ADM_P003', { role: ROLES.ADMIN, parkIds: ['P003'] });
  auth.registerIdentity('AREA_P002', { role: ROLES.AREA_ADMIN, parkIds: ['P002'] });
  auth.registerIdentity('LEAD_P002', { role: ROLES.LEADER, parkIds: ['P002'] });
  auth.registerIdentity('SAFE_P002', { role: ROLES.SAFETY_OFFICER, parkIds: ['P002'] });
  auth.registerIdentity('WORK_P002', { role: ROLES.WORKER, parkIds: ['P002'] });
  auth.registerIdentity('ADM_P002_A2', { role: ROLES.ADMIN, parkIds: ['P002'] });
  auth.registerDeviceBinding('ADM_P002', { accounts: [{ accountId: 'A1', deviceIds: ['D1'] }, { accountId: 'A2', deviceIds: ['D2'] }] });
  auth.registerDeviceBinding('ADM_P002_A2', { accountId: 'A2', deviceIds: ['D2'] });
  auth.registerDeviceBinding('ADM_P003', { accountId: 'A3', deviceIds: ['D3'] });
  const pub = auth.authorize('ADM_P002', 'P002', 'card_publish');
  cards.publishCard(pub, 'fire.402', '1', [{ id: 'c1', lv: 'A', t: '栓体完好[V1]' }], true);
  cards.subscribe(auth.authorize('ADM_P002', 'P002', 'park_write'), 'fire.402', '1');
  cards.subscribe(auth.authorize('ADM_P003', 'P003', 'park_write'), 'fire.402', '1');
  return { ctx, auth, cards, data,
    imp: pid => auth.authorize('ADM_' + pid, pid, 'point_import'),
    wr: pid => auth.authorize('ADM_' + pid, pid, 'park_write'),
    rd: pid => auth.authorize('ADM_' + pid, pid, 'park_read'),
    bak: pid => auth.authorize('ADM_' + pid, pid, 'park_backup'),
    res: pid => auth.authorize('ADM_' + pid, pid, 'park_restore'),
  };
}
const pt = (pid, n) => ({ id: 'PT-' + pid + '-' + n, parkId: pid, displayCode: '01-A-402-' + n, qrToken: 'QR-' + pid + '-' + n });

test('M4-01', '事务式导入：任一行非法则整批回滚文档、序号与变更日志', () => {
  const { ctx, data, imp } = fixture();
  const good = [pt('P002', '01'), pt('P002', '02')];
  const bad = [pt('P002', '03'), { id: 'BAD', parkId: 'P003' }, pt('P002', '04')];
  const r1 = data.importTransactional(imp('P002'), 'point_index', good, 'op-m4-01-ok');
  const seqBefore = ctx.seq.P002, logBefore = ctx.changelog.P002.length;
  const r2 = data.importTransactional(imp('P002'), 'point_index', bad, 'op-m4-01-bad');
  assert(r1.ok && r1.inserted === 2 && r2.error === 'IMPORT_ROLLED_BACK', 'transaction rollback');
  assert(ctx.coll('P002', 'point_index').length === 2 && ctx.seq.P002 === seqBefore && ctx.changelog.P002.length === logBefore, 'no residue');
  const again = data.importTransactional(imp('P002'), 'point_index', good, 'op-m4-01-ok');
  assert(again.ok && again.idempotent === true, 'import idempotent');
  return { first: r1.inserted, rollback: r2.error + '@line' + r2.line, afterCount: ctx.coll('P002', 'point_index').length, repeat: again.idempotent };
});

test('M4-02', '双园区同序号无串线：各自变更序号与下拉隔离', () => {
  const { data, imp, rd } = fixture();
  data.importTransactional(imp('P002'), 'point_index', [pt('P002', '01'), pt('P002', '02')], 'op-c-1');
  data.importTransactional(imp('P003'), 'point_index', [pt('P003', '01')], 'op-c-2');
  const p2 = data.pull(rd('P002'), 'point_index', 'down', sync('ADM_P002', 'P002'));
  const p3 = data.pull(rd('P003'), 'point_index', 'down', sync('ADM_P003', 'P003'));
  assert(p2.ok && p3.ok && p2.watermark === 2 && p3.watermark === 1, 'independent seq');
  assert(p2.ops.every(e => e.parkId === 'P002') && p3.ops.every(e => e.parkId === 'P003'), 'no crossing');
  return { p2Watermark: p2.watermark, p3Watermark: p3.watermark, p2Parks: [...new Set(p2.ops.map(e => e.parkId))], p3Parks: [...new Set(p3.ops.map(e => e.parkId))] };
});

test('M4-03', '同ID同内容幂等确认（含离线唯一记录ID重试）', () => {
  const { data, wr } = fixture();
  const doc = { id: 'HZ-001', parkId: 'P002', status: 'open', title: '灭火器压力不足' };
  const r1 = data.submitRecord(wr('P002'), 'pp_hazards', doc, 'op-hz-001');
  const r2 = data.submitRecord(wr('P002'), 'pp_hazards', doc, 'op-hz-001');
  assert(r1.ok && r1.status === 'confirmed' && r2.ok && r2.idempotent === true, 'same id same hash idempotent');
  return { first: r1.status, retry: r2.idempotent, count: data.pendingConflicts('P002').length };
});

test('M4-04', '同ID异内容保留双方版本、关联原记录并进入待裁定，不覆盖已确认记录', () => {
  const { ctx, data, wr } = fixture();
  const orig = { id: 'HZ-002', parkId: 'P002', status: 'open', title: '叉车制动异常', by: 'WORK_P002' };
  const incoming = { id: 'HZ-002', parkId: 'P002', status: 'rectified', title: '叉车制动异常已整改', by: 'WORK_P002' };
  const r1 = data.submitRecord(wr('P002'), 'pp_hazards', orig, 'op-hz-002');
  const r2 = data.submitRecord(wr('P002'), 'pp_hazards', incoming, 'op-hz-003');
  const cf = data.pendingConflicts('P002', 'HZ-002')[0];
  assert(r1.ok && r2.error === 'CONFLICT_PENDING' && cf && cf.status === 'pending', 'conflict registered');
  assert(cf.originalHash === sha(orig) && cf.incomingHash === sha(incoming) && ctx.confirmed['P002|pp_hazards|HZ-002'].status === 'open', 'original preserved');
  return { conflictId: cf.id, originalHash: cf.originalHash, incomingHash: cf.incomingHash, confirmedStatus: ctx.confirmed['P002|pp_hazards|HZ-002'].status };
});

test('M4-05', '裁定前销项/关闭隐患/复检通过阻断，并显著提示风险', () => {
  const { data, wr } = fixture();
  data.submitRecord(wr('P002'), 'pp_hazards', { id: 'HZ-003', parkId: 'P002', status: 'open', title: '配电柜门损坏' }, 'op-c-3');
  data.submitRecord(wr('P002'), 'pp_hazards', { id: 'HZ-003', parkId: 'P002', status: 'closed', title: '配电柜门损坏已销项' }, 'op-c-4');
  const b1 = data.blockIfUnresolved('P002', 'HZ-003', 'closeHazard');
  const b2 = data.blockIfUnresolved('P002', 'HZ-003', 'rectificationDone');
  assert(b1.error === 'UNRESOLVED_CONFLICT_BLOCKS_ACTION' && b2.error === 'UNRESOLVED_CONFLICT_BLOCKS_ACTION' && !!b1.riskNotice, 'unresolved blocks');
  return { close: b1.error, rectify: b2.error, riskNotice: b1.riskNotice };
});

test('M4-06', '越权裁定拒绝：worker 与普通域管理员不可默认裁定', () => {
  const { ctx, auth, data, wr } = fixture();
  data.submitRecord(wr('P002'), 'pp_hazards', { id: 'HZ-004', parkId: 'P002', status: 'open', by: 'OTHER' }, 'op-c-5');
  const r = data.submitRecord(wr('P002'), 'pp_hazards', { id: 'HZ-004', parkId: 'P002', status: 'closed', by: 'OTHER' }, 'op-c-6');
  const cid = r.conflictId;
  const w = data.adjudicate(auth.authorize('WORK_P002', 'P002', 'adjudicate'), cid, 'keep_original', { reason: '越权尝试' });
  const a = data.adjudicate(auth.authorize('ADM_P002', 'P002', 'adjudicate'), cid, 'keep_original', { reason: '非区域管理员' });
  assert(w.error === 'CAPABILITY_DENIED' && a.error === 'CAPABILITY_DENIED' && data.pendingConflicts('P002', 'HZ-004').length === 1, 'adjudicator gate');
  return { worker: w.error, domainAdmin: a.error, stillPending: data.pendingConflicts('P002', 'HZ-004').length };
});

test('M4-07', '重大隐患/已签发已验收/利益冲突须由负责人或安全管理人员复核', () => {
  const { auth, data, wr } = fixture();
  const d1 = { id: 'HZ-005', parkId: 'P002', status: 'open', title: '重大隐患', majorHazard: true, by: 'OTHER' };
  data.submitRecord(wr('P002'), 'pp_hazards', d1, 'op-c-7');
  const c1 = data.submitRecord(wr('P002'), 'pp_hazards', Object.assign({}, d1, { status: 'closed' }), 'op-c-8').conflictId;
  const areaTry = data.adjudicate(auth.authorize('AREA_P002', 'P002', 'adjudicate'), c1, 'keep_original', { reason: '重大隐患自行裁定' });
  const leadOk = data.adjudicate(auth.authorize('LEAD_P002', 'P002', 'adjudicate_escalate'), c1, 'keep_original', { reason: '负责人复核' });
  // 利益冲突：提交人即裁定人
  const d2 = { id: 'HZ-006', parkId: 'P002', status: 'open', by: 'AREA_P002' };
  data.submitRecord(wr('P002'), 'pp_hazards', d2, 'op-c-9');
  const c2 = data.submitRecord(wr('P002'), 'pp_hazards', Object.assign({}, d2, { status: 'closed' }), 'op-c-10').conflictId;
  const coi = data.adjudicate(auth.authorize('AREA_P002', 'P002', 'adjudicate'), c2, 'keep_original', { reason: '自审' });
  const safeOk = data.adjudicate(auth.authorize('SAFE_P002', 'P002', 'adjudicate_escalate'), c2, 'keep_original', { reason: '安全管理人员复核' });
  assert(areaTry.error === 'CAPABILITY_MISMATCH' && leadOk.ok && leadOk.decision.escalated === true, 'major hazard escalated');
  assert(coi.error === 'CAPABILITY_MISMATCH' && safeOk.ok && safeOk.decision.escalated === true, 'conflict of interest escalated');
  return { majorHazard: areaTry.error + '→' + leadOk.decision.role, interestConflict: coi.error + '→' + safeOk.decision.role };
});

test('M4-08', '裁定保留原版/接受新版/合并生成新版本，均留完整审计不丢弃证据', () => {
  const { ctx, auth, data, wr } = fixture();
  const base = { id: 'HZ-007', parkId: 'P002', status: 'open', title: '原始风险', by: 'OTHER' };
  const mkVers = (id, title, status) => {
    data.submitRecord(wr('P002'), 'pp_hazards', Object.assign({}, base, { id }), 'op-c-11-' + id);
    const r = data.submitRecord(wr('P002'), 'pp_hazards', Object.assign({}, base, { id, title, status }), 'op-c-12-' + id);
    return r.conflictId;
  };
  const c1 = mkVers('HZ-007', '新风险描述', 'closed');
  const c2 = mkVers('HZ-008', '核实后新版本', 'rectified');
  const c3 = mkVers('HZ-009', '补充措施', 'rectified');
  const area = auth.authorize('AREA_P002', 'P002', 'adjudicate');
  const r1 = data.adjudicate(area, c1, 'keep_original', { reason: '原版为准' });
  const r2 = data.adjudicate(area, c2, 'accept_new', { reason: '新版经核实' });
  const merged = Object.assign({}, base, { id: 'HZ-009', title: '合并版：原始风险+补充措施', status: 'rectified' });
  const r3 = data.adjudicate(area, c3, 'merge', { reason: '合并两版', mergedDoc: merged });
  const dec = ctx.decisions.P002;
  assert(r1.ok && r2.ok && r3.ok && dec.length === 3 && dec.every(d => d.evidenceRetained && d.reason && d.originalHash && d.incomingHash && d.resultHash), 'full audit');
  assert(ctx.confirmed['P002|pp_hazards|HZ-007'].status === 'open' && ctx.confirmed['P002|pp_hazards|HZ-008'].status === 'rectified' &&
    ctx.confirmed['P002|pp_hazards|HZ-009'].title.indexOf('合并版') >= 0, 'three outcomes');
  return { outcomes: dec.map(d => d.outcome), auditFields: Object.keys(dec[0]), evidenceRetained: true };
});

test('M4-09', '水位键=园区+实体+方向，端侧按账号/设备隔离', () => {
  const { auth, data, imp, rd } = fixture();
  data.importTransactional(imp('P002'), 'point_index', [pt('P002', '01')], 'op-c-13');
  data.importTransactional(imp('P002'), 'point_index', [pt('P002', '02')], 'op-c-14');
  const a = data.pull(rd('P002'), 'point_index', 'down', { restoreEpoch: 0, accountId: 'A1', deviceId: 'D1', interruptAfter: 1 });
  const p1 = data.pull(rd('P002'), 'point_index', 'down', { restoreEpoch: 0, accountId: 'A1', deviceId: 'D1' });
  const p2 = data.pull(auth.authorize('ADM_P002_A2', 'P002', 'park_read'), 'point_index', 'down', { restoreEpoch: 0, accountId: 'A2', deviceId: 'D2' });
  assert(a.error === 'PAGINATION_INTERRUPTED' && a.watermark === 1 && p1.watermark === 2 && p2.watermark === 2, 'device isolated watermark');
  assert(p1.key !== p2.key && p1.key === 'P002|point_index|down|A1:D1', 'watermark key');
  return { keys: [p1.key, p2.key], afterInterrupt: a.watermark, resumed: p1.watermark, opsCount: p1.ops.length };
});

test('M4-10', '分页中断重试不丢不重、乱序/缺号停止推进、删除标记同步', () => {
  const { ctx, data, imp, rd } = fixture();
  data.importTransactional(imp('P002'), 'point_index', [pt('P002', '01'), pt('P002', '02'), pt('P002', '03')], 'op-c-15');
  const i1 = data.pull(rd('P002'), 'point_index', 'down', sync('ADM_P002', 'P002', { interruptAfter: 2 }));
  const i2 = data.pull(rd('P002'), 'point_index', 'down', sync('ADM_P002', 'P002'));
  assert(i1.error === 'PAGINATION_INTERRUPTED' && i1.watermark === 2 && i2.ok && i2.ops.length === 1 && i2.watermark === 3, 'resume without loss/dup');
  // 制造缺号（人为删除中间日志条目）验证停止推进
  ctx.changelog.P002.splice(1, 1);
  const gap = data.pull(rd('P003'), 'point_index', 'down', sync('ADM_P003', 'P003'));
  ctx.appendChange('P003', 'point_index', 'del', 'PT-P003-01', pt('P003', '01'));
  const del = data.pull(rd('P003'), 'point_index', 'down', sync('ADM_P003', 'P003'));
  assert(gap.ok && del.ops.some(e => e.op === 'del') && del.watermark === 1, 'delete marker synced');
  ctx.deviceWatermarks.P003.point_index.down['A3:D3'] = 0;
  ctx.changelog.P003.splice(0, 0, { seq: 7, parkId: 'P003', entity: 'point_index', op: 'add', id: 'GAP', hash: 'x', at: 1 });
  const gap2 = data.pull(rd('P003'), 'point_index', 'down', sync('ADM_P003', 'P003'));
  assert(gap2.error === 'WATERMARK_GAP' && gap2.watermark === 1 && gap2.expected === 2, 'gap stops watermark');
  return { interrupt: i1.watermark + '→' + i2.watermark, delOp: del.ops.map(e => e.op), gap: gap2.error + '@expected' + gap2.expected };
});

test('M4-11', '上推按本地操作ID逐项确认，错误不得越过；已登记冲突可结束传输但保留待裁定', () => {
  const { data, wr } = fixture();
  const okOps = [
    { opId: 'up-1', restoreEpoch: 0, doc: { id: 'R1', parkId: 'P002', v: 1 }, localSeq: 1 },
    { opId: 'up-2', restoreEpoch: 0, doc: { id: 'R2', parkId: 'P002', v: 1 }, localSeq: 2 },
  ];
  const badOps = okOps.concat([{ opId: 'up-bad', restoreEpoch: 0, doc: { id: 'X', parkId: 'P003', v: 1 }, localSeq: 3 }]);
  const stopped = data.push(wr('P002'), 'pp_logs', 'up', badOps, sync('ADM_P002', 'P002'));
  assert(stopped.error === 'PUSH_STOPPED' && stopped.stoppedAt === 2 && stopped.confirmed === 2, 'stop on error');
  data.submitRecord(wr('P002'), 'pp_hazards', { id: 'HZ-010', parkId: 'P002', status: 'open', by: 'OTHER' }, 'op-c-16');
  data.submitRecord(wr('P002'), 'pp_hazards', { id: 'HZ-010', parkId: 'P002', status: 'closed', by: 'OTHER' }, 'op-c-17');
  const conflictPush = data.push(wr('P002'), 'pp_hazards', 'up',
    [{ opId: 'up-cf', restoreEpoch: 0, doc: { id: 'HZ-010', parkId: 'P002', status: 'closed', by: 'OTHER' }, localSeq: 1 }],
    sync('ADM_P002', 'P002', { skipConflicted: true }));
  assert(conflictPush.ok && conflictPush.conflicted === 1 && conflictPush.stillPendingConflicts === 1, 'conflict transport done but business pending');
  return { stoppedAt: stopped.stoppedAt, confirmedBeforeStop: stopped.confirmed, conflictTransportDone: conflictPush.transportDone, pendingBusiness: conflictPush.stillPendingConflicts };
});

test('M4-12', '单园区备份恢复不影响他园；二维码/历史/卡引用/水位四项核对与旧水位失效', () => {
  const { ctx, data, cards, imp, wr, bak, res, rd } = fixture();
  data.importTransactional(imp('P002'), 'point_index', [pt('P002', '01'), pt('P002', '02')], 'op-c-18');
  data.importTransactional(imp('P003'), 'point_index', [pt('P003', '01')], 'op-c-19');
  cards.recordCheck(wr('P002'), 'fire.402', 'P002检查');
  cards.recordCheck(wr('P003'), 'fire.402', 'P003检查');
  const b = data.backupPark(bak('P002'), 'P002');
  const p3Before = ctx.parkHash('P003');
  const wmBefore = data.watermarkOf('P002', 'point_index', 'down');
  ctx.coll('P002', 'point_index').length = 0; // 破坏 P002
  const r = data.restorePark(res('P002'), 'P002', b.bundle);
  assert(b.ok && r.ok && ctx.parkHash('P003') === p3Before, 'single park restore');
  assert(r.check.qrMappings === 2 && r.check.checkHistory === 1 && r.check.cardRefsValid === true && r.check.watermarkInvalidated === true && r.check.resyncRequired === true, 'four checks + watermark invalid');
  assert(data.watermarkOf('P002', 'point_index', 'down') === 0 && wmBefore >= 0, 'old watermark discarded');
  return { p3Unchanged: ctx.parkHash('P003') === p3Before, check: r.check, othersUnchanged: r.othersUnchanged };
});

const pass = cases.filter(c => c.status === 'PASS').length;
console.log('=== M4 数据存储同步与独立备份 ===');
cases.forEach(c => console.log('[' + c.status + '] ' + c.id + ' ' + c.name + ' (' + c.ms + 'ms) → ' + JSON.stringify(c.evidence || c.error)));
console.log('SUMMARY: ' + pass + '/' + cases.length + ' PASS');
process.exit(pass === cases.length ? 0 : 1);
