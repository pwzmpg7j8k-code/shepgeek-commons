/** 模块2 最小可执行离线测试：node newbase/test-m2.js */
'use strict';
const { createContext, assert, ROLES } = require('../core.js');
const { createAuth } = require('../m1-auth.js');
const { createRouter } = require('../m2-router.js');

const cases = [];
function test(id, name, fn) {
  const t = Date.now();
  try { cases.push({ id, name, status: 'PASS', evidence: fn(), ms: Date.now() - t }); }
  catch (e) { cases.push({ id, name, status: 'FAIL', error: e.message, ms: Date.now() - t }); }
}

function fixture() {
  const ctx = createContext('m2-test');
  const auth = createAuth(ctx);
  auth.registerPark({ parkId: 'P002', layout: { buildings: [{ code: 'B1', name: '甲库' }] } });
  auth.registerPark({ parkId: 'P003', layout: { buildings: [{ code: 'B1', name: '乙库' }] } });
  auth.registerIdentity('U_P002', { role: ROLES.ADMIN, parkIds: ['P002'] });
  auth.registerIdentity('U_P003', { role: ROLES.ADMIN, parkIds: ['P003'] });
  const router = createRouter(ctx, auth);
  const qr = router.makeQrPayload('P002', 'UID-P002-0001');
  const pub = router.publishRouteTable({
    version: 'RT-20261230-01', epoch: 1, issuedAt: 1000, ttlSec: 300,
    primary: { site: 'A', envId: 'env-primary-01', endpoint: 'https://entry.example/primary' },
    standby: { site: 'B', envId: 'env-standby-01', endpoint: 'https://entry.example/standby' },
  });
  const standby = router.publishRouteTable({
    version: 'RT-STANDBY-01', epoch: 1, issuedAt: 1000, ttlSec: 3600,
    primary: { site: 'B', envId: 'env-standby-01', endpoint: 'https://trusted.example/standby' },
    standby: { site: 'B', envId: 'env-standby-01', endpoint: 'https://trusted.example/standby' },
  });
  return { ctx, auth, router, qr, table: pub.table, trustedStandby: standby.table };
}

test('M2-01', '二维码固定园区/点位标识，不嵌入 A/B 环境 ID', () => {
  const { router, qr } = fixture();
  const v = router.verifyQrPayload(qr);
  const bad = router.verifyQrPayload(Object.assign({}, qr, { envId: 'env-primary-01', envBound: true }));
  assert(v.ok && !qr.envId && !qr.site && bad.error === 'QR_ENV_BOUND_FORBIDDEN', 'env-agnostic qr');
  return { qr, boundRejected: bad.error };
});

test('M2-02', '带版本服务路由表签名校验，篡改被拒', () => {
  const { router, table } = fixture();
  const ok = router.verifyRouteTable(table);
  const tampered = router.verifyRouteTable(Object.assign({}, table, { epoch: 9 }));
  assert(ok.ok && tampered.error === 'ROUTE_SIGNATURE_INVALID', 'signature verified');
  return { version: table.version, sig: table.sig, tampered: tampered.error };
});

test('M2-03', '入口/主服务故障：切至可信备用，园区与点位标识不变', () => {
  const { router, qr, table, trustedStandby } = fixture();
  const r = router.resolve({ openid: 'U_P002', parkId: 'P002' }, qr,
    { intent: 'read', cache: table, trustedStandby, nowSec: 1010, primaryDown: true, standbyReachable: true });
  assert(r.ok && r.degraded && r.site === 'B' && r.parkId === 'P002' && r.pointUid === qr.pointUid, 'failover route');
  return { reason: r.reason, site: r.site, endpoint: r.endpoint, pointUid: r.pointUid };
});

test('M2-04', '路由缓存过期回退可信备用；备用不可达不得放行', () => {
  const { router, qr, table, trustedStandby } = fixture();
  const expired = router.resolve({ openid: 'U_P002', parkId: 'P002' }, qr,
    { intent: 'read', cache: table, trustedStandby, nowSec: 2000, standbyReachable: true });
  const unreachable = router.resolve({ openid: 'U_P002', parkId: 'P002' }, qr,
    { intent: 'read', cache: table, trustedStandby, nowSec: 2000, standbyReachable: false });
  assert(expired.ok && expired.reason === 'CACHE_EXPIRED_FALLBACK' && !unreachable.ok, 'cache expiry fallback');
  return { expired: expired.reason, standbyDown: unreachable.error };
});

