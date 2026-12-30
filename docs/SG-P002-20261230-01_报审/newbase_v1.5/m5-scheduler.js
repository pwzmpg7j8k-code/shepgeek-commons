/**
 * 模块5：任务调度与主备容灾
 * 按园区限流/队列隔离、唯一写权与旧主拒写、API/定时任务/消费者一致切换、错峰升级与回退、A主/B备。
 */
'use strict';
const { clone, sha, assert, now } = require('./core.js');
const C = require('./contract.js');

const REQUIRED_COMPONENTS = ['api', 'timer', 'consumer'];

/** 三组件齐全、无重复且同站点同任期；缺省/空数组/字段缺失一律拒绝 */
function assertComponentSet(componentLeases, target) {
  if (!Array.isArray(componentLeases) || componentLeases.length < REQUIRED_COMPONENTS.length) {
    return { ok: false, error: 'COMPONENT_SET_INCOMPLETE', required: REQUIRED_COMPONENTS.slice() };
  }
  for (let i = 0; i < componentLeases.length; i++) {
    const l = componentLeases[i];
    if (!C.isPlainObject(l) || !C.isNonEmptyString(l.component)) {
      return C.deny('CONTRACT_FIELD_REQUIRED', 'm5.componentLeases', 'component');
    }
  }
  const names = componentLeases.map(x => x.component);
  const missing = REQUIRED_COMPONENTS.filter(c => names.indexOf(c) < 0);
  if (missing.length || new Set(names).size !== names.length) {
    return { ok: false, error: 'COMPONENT_SET_INCOMPLETE', required: REQUIRED_COMPONENTS.slice(), missing };
  }
  const stale = componentLeases.filter(l => l.site !== target.site || l.epoch !== target.epoch);
  if (stale.length) return { ok: false, error: 'LEASE_INCONSISTENT',
    target, staleComponents: stale.map(x => x.component) };
  return { ok: true, components: names };
}

const RECOVERY_TARGETS = {
  coldTakeoverMin: 30, warmTakeoverMin: 5, rpoMaxMin: 60,
  status: 'PROVISIONAL_ACCEPTANCE_TARGET_NOT_SLA',
  cloudVerified: false,
};

