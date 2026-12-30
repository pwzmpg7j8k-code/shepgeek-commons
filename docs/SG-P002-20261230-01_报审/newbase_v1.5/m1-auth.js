/**
 * 模块1：身份与园区权限
 * 服务端统一鉴权、园区上下文、默认拒绝；任何业务数据读写、导入导出、附件、任务都必须落在授权园区。
 */
'use strict';
const { ROLES, CAPABILITIES, clone, assert, now } = require('./core.js');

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
    if (!openid || !spec || !Object.values(ROLES).includes(spec.role)) {
      return { ok: false, error: 'INVALID_ROLE' };
    }
    const parkIds = Array.isArray(spec.parkIds) ? spec.parkIds.slice() : [];
    ctx.roles[openid] = { role: spec.role, parkIds, active: spec.active !== false, title: spec.title || '' };
    ctx.log({ action: 'registerIdentity', openid, role: spec.role, parkIds });
    return { ok: true, openid, role: spec.role, parkIds };
  }

  /** 服务端统一解析园区上下文；忽略客户端自报 parkId，缺省空数组一律拒绝 */
  function scopedPark(openid, askedPark) {
    const m = ctx.roles[openid];
    if (!m || m.active === false || !m.parkIds.length) return { ok: false, error: 'IDENTITY_DENIED' };
    if (askedPark !== undefined && askedPark !== null && askedPark !== '') {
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
    return Object.assign(sc, { capability, at: now(), __sealed: 'm1-auth' });
  }

  /**
   * 所有业务入口统一守卫：
   * 1) 校验上下文为服务端签发且未失败；2) 校验上下文能力与本操作所需能力一致（防低权上下文调高权操作）；
   * 3) 复验身份与园区归属；4) 只向 handler 传递服务端授权 parkId 并落审计日志。
   */
  function guard(authCtx, action, requiredCapability, handler) {
    if (!authCtx || authCtx.ok === false) {
      return { ok: false, error: (authCtx && authCtx.error) || 'AUTH_CONTEXT_REQUIRED' };
    }
    if (authCtx.__sealed !== 'm1-auth') return { ok: false, error: 'AUTH_CONTEXT_REQUIRED' };
    if (authCtx.capability !== requiredCapability) {
      return { ok: false, error: 'CAPABILITY_MISMATCH', required: requiredCapability, got: authCtx.capability };
    }
    const recheck = authorize(authCtx.openid, authCtx.parkId, requiredCapability);
    if (!recheck.ok) return recheck;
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

  return { registerPark, registerIdentity, scopedPark, authorize, guard, parkIdsOf };
}

module.exports = { createAuth };
