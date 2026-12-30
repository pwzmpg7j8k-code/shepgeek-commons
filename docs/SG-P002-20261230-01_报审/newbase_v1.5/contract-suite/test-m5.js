/** 模块5 最小可执行离线测试：node newbase/test-m5.js */
'use strict';
let __ctx, __auth;
const cp = pid => __auth.authorizeControlPlane('ADM_' + pid, pid, 'route_admin');
const { createContext, assert, ROLES } = require('../core.js');
const { createAuth } = require('../m1-auth.js');
const { createScheduler, RECOVERY_TARGETS } = require('../m5-scheduler.js');

const cases = [];
function test(id, name, fn) {
  const t = Date.now();
  try { cases.push({ id, name, status: 'PASS', evidence: fn(), ms: Date.now() - t }); }
  catch (e) { cases.push({ id, name, status: 'FAIL', error: e.message, ms: Date.now() - t }); }
}

function fixture() {
  const ctx = createContext('m5-test');
  const auth = createAuth(ctx);
  const sched = createScheduler(ctx, auth);
  __ctx = ctx; __auth = auth;
  ['P002', 'P003'].forEach(pid => auth.registerPark({ parkId: pid, group: pid === 'P002' ? 'G1' : 'G2',
    layout: { buildings: [{ code: 'B1', name: pid + '库' }] } }));
  auth.registerIdentity('ADM_P002', { role: ROLES.ADMIN, parkIds: ['P002'] });
  auth.registerIdentity('ADM_P003', { role: ROLES.ADMIN, parkIds: ['P003'] });
  auth.registerIdentity('DEV_P002', { role: ROLES.DEV, parkIds: ['P002'] });
  return { ctx, auth, sched,
    wr: pid => auth.authorize('ADM_' + pid, pid, 'park_write'),
    op: pid => auth.authorize('ADM_' + pid, pid, 'route_admin'),
  };
}

test('M5-01', '按园区令牌桶限流隔离：P002 打满不牵连 P003', () => {
  const { sched } = fixture();
  for (let i = 0; i < 60; i++) assert(sched.takeToken('A', 'P002', 60).ok, 'fill p2');
  const p2 = sched.takeToken('A', 'P002', 60);
  const p3 = sched.takeToken('A', 'P003', 60);
  assert(p2.error === 'PARK_RATE_LIMITED' && p3.ok, 'park-scoped bucket');
  return { p2: p2.error, p3Remaining: p3.remaining };
});

test('M5-02', '按园区任务队列隔离：P002 队列饱和不影响 P003', () => {
  const { sched } = fixture();
  for (let i = 0; i < 200; i++) assert(sched.enqueue('A', 'P002', { i }).ok, 'fill p2 queue');
  const p2 = sched.enqueue('A', 'P002', { i: 201 });
  const p3 = sched.enqueue('A', 'P003', { i: 1 });
  assert(p2.error === 'PARK_QUEUE_SATURATED' && p3.ok && p3.depth === 1, 'bulkhead queue');
  return { p2: p2.error, p3Depth: p3.depth };
});

test('M5-03', '唯一写权与旧主拒写：切换后旧 epoch 请求拒绝', () => {
  const { ctx, auth, sched, wr, op } = fixture();
  ctx.sites.A.health = 'down';
  const oldLease = sched.lease();
  const f = sched.failover(cp('P002'), 'SERVICE_DOWN');
  const stale = sched.submitLeased(wr('P002'), 'taskExec', Object.assign({ opId: 'm5-stale-1', payload: {} }, oldLease), () => ({ ok: true }));
  const fresh = sched.submitLeased(wr('P002'), 'taskExec', Object.assign({ opId: 'm5-fresh-1', payload: {} }, sched.lease()), () => ({ ok: true, ran: true }));
  const unauth = sched.submitLeased(auth.authorize('ADM_P003', 'P002', 'park_write'), 'taskExec', Object.assign({ opId: 'm5-unauth-1', payload: {} }, sched.lease()), () => ({ ok: true }));
  assert(f.ok && f.epoch === 2 && stale.error === 'STALE_WRITE_LEASE' && fresh.ok && unauth.error === 'PARK_DENIED', 'single writer');
  return { failoverEpoch: f.epoch, stale: stale.error, fresh: fresh.ran, crossPark: unauth.error };
});

test('M5-04', '切换时待处理任务按园区交接，执行无丢失无重复', () => {
  const { ctx, sched, wr, op } = fixture();
  for (let i = 1; i <= 3; i++) sched.enqueue('A', 'P002', { opId: 'ho-p2-' + i });
  for (let i = 1; i <= 2; i++) sched.enqueue('A', 'P003', { opId: 'ho-p3-' + i });
  ctx.sites.A.health = 'down';
  const f = sched.failover(cp('P002'), 'PRIMARY_DOWN');
  let executed = 0, dup = 0;
  ['P002', 'P003'].forEach(pid => {
    const q = ctx.queues['B:' + pid + ':queue'] || [];
    q.forEach(t => {
      const r = sched.submitLeased(wr(pid), 'handoverExec', Object.assign({ opId: 'ho-exec-' + pid + '-' + t.opId, payload: { opId: t.opId } }, sched.lease()), () => ({ ok: true, parkId: pid, opId: t.opId }));
      if (r.ok && !r.idempotent) executed++; else if (r.ok && r.idempotent) dup++;
    });
  });
  assert(f.handedTasks === 5 && executed === 5 && dup === 0, 'handover complete');
  return { handedTasks: f.handedTasks, executed, duplicated: dup, p2Depth: (ctx.queues['B:P002:queue'] || []).length };
});

