/**
 * 模块1：身份与园区权限
 * 服务端统一鉴权、园区上下文、默认拒绝；任何业务数据读写、导入导出、附件、任务都必须落在授权园区。
 */
'use strict';
const { ROLES, CAPABILITIES, clone, assert, now } = require('./core.js');
const { deny, requireString, requireBoolean, isNonEmptyString, isPlainObject, CONTROL_PLANE_ACTIONS } = require('./contract.js');

function createAuth(ctx) {
  function registerPark(cfg) {
    if (!cfg || !/^P\d{3}$/.test(cfg.parkId || '')) return { ok: false, error: 'INVALID_PARK_ID' };
    if (!cfg.layout || !Array.isArray(cfg.layout.buildings) || !cfg.layout.buildings.length) return { ok: false, error: 'INVALID_LAYOUT' };
    if (ctx.parks[cfg.parkId]) return { ok: true, parkId: cfg.parkId, idempotent: true };
    ctx.parks[cfg.parkId] = {
      parkId: cfg.parkId, code: cfg.code || cfg.parkId, name: cfg.name || cfg.parkId,
      group: cfg.group || 'G1', mode: cfg.mode || 'standard', layout: clone(cfg.layout),
      at: now(),
    };
    ctx.log({ action: 'provisionPark', parkId: cfg.parkId, group: ctx.parks[cfg.parkId].group });
    return { ok: true, parkId: cfg.parkId, idempotent: false };
  }

  function registerIdentity(openid, spec) {
    if (!isNonEmptyString(openid) || !isPlainObject(spec) || !Object.values(ROLES).includes(spec.role)) {
      return { ok: false, error: 'INVALID_ROLE' };
    }
    if (!Array.isArray(spec.parkIds) || !spec.parkIds.length ||
        !spec.parkIds.every(p => typeof p === 'string' && /^P\d{3}$/.test(p)) ||
        new Set(spec.parkIds).size !== spec.parkIds.length) {
      return deny('CONTRACT_FIELD_INVALID', 'm1.registerIdentity', 'parkIds', { expected: 'non-empty unique Pxxx array' });
    }
    if (spec.active !== undefined) {
      const badActive = requireBoolean(spec, 'active', 'm1.registerIdentity');
      if (badActive) return badActive;
    }
    const parkIds = spec.parkIds.slice();
    const active = spec.active !== false;
    ctx.roles[openid] = { role: spec.role, parkIds, active, title: spec.title || '' };
    ctx.log({ action: 'registerIdentity', openid, role: spec.role, parkIds, active });
    return { ok: true, openid, role: spec.role, parkIds, active };
  }

  /** 服务端登记账号/设备作用域：支持一身份多账号设备绑定，端侧同步不允许客户端自报账户或设备 */
  function registerDeviceBinding(openid, spec) {
    if (!isNonEmptyString(openid) || !ctx.roles[openid]) return { ok: false, error: 'IDENTITY_DENIED' };
    if (!isPlainObject(spec)) return deny('CONTRACT_FIELD_REQUIRED', 'm1.registerDeviceBinding', 'spec');
    const list = Array.isArray(spec.accounts) ? spec.accounts : [spec];
    if (!list.length) return deny('CONTRACT_FIELD_INVALID', 'm1.registerDeviceBinding', 'accounts');
    for (const item of list) {
      const a = requireString(item, 'accountId', 'm1.registerDeviceBinding');
      if (a) return a;
      if (!isPlainObject(item) || !Array.isArray(item.deviceIds) || !item.deviceIds.length ||
          !item.deviceIds.every(d => isNonEmptyString(d))) {
        return deny('CONTRACT_FIELD_INVALID', 'm1.registerDeviceBinding', 'deviceIds', { expected: 'non-empty string array' });
      }
    }
    ctx.bindings[openid] = { accounts: list.map(a => ({ accountId: a.accountId, deviceIds: a.deviceIds.slice() })) };
    ctx.log({ action: 'registerDeviceBinding', openid, accountCount: list.length });
    return { ok: true, openid, accounts: clone(ctx.bindings[openid].accounts) };
  }

  /** 服务端统一解析园区上下文；忽略客户端自报 parkId，缺省空数组一律拒绝 */
  function scopedPark(openid, askedPark) {
    const m = ctx.roles[openid];
    if (!m || m.active !== true || !m.parkIds.length) return { ok: false, error: 'IDENTITY_DENIED' };
    if (askedPark !== undefined && askedPark !== null && askedPark !== '') {
      if (!isNonEmptyString(askedPark)) return deny('CONTRACT_FIELD_INVALID', 'm1.scopedPark', 'parkId');
      if (m.parkIds.indexOf(askedPark) < 0) return { ok: false, error: 'PARK_DENIED', parkId: askedPark };
      if (!ctx.parks[askedPark]) return { ok: false, error: 'PARK_NOT_PROVISIONED', parkId: askedPark };
      return { ok: true, openid, role: m.role, parkId: askedPark };
    }
    if (m.parkIds.length !== 1) return { ok: false, error: 'PARK_AMBIGUOUS', parkIds: m.parkIds.slice() };
    const pid = m.parkIds[0];
    if (!ctx.parks[pid]) return { ok: false, error: 'PARK_NOT_PROVISIONED', parkId: pid };
    return { ok: true, openid, role: m.role, parkId: pid };
  }

  function authorize(openid, askedPark, capability) {
    const sc = scopedPark(openid, askedPark);
    if (!sc.ok) return sc;
    const allow = CAPABILITIES[capability];
    if (!allow || allow.indexOf(sc.role) < 0) return { ok: false, error: 'CAPABILITY_DENIED', capability, role: sc.role, parkId: sc.parkId };
    return Object.assign(sc, { capability, at: now(), lease: ctx.currentLease(), __sealed: 'm1-auth' });
  }

  /** 仅服务端可信控制面专用上下文；用户业务上下文不得跳过写任期校验 */
  function authorizeControlPlane(openid, askedPark, capability) {
    const base = authorize(openid, askedPark, capability);
    if (!base.ok) return base;
    return Object.assign(base, { __controlPlane: true });
  }

  /**
   * 所有业务入口统一守卫：
   * 1) 校验上下文为服务端签发且未失败；2) 校验上下文能力与本操作所需能力一致（防低权上下文调高权操作）；
   * 3) 复验身份与园区归属；4) 只向 handler 传递服务端授权 parkId 并落审计日志。
   */
  function guard(authCtx, action, requiredCapability, handler, opts) {
    if (!authCtx || authCtx.ok === false) {
      return { ok: false, error: (authCtx && authCtx.error) || 'AUTH_CONTEXT_REQUIRED' };
    }
    if (authCtx.__sealed !== 'm1-auth') return { ok: false, error: 'AUTH_CONTEXT_REQUIRED' };
    if (authCtx.capability !== requiredCapability) {
      return { ok: false, error: 'CAPABILITY_MISMATCH', required: requiredCapability, got: authCtx.capability };
    }
    const recheck = authorize(authCtx.openid, authCtx.parkId, requiredCapability);
    if (!recheck.ok) return recheck;
    // 统一写权/任期校验：所有业务写入口默认强制当前任期，切主后旧任期上下文一律拒写（N06）
    // 仅服务端签发的控制面上下文（__controlPlane:true + 控制面动作白名单）可跳过写任期，身份与园区仍复验
    if (opts && opts.requireLease === false) {
      if (authCtx.__controlPlane !== true || CONTROL_PLANE_ACTIONS.indexOf(action) < 0) {
        return deny('TRUSTED_CONTROL_PLANE_REQUIRED', 'm1.guard', 'requireLease', { action });
      }
    } else {
      const lc = ctx.assertWriteLease(authCtx.lease);
      if (!lc.ok) return lc;
    }
    const pid = recheck.parkId;
    const ret = handler(pid, recheck);
    ctx.log({ action, parkId: pid, openid: recheck.openid, role: recheck.role,
      capability: recheck.capability, ok: !!ret.ok, error: ret.error || null });
    return ret;
  }

  function parkIdsOf(openid) {
    const m = ctx.roles[openid];
    return m && m.active !== false ? m.parkIds.slice() : [];
  }

  return { registerPark, registerIdentity, registerDeviceBinding, scopedPark, authorize, authorizeControlPlane, guard, parkIdsOf };
}

module.exports = { createAuth };
