/** 模块1 最小可执行离线测试：node newbase/test-m1.js */
'use strict';
const { createContext, assert, ROLES } = require('./core.js');
const { createAuth } = require('./m1-auth.js');

const cases = [];
function test(id, name, fn) {
  const t = Date.now();
  try { const evidence = fn(); cases.push({ id, name, status: 'PASS', evidence, ms: Date.now() - t }); }
  catch (e) { cases.push({ id, name, status: 'FAIL', error: e.message, ms: Date.now() - t }); }
}

function fixture() {
  const ctx = createContext('m1-test');
  const auth = createAuth(ctx);
  auth.registerPark({ parkId: 'P002', layout: { buildings: [{ code: 'B1', name: '甲库', zones: [['A', 'A区']] }] } });
  auth.registerPark({ parkId: 'P003', layout: { buildings: [{ code: 'B1', name: '乙库', zones: [['A', 'A区']] }] } });
  auth.registerIdentity('U_P002_ADMIN', { role: ROLES.ADMIN, parkIds: ['P002'] });
  auth.registerIdentity('U_LEADER', { role: ROLES.LEADER, parkIds: ['P002', 'P003'] });
  auth.registerIdentity('U_WORKER', { role: ROLES.WORKER, parkIds: ['P002'] });
  auth.registerIdentity('U_DISABLED', { role: ROLES.ADMIN, parkIds: ['P002'], active: false });
  auth.registerIdentity('U_EMPTY', { role: ROLES.WORKER, parkIds: [] });
  auth.registerIdentity('U_AREA_ADMIN', { role: ROLES.AREA_ADMIN, parkIds: ['P002'] });
  return { ctx, auth };
}

test('M1-01', '默认拒绝：未登记/停用/空园区身份', () => {
  const { auth } = fixture();
  const a = auth.scopedPark('U_UNKNOWN', 'P002');
  const b = auth.scopedPark('U_DISABLED', 'P002');
  const c = auth.scopedPark('U_EMPTY', 'P002');
  assert(a.error === 'IDENTITY_DENIED' && b.error === 'IDENTITY_DENIED' && c.error === 'IDENTITY_DENIED', 'fail-closed');
  return { unknown: a.error, disabled: b.error, emptyParkIds: c.error };
});

test('M1-02', '多园区统筹未指定 PARK_AMBIGUOUS；非授权园区 PARK_DENIED', () => {
  const { auth } = fixture();
  const amb = auth.scopedPark('U_LEADER');
  const denied = auth.scopedPark('U_P002_ADMIN', 'P003');
  const ok = auth.scopedPark('U_LEADER', 'P003');
  assert(amb.error === 'PARK_AMBIGUOUS' && denied.error === 'PARK_DENIED' && ok.ok && ok.parkId === 'P003', 'park context');
  return { ambiguous: amb.error, crossPark: denied.error, explicit: ok.parkId };
});

test('M1-03', '能力准入：worker 不可导入/裁定；域管理员可导入；区域管理员默认裁定、负责人升级复核', () => {
  const { auth } = fixture();
  const wImp = auth.authorize('U_WORKER', 'P002', 'point_import');
  const wAdj = auth.authorize('U_WORKER', 'P002', 'adjudicate');
  const aImp = auth.authorize('U_P002_ADMIN', 'P002', 'point_import');
  const aAdj = auth.authorize('U_P002_ADMIN', 'P002', 'adjudicate');
  const areaAdj = auth.authorize('U_AREA_ADMIN', 'P002', 'adjudicate');
  const leaderEsc = auth.authorize('U_LEADER', 'P002', 'adjudicate_escalate');
  assert(wImp.error === 'CAPABILITY_DENIED' && wAdj.error === 'CAPABILITY_DENIED' && aImp.ok &&
    aAdj.error === 'CAPABILITY_DENIED' && areaAdj.ok && leaderEsc.ok, 'capability matrix');
  return { workerImport: wImp.error, workerAdjudicate: wAdj.error, adminImport: aImp.ok,
    adminAdjudicate: aAdj.error, areaAdminAdjudicate: areaAdj.ok, leaderEscalate: leaderEsc.ok };
});

test('M1-04', '统一守卫：业务读写/导入导出/附件/任务均落授权园区并留审计', () => {
  const { ctx, auth } = fixture();
  const ac = auth.authorize('U_P002_ADMIN', 'P002', 'point_import');
  const fake = auth.authorize('U_P002_ADMIN', 'P002', 'point_import');
  fake.parkId = 'P003'; // 伪造上下文
  const r1 = auth.guard(ac, 'pointImport', 'point_import', pid => {
    ctx.coll(pid, 'pp_areas').push({ id: 'PT-1', parkId: pid, code: '01-A-402-01' });
    return { ok: true, parkId: pid };
  });
  const r2 = auth.guard(fake, 'pointImport', 'point_import', pid => ({ ok: true, parkId: pid }));
  const r3 = auth.guard(ac, 'attachmentWrite', 'point_import', pid => {
    ctx.coll(pid, 'pp_attachments').push({ id: 'ATT-1', parkId: pid, key: pid + '/a.jpg' });
    return { ok: true, parkId: pid };
  });
  const r4 = auth.guard(ac, 'taskCreate', 'point_import', pid => {
    ctx.coll(pid, 'pp_tasks').push({ id: 'T-1', parkId: pid });
    return { ok: true, parkId: pid };
  });
  assert(r1.ok && r1.parkId === 'P002' && r2.error === 'PARK_DENIED', 'guarded context revalidated');
  assert(r3.ok && r4.ok && ctx.docs('P003', 'pp_areas').length === 0, 'park-scoped writes');
  const logs = ctx.logs.filter(l => ['pointImport', 'attachmentWrite', 'taskCreate'].includes(l.action));
  assert(logs.length === 3 && logs.every(l => l.parkId === 'P002'), 'audit trail');
  return { guardedActions: logs.map(l => l.action + '@' + l.parkId), p3Areas: ctx.docs('P003', 'pp_areas').length };
});

test('M1-05', '配置驱动开通幂等，非法配置 fail-closed', () => {
  const { ctx, auth } = fixture();
  const badId = auth.registerPark({ parkId: 'BAD', layout: { buildings: [] } });
  const badLayout = auth.registerPark({ parkId: 'P009', layout: { buildings: [] } });
  const dup = auth.registerPark({ parkId: 'P002', layout: { buildings: [{ code: 'B1', name: '甲库' }] } });
  assert(badId.error === 'INVALID_PARK_ID' && badLayout.error === 'INVALID_LAYOUT' && dup.ok && dup.idempotent === true, 'idempotent provision');
  return { invalidId: badId.error, invalidLayout: badLayout.error, repeat: dup.idempotent, parkCount: Object.keys(ctx.parks).length };
});

const pass = cases.filter(c => c.status === 'PASS').length;
console.log('=== M1 身份与园区权限 ===');
cases.forEach(c => console.log('[' + c.status + '] ' + c.id + ' ' + c.name + ' (' + c.ms + 'ms) → ' + JSON.stringify(c.evidence || c.error)));
console.log('SUMMARY: ' + pass + '/' + cases.length + ' PASS');
process.exit(pass === cases.length ? 0 : 1);
