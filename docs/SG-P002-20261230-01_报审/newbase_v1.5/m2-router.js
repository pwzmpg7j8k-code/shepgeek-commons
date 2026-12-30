/**
 * 模块2：统一扫码入口与服务路由
 * 新点位持久标识不绑 A/B 环境 ID；固定入口＋带版本签名路由表＋短期缓存＋超时回退＋写入任期。
 * 明确约束：DNS 切换不等同于微信小程序 wx.cloud 原生调用切换。
 */
'use strict';
const crypto = require('crypto');
const { clone, assert, now } = require('./core.js');
const { deny, requireObject, requireString, requireNonNegativeInt, requirePositiveInt, isNonEmptyString, isPlainObject } = require('./contract.js');

function digest(payload, key) {
  return crypto.createHmac('sha256', key).update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

function createRouter(ctx, auth) {
  // 测试期内存签名密钥，不落盘、不写入真实密钥或 AppID
  const signingKey = crypto.randomBytes(16).toString('hex');

  /** 新二维码只携带固定园区/点位标识，绝不嵌入 A/B 环境 ID */
  function makeQrPayload(parkId, pointUid) {
    assert(/^P\d{3}$/.test(parkId || ''), 'INVALID_PARK_ID');
    assert(!!pointUid, 'INVALID_POINT_UID');
    return { schema: 'qr-v1.5', parkId, pointUid, envBound: false };
  }

  function verifyQrPayload(payload) {
    if (!payload || payload.schema !== 'qr-v1.5' || !payload.parkId || !payload.pointUid) return { ok: false, error: 'INVALID_QR' };
    if (payload.envId || payload.site || payload.envBound === true) return { ok: false, error: 'QR_ENV_BOUND_FORBIDDEN' };
    return { ok: true, parkId: payload.parkId, pointUid: payload.pointUid };
  }

  function publishRouteTable(spec) {
    if (!isPlainObject(spec) || !isNonEmptyString(spec.version) ||
        !isPlainObject(spec.primary) || !isNonEmptyString(spec.primary.endpoint) ||
        !isPlainObject(spec.standby) || !isNonEmptyString(spec.standby.endpoint)) {
      return { ok: false, error: 'INVALID_ROUTE_SPEC' };
    }
    if (spec.epoch !== undefined) {
      const badEpoch = requireNonNegativeInt(spec, 'epoch', 'm2.publishRouteTable');
      if (badEpoch) return badEpoch;
    }
    if (spec.ttlSec !== undefined) {
      const badTtl = requirePositiveInt(spec, 'ttlSec', 'm2.publishRouteTable');
      if (badTtl) return badTtl;
    }
    if (spec.issuedAt !== undefined) {
      const badAt = requireNonNegativeInt(spec, 'issuedAt', 'm2.publishRouteTable');
      if (badAt) return badAt;
    }
    const body = {
      version: spec.version, epoch: spec.epoch !== undefined ? spec.epoch : ctx.epoch,
      primary: clone(spec.primary), standby: clone(spec.standby),
      ttlSec: spec.ttlSec !== undefined ? spec.ttlSec : 300,
      issuedAt: spec.issuedAt !== undefined ? spec.issuedAt : Math.floor(now() / 1000),
    };
    const sig = digest(body, signingKey);
    const table = Object.assign({}, body, { sig });
    ctx.log({ action: 'publishRouteTable', version: table.version, epoch: table.epoch, parkIds: spec.parkIds || [], sig });
    return { ok: true, table, sig };
  }

  function verifyRouteTable(table) {
    if (!isPlainObject(table) || !isNonEmptyString(table.sig)) return { ok: false, error: 'ROUTE_SIGNATURE_INVALID' };
    const { sig, ...body } = table;
    if (!isNonEmptyString(body.version) || requireNonNegativeInt(body, 'epoch', 'm2.verifyRouteTable') !== null ||
        requirePositiveInt(body, 'ttlSec', 'm2.verifyRouteTable') !== null ||
        requireNonNegativeInt(body, 'issuedAt', 'm2.verifyRouteTable') !== null ||
        !isPlainObject(body.primary) || !isNonEmptyString(body.primary.endpoint) ||
        !isPlainObject(body.standby) || !isNonEmptyString(body.standby.endpoint)) {
      return { ok: false, error: 'ROUTE_SIGNATURE_INVALID' };
    }
    if (digest(body, signingKey) !== sig) return { ok: false, error: 'ROUTE_SIGNATURE_INVALID' };
    return { ok: true, table: body };
  }

  /**
   * 统一入口解析：先验身份与园区归属，再验二维码、签名路由、缓存时效、写入任期与备用可达性。
   * 任何失败都不得让未知客户端自行决定园区或写入权；控制面故障时只安全降级并保留离线记录。
   */
  function resolve(authCtx, qrPayload, opts) {
    const o = opts || {};
    const ac = auth.authorize(authCtx.openid, authCtx.parkId, 'park_read');
    if (!ac.ok) return Object.assign({ offlineAllowed: false }, ac);
    const qr = verifyQrPayload(qrPayload);
    if (!qr.ok) return Object.assign({ offlineAllowed: false }, qr);
    if (qr.parkId !== ac.parkId) return { ok: false, error: 'QR_PARK_MISMATCH', offlineAllowed: false };

    const badOpts = requireObject(o, 'm2.resolve');
    if (badOpts) return Object.assign({ offlineAllowed: false }, badOpts);
    if (o.intent !== 'read' && o.intent !== 'write') {
      return Object.assign({ offlineAllowed: false }, deny('CONTRACT_FIELD_REQUIRED', 'm2.resolve', 'intent', { expected: 'read|write' }));
    }
    if (o.requestEpoch !== undefined) {
      const badEpoch = requireNonNegativeInt(o, 'requestEpoch', 'm2.resolve');
      if (badEpoch) return Object.assign({ offlineAllowed: false }, badEpoch);
      if (o.requestEpoch !== ctx.epoch) {
        return { ok: false, error: 'STALE_ROUTE_EPOCH', offlineAllowed: false, current: ctx.epoch, got: o.requestEpoch };
      }
    }
    // 首次扫码只读获取可信路由可无请求任期；写入必须持有服务端当前有效写任期
    if (o.intent === 'write') {
      const wAuth = auth.authorize(authCtx.openid, authCtx.parkId, 'park_write');
      if (!wAuth.ok) return Object.assign({ offlineAllowed: false }, wAuth);
      if (!isPlainObject(o.writeLease)) {
        return Object.assign({ offlineAllowed: false }, deny('WRITE_LEASE_REQUIRED', 'm2.resolve', 'writeLease'));
      }
      const lc = ctx.assertWriteLease(o.writeLease);
      if (!lc.ok) return Object.assign({ offlineAllowed: false }, lc);
    }

    const nowSec = o.nowSec !== undefined ? o.nowSec : Math.floor(now() / 1000);
    const candidate = o.cache || o.routeTable;
    const v = verifyRouteTable(candidate);
    if (!v.ok) {
      if (o.trustedStandby && verifyRouteTable(o.trustedStandby).ok && o.standbyReachable === true) {
        const sb = verifyRouteTable(o.trustedStandby).table;
        const enter = sb.standby;
        if (o.requestEpoch !== undefined && o.requestEpoch < ctx.epoch) return { ok: false, error: 'STALE_ROUTE_EPOCH', offlineAllowed: false };
        return { ok: true, degraded: true, reason: 'FALLBACK_TRUSTED_STANDBY', site: 'B', parkId: ac.parkId,
          pointUid: qr.pointUid, endpoint: enter.endpoint, epoch: ctx.epoch, offlineAllowed: false };
      }
      return { ok: false, error: 'ROUTE_UNAVAILABLE_DEGRADE', offlineAllowed: o.routeControlPlaneDown === true };
    }
    const table = v.table;
    if (nowSec - table.issuedAt > table.ttlSec) {
      if (o.standbyReachable === true && verifyRouteTable(o.trustedStandby || table).ok) {
        const sb = verifyRouteTable(o.trustedStandby || table).table;
        return { ok: true, degraded: true, reason: 'CACHE_EXPIRED_FALLBACK', site: 'B', parkId: ac.parkId,
          pointUid: qr.pointUid, endpoint: sb.standby.endpoint, epoch: ctx.epoch, offlineAllowed: false };
      }
      return { ok: false, error: 'ROUTE_CACHE_EXPIRED_STANDBY_UNREACHABLE', offlineAllowed: o.routeControlPlaneDown === true };
    }
    if (o.requestEpoch !== undefined && o.requestEpoch < ctx.epoch) {
      return { ok: false, error: 'STALE_ROUTE_EPOCH', offlineAllowed: false };
    }
    // 唯一写权与路由均以 ctx.activeSite/epoch 为准：A 恢复健康但未显式回切时不得回到 A（N04）
    const primaryDown = ctx.activeSite !== 'A' || o.primaryDown === true || (ctx.sites.A.health !== 'healthy');
    if (primaryDown) {
      if (o.standbyReachable === false || ctx.sites.B.health !== 'healthy') {
        if (o.routeControlPlaneDown === true) {
          return { ok: false, error: 'DEGRADE_OFFLINE_ONLY', offlineAllowed: true, parkId: ac.parkId, pointUid: qr.pointUid };
        }
        return { ok: false, error: 'STANDBY_UNREACHABLE', offlineAllowed: false };
      }
      const reason = ctx.activeSite === 'B' && ctx.sites.A.health === 'healthy'
        ? 'PRIMARY_RECOVERED_AWAIT_EXPLICIT_FAILBACK' : 'PRIMARY_DOWN_FAILOVER';
      return { ok: true, degraded: true, reason, site: 'B', parkId: ac.parkId,
        pointUid: qr.pointUid, endpoint: table.standby.endpoint, epoch: ctx.epoch, offlineAllowed: false };
    }
    assert(ctx.activeSite === 'A' && ctx.sites.A.health === 'healthy', 'IMPLICIT_FAILBACK_FORBIDDEN');
    return { ok: true, degraded: false, reason: 'PRIMARY', site: 'A', parkId: ac.parkId,
      pointUid: qr.pointUid, endpoint: table.primary.endpoint, epoch: ctx.epoch, offlineAllowed: false };
  }

  /** wx.cloud 原生调用切换核验：禁止把 DNS 切换等同于整个微信云调用切换 */
  function verifyWxCloudBinding(spec) {
    const s = spec || {};
    if (s.dnsOnlySwitch === true) return { ok: false, error: 'DNS_CHANGE_NOT_SUFFICIENT' };
    const bindings = Array.isArray(s.appIdEnvBindings) ? s.appIdEnvBindings : [];
    if (!bindings.length || bindings.indexOf(s.sdkInitEnv) < 0) return { ok: false, error: 'APPID_ENV_BINDING_MISMATCH' };
    if (s.targetSite === 'B') {
      if (bindings.indexOf(s.backupEnv) < 0 || s.backupEnvAuthorized !== true) {
        return { ok: false, error: 'BACKUP_ENV_UNAUTHORIZED' };
      }
      return { ok: true, mode: 'wx-cloud-env-switch', targetEnv: s.backupEnv, sdkInitEnv: s.sdkInitEnv };
    }
    return { ok: true, mode: 'wx-cloud-primary', targetEnv: s.sdkInitEnv, sdkInitEnv: s.sdkInitEnv };
  }

  return { makeQrPayload, verifyQrPayload, publishRouteTable, verifyRouteTable, resolve, verifyWxCloudBinding, signingKey };
}

module.exports = { createRouter };