test('M5-05', 'API/定时任务/消费者一致切换，旧 epoch 组件阻止切换完成', () => {
  const { ctx, sched, op } = fixture();
  ctx.sites.A.health = 'down';
  const f = sched.failover(cp('P002'), 'SERVICE_DOWN');
  const aligned = [
    { component: 'api', site: 'B', epoch: f.epoch },
    { component: 'timer', site: 'B', epoch: f.epoch },
    { component: 'consumer', site: 'B', epoch: f.epoch },
  ];
  const ok = sched.consistentSwitch(cp('P002'), aligned);
  const bad = sched.consistentSwitch(cp('P002'), aligned.map((x, i) => i === 2 ? Object.assign({}, x, { epoch: 1 }) : x));
  assert(ok.ok && bad.error === 'LEASE_INCONSISTENT' && bad.staleComponents[0] === 'consumer', 'consistent switch');
  return { alignedComponents: ok.components, stale: bad.error + ':' + bad.staleComponents.join(',') };
});

test('M5-06', '错峰升级：失败组退回旧版，未升级组不受影响', () => {
  const { ctx, sched, op } = fixture();
  const groups = [
    { group: 'G1', parkId: 'P002' }, { group: 'G2', parkId: 'P003' },
  ];
  const h0 = ctx.parkHash('P003');
  const r = sched.staggeredUpgrade(cp('P002'), groups, { targetVersion: 'v2', failGroup: 'G2' });
  assert(r.ok && r.groups[0].status === 'UPGRADED' && r.groups[1].status === 'ROLLED_BACK', 'staggered groups');
  assert(ctx.parks.P002.baseVersion === 'v2' && ctx.parks.P003.baseVersion === 'v1' && ctx.parkHash('P003') === h0, 'failed group rolled back');
  return { p002Version: ctx.parks.P002.baseVersion, p003Version: ctx.parks.P003.baseVersion, p003HashUnchanged: ctx.parkHash('P003') === h0 };
});

test('M5-07', '显式回切与审计留痕完整，旧写权失效', () => {
  const { ctx, sched, wr, op } = fixture();
  ctx.sites.A.health = 'down';
  const old = sched.lease();
  sched.failover(cp('P002'), 'SERVICE_DOWN');
  ctx.sites.A.health = 'healthy';
  const standbyLease = sched.lease(); // epoch=2
  const fb = sched.failback(cp('P002'), 'PRIMARY_RECOVERED');
  const stale = sched.submitLeased(wr('P002'), 'postFailback', Object.assign({ opId: 'm5-fb-stale', payload: {} }, standbyLease), () => ({ ok: true }));
  assert(fb.ok && fb.epoch === 3 && stale.error === 'STALE_WRITE_LEASE', 'controlled failback');
  const events = ctx.logs.filter(l => l.action === 'failoverSwitch' || l.action === 'failbackSwitch').map(l => l.action + '@' + l.epoch);
  assert(events.length >= 2 && old.epoch === 1, 'audit');
  return { failbackEpoch: fb.epoch, events: events.slice(-2) };
});

test('M5-08', '独立容灾资源校验：同环境/同故障域冒充被拒', () => {
  const { ctx, sched } = fixture();
  const good = sched.verifyIndependentSites();
  ctx.sites.B.envId = ctx.sites.A.envId;
  const sameEnv = sched.verifyIndependentSites();
  ctx.sites.B.envId = 'env-standby-01';
  ctx.sites.B.faultDomain = 'FD-A';
  const sameFd = sched.verifyIndependentSites();
  assert(good.ok && sameEnv.error === 'SAME_ENV_NOT_INDEPENDENT' && sameFd.error === 'SAME_FAULT_DOMAIN', 'independent failure domain');
  return { good: good.ok, sameEnv: sameEnv.error, sameFaultDomain: sameFd.error };
});

test('M5-09', '接管与恢复点目标口径：暂定验收目标，非已达 SLA、云端未测', () => {
  assert(RECOVERY_TARGETS.coldTakeoverMin === 30 && RECOVERY_TARGETS.warmTakeoverMin === 5 &&
    RECOVERY_TARGETS.rpoMaxMin === 60 && RECOVERY_TARGETS.status === 'PROVISIONAL_ACCEPTANCE_TARGET_NOT_SLA' &&
    RECOVERY_TARGETS.cloudVerified === false, 'target wording');
  return Object.assign({}, RECOVERY_TARGETS, { note: '仅离线口径声明，不代表已实测达成' });
});

test('M5-10', '故障分类：服务故障切服务，数据库故障不以服务切换代替数据灾备', () => {
  const { sched, op } = fixture();
  const svc = sched.classifyFault(cp('P002'), 'SERVICE_DOWN');
  const db = sched.classifyFault(cp('P002'), 'DB_UNAVAILABLE');
  const infra = sched.classifyFault(cp('P002'), 'SHARED_CLOUD_INFRA');
  assert(svc.action === 'SERVICE_FAILOVER_TO_STANDBY' && db.serviceFailoverWouldNotRecoverData === true && infra.notIsolated === true, 'fault classes');
  return { service: svc.action, database: db.action, sharedInfra: infra.action + ':NOT_ISOLATED' };
});

const pass = cases.filter(c => c.status === 'PASS').length;
console.log('=== M5 任务调度与主备容灾 ===');
cases.forEach(c => console.log('[' + c.status + '] ' + c.id + ' ' + c.name + ' (' + c.ms + 'ms) → ' + JSON.stringify(c.evidence || c.error)));
console.log('SUMMARY: ' + pass + '/' + cases.length + ' PASS');
process.exit(pass === cases.length ? 0 : 1);