test('M2-05', '旧路由迟到请求（epoch 落后）被拒，不授予写权', () => {
  const { ctx, router, qr, table } = fixture();
  ctx.epoch = 2;
  const late = router.resolve({ openid: 'U_P002', parkId: 'P002' }, qr,
    { intent: 'read', cache: table, nowSec: 1010, requestEpoch: 1 });
  const fresh = router.resolve({ openid: 'U_P002', parkId: 'P002' }, qr,
    { intent: 'read', cache: table, nowSec: 1010, requestEpoch: 2 });
  assert(late.error === 'STALE_ROUTE_EPOCH' && !late.offlineAllowed && fresh.ok, 'stale epoch denied');
  return { late: late.error, freshEpoch: fresh.epoch };
});

test('M2-06', '路由控制面故障：安全降级、仅允许验身后的离线记录', () => {
  const { router, qr } = fixture();
  const r = router.resolve({ openid: 'U_P002', parkId: 'P002' }, qr,
    { intent: 'read', cache: null, routeControlPlaneDown: true });
  const unknown = router.resolve({ openid: 'U_UNKNOWN', parkId: 'P002' }, qr,
    { intent: 'read', cache: null, routeControlPlaneDown: true });
  assert(r.error === 'ROUTE_UNAVAILABLE_DEGRADE' && r.offlineAllowed === true && unknown.offlineAllowed === false, 'safe degrade');
  return { authed: r.error + ':offlineAllowed=' + r.offlineAllowed, unknown: unknown.error + ':offlineAllowed=' + unknown.offlineAllowed };
});

test('M2-07', 'wx.cloud 原生调用切换：拒绝仅改 DNS 与未授权备用环境', () => {
  const { router } = fixture();
  const dnsOnly = router.verifyWxCloudBinding({ dnsOnlySwitch: true, sdkInitEnv: 'env-primary-01', appIdEnvBindings: ['env-primary-01', 'env-standby-01'] });
  const unauthorized = router.verifyWxCloudBinding({ targetSite: 'B', sdkInitEnv: 'env-primary-01', backupEnv: 'env-standby-01', appIdEnvBindings: ['env-primary-01'], backupEnvAuthorized: false });
  const legal = router.verifyWxCloudBinding({ targetSite: 'B', sdkInitEnv: 'env-primary-01', backupEnv: 'env-standby-01', appIdEnvBindings: ['env-primary-01', 'env-standby-01'], backupEnvAuthorized: true });
  assert(dnsOnly.error === 'DNS_CHANGE_NOT_SUFFICIENT' && unauthorized.error === 'BACKUP_ENV_UNAUTHORIZED' && legal.ok, 'wx.cloud binding');
  return { dnsOnly: dnsOnly.error, unauthorized: unauthorized.error, legal: legal.mode + '→' + legal.targetEnv };
});

test('M2-08', '未知客户端与跨园二维码均拒绝，不能自行决定园区或写权', () => {
  const { router, qr, table } = fixture();
  const unknown = router.resolve({ openid: 'U_UNKNOWN', parkId: 'P002' }, qr, { intent: 'read', cache: table, nowSec: 1010 });
  const selfPark = router.resolve({ openid: 'U_P002', parkId: 'P003' }, qr, { intent: 'read', cache: table, nowSec: 1010 });
  const crossQr = router.resolve({ openid: 'U_P003', parkId: 'P003' }, qr, { intent: 'read', cache: table, nowSec: 1010 });
  assert(unknown.error === 'IDENTITY_DENIED' && selfPark.error === 'PARK_DENIED' && crossQr.error === 'QR_PARK_MISMATCH', 'client cannot pick park');
  return { unknown: unknown.error, selfAssign: selfPark.error, crossQr: crossQr.error };
});

const pass = cases.filter(c => c.status === 'PASS').length;
console.log('=== M2 统一扫码入口与服务路由 ===');
cases.forEach(c => console.log('[' + c.status + '] ' + c.id + ' ' + c.name + ' (' + c.ms + 'ms) → ' + JSON.stringify(c.evidence || c.error)));
console.log('SUMMARY: ' + pass + '/' + cases.length + ' PASS');
process.exit(pass === cases.length ? 0 : 1);