function createScheduler(ctx, auth) {
  const bucketKey = (site, pid) => site + ':' + pid + ':tokens';
  const queueKey = (site, pid) => site + ':' + pid + ':queue';

  function takeToken(site, pid, limit) {
    const cap = limit || 60;
    const k = bucketKey(site, pid);
    ctx.limits[k] = (ctx.limits[k] || 0) + 1;
    if (ctx.limits[k] > cap) return { ok: false, error: 'PARK_RATE_LIMITED', parkId: pid, site };
    return { ok: true, remaining: cap - ctx.limits[k] };
  }

  function enqueue(site, pid, task, maxQueue) {
    const k = queueKey(site, pid);
    ctx.queues[k] = ctx.queues[k] || [];
    if (ctx.queues[k].length >= (maxQueue || 200)) return { ok: false, error: 'PARK_QUEUE_SATURATED', parkId: pid, site };
    ctx.queues[k].push(clone(task));
    return { ok: true, parkId: pid, site, depth: ctx.queues[k].length };
  }

  function lease() { return { site: ctx.activeSite, epoch: ctx.epoch }; }

  /** 唯一写权校验：API/定时任务/消费者共用同一 lease */
  function checkLease(req) {
    if (!req || req.site !== ctx.activeSite || req.epoch !== ctx.epoch) {
      return { ok: false, error: 'STALE_WRITE_LEASE', current: lease(), got: req || null };
    }
    return { ok: true, lease: lease() };
  }

  /** 写权与幂等：先校验请求任期与必填安全字段，再按园区/动作/载荷绑定幂等键，禁止跨园混用 opId（N03/N06） */
  function submitLeased(authCtx, action, req, handler) {
    if (!authCtx || authCtx.ok === false) return authCtx || { ok: false, error: 'AUTH_CONTEXT_REQUIRED' };
    const ck0 = checkLease(req);
    if (!ck0.ok) return ck0;
    const badOp = C.requireString(req, 'opId', 'm5.submitLeased');
    if (badOp) return badOp;
    if (!C.isPlainObject(req.payload)) {
      return C.deny('CONTRACT_FIELD_REQUIRED', 'm5.submitLeased', 'payload', { expected: 'plain-object' });
    }
    // 由服务端重新签发当前任期授权上下文，保证所有入口统一 guard 任期校验不被绕过
    const fresh = auth.authorize(authCtx.openid, authCtx.parkId, 'park_write');
    if (!fresh.ok) return fresh;
    return auth.guard(fresh, action, 'park_write', pid => {
      const ck = checkLease(req);
      if (!ck.ok) return ck;
      const site = ck.lease.site;
      const t = takeToken(site, pid, req.limit);
      if (!t.ok) return t;
      const payloadHash = sha(req.payload || {});
      if (req.opId) {
        const key = ctx.idempotencyKey('sched', pid, action, payloadHash, req.opId);
        const conflicts = ctx.findOpIdConflict('sched', req.opId, key);
        if (conflicts.length) return { ok: false, error: 'IDEMPOTENCY_KEY_CONFLICT', opId: req.opId, scope: { parkId: pid, action } };
        if (ctx.ops[key]) return Object.assign({ ok: true, idempotent: true }, ctx.ops[key].result);
      }
      const ret = handler(pid, ck.lease);
      if (req.opId && ret.ok) {
        const key = ctx.idempotencyKey('sched', pid, action, payloadHash, req.opId);
        ctx.ops[key] = { parkId: pid, action, payloadHash, result: clone(ret) };
      }
      ctx.log({ action, parkId: pid, site, epoch: ck.lease.epoch, ok: !!ret.ok, error: ret.error || null });
      return ret;
    });
  }

  function verifyIndependentSites() {
    const A = ctx.sites.A, B = ctx.sites.B;
    if (!C.isNonEmptyString(A.envId) || !C.isNonEmptyString(B.envId) || A.envId === B.envId) {
      return { ok: false, error: 'SAME_ENV_NOT_INDEPENDENT' };
    }
    if (!C.isNonEmptyString(A.faultDomain) || !C.isNonEmptyString(B.faultDomain)) {
      return C.deny('CONTRACT_FIELD_REQUIRED', 'm5.verifyIndependentSites', 'faultDomain');
    }
    if (A.faultDomain === B.faultDomain) return { ok: false, error: 'SAME_FAULT_DOMAIN' };
    return { ok: true, envA: A.envId, envB: B.envId };
  }

  /** 切换：单调递增 epoch，建立唯一写权，并按园区交接旧主待处理任务 */
  function failover(authCtx, reason, opts) {
    const o = opts || {};
    return auth.guard(authCtx, 'failover', 'route_admin', pid => {
      const ind = verifyIndependentSites();
      if (!ind.ok) return ind;
      if (ctx.activeSite !== 'A' || ctx.sites.A.health === 'healthy') return { ok: false, error: 'FAILOVER_NOT_NEEDED' };
      if (o.requireComponentLeases) {
        const check = assertComponentSet(o.componentLeases, { site: 'A', epoch: ctx.epoch });
        if (!check.ok) return check;
      }
      ctx.epoch += 1;
      ctx.activeSite = 'B';
      let handed = 0;
      Object.keys(ctx.queues).filter(k => k.indexOf('A:') === 0 && k.indexOf(':queue') > 0).forEach(k => {
        const park = k.split(':')[1];
        const q = ctx.queues[k];
        ctx.queues[k] = [];
        const dest = queueKey('B', park);
        ctx.queues[dest] = ctx.queues[dest] || [];
        q.forEach(t => { ctx.queues[dest].push(clone(t)); handed++; });
      });
      ctx.log({ action: 'failoverSwitch', parkId: pid, from: 'A', to: 'B', epoch: ctx.epoch, reason, handed });
      return { ok: true, from: 'A', to: 'B', epoch: ctx.epoch, handedTasks: handed };
    }, { requireLease: false });
  }

  function failback(authCtx, reason, opts) {
    const o = opts || {};
    return auth.guard(authCtx, 'failback', 'route_admin', pid => {
      if (ctx.activeSite !== 'B' || ctx.sites.A.health !== 'healthy' || ctx.sites.B.health !== 'healthy') {
        return { ok: false, error: 'FAILBACK_BLOCKED' };
      }
      if (o.requireComponentLeases) {
        const check = assertComponentSet(o.componentLeases, { site: 'B', epoch: ctx.epoch });
        if (!check.ok) return check;
      }
      ctx.epoch += 1;
      ctx.activeSite = 'A';
      ctx.log({ action: 'failbackSwitch', parkId: pid, from: 'B', to: 'A', epoch: ctx.epoch, reason });
      return { ok: true, from: 'B', to: 'A', epoch: ctx.epoch };
    }, { requireLease: false });
  }

  /** API/定时任务/队列消费者一致切换：三组件必须齐全、无重复且同任期，缺任一拒绝（N08） */
  function consistentSwitch(authCtx, componentLeases) {
    return auth.guard(authCtx, 'consistentSwitch', 'route_admin', pid => {
      const check = assertComponentSet(componentLeases, lease());
      if (!check.ok) return check;
      return { ok: true, parkId: pid, lease: lease(), components: check.components };
    }, { requireLease: false });
  }

  /** 错峰升级与回退：按组依次升级，失败组退回上一基座版本，其他组不受影响 */
  function staggeredUpgrade(authCtx, groups, opts) {
    const o = opts || {};
    return auth.guard(authCtx, 'staggeredUpgrade', 'route_admin', () => {
      const result = [];
      for (let i = 0; i < groups.length; i++) {
        const g = groups[i];
        if (!ctx.parks[g.parkId]) return { ok: false, error: 'PARK_NOT_PROVISIONED', parkId: g.parkId };
        const prev = ctx.parks[g.parkId].baseVersion || 'v1';
        if (o.failGroup === g.group) {
          ctx.parks[g.parkId].baseVersion = prev; // 失败即回退，不改数据
          result.push({ group: g.group, parkId: g.parkId, status: 'ROLLED_BACK', from: prev, to: prev });
          ctx.log({ action: 'staggeredRollback', parkId: g.parkId, group: g.group, baseVersion: prev });
        } else {
          ctx.parks[g.parkId].baseVersion = o.targetVersion || 'v2';
          result.push({ group: g.group, parkId: g.parkId, status: 'UPGRADED', from: prev, to: ctx.parks[g.parkId].baseVersion });
          ctx.log({ action: 'staggeredUpgrade', parkId: g.parkId, group: g.group, baseVersion: ctx.parks[g.parkId].baseVersion });
        }
      }
      return { ok: true, groups: result };
    }, { requireLease: false });
  }

  /** 服务故障仅切服务；数据库故障走备份/恢复或离线待同步，不把服务切换当数据灾备 */
  function classifyFault(authCtx, faultType) {
    return auth.guard(authCtx, 'classifyFault', 'route_admin', pid => {
      if (faultType === 'SERVICE_DOWN') return { ok: true, parkId: pid, faultType, action: 'SERVICE_FAILOVER_TO_STANDBY', dataDr: false };
      if (faultType === 'DB_UNAVAILABLE') return { ok: true, parkId: pid, faultType, action: 'PARK_DEGRADE_READONLY_AND_OFFLINE_QUEUE_OR_BACKUP_RESTORE', dataDr: false, serviceFailoverWouldNotRecoverData: true };
      return { ok: true, parkId: pid, faultType, action: 'SHARED_INFRASTRUCTURE_ALERT_AND_PARK_RECOVERY', dataDr: false, notIsolated: true };
    }, { requireLease: false });
  }

  return {
    RECOVERY_TARGETS, REQUIRED_COMPONENTS, takeToken, enqueue, lease, checkLease, submitLeased,
    verifyIndependentSites, failover, failback, consistentSwitch, staggeredUpgrade, classifyFault,
  };
}

module.exports = { createScheduler, RECOVERY_TARGETS, REQUIRED_COMPONENTS };
