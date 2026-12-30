/**
 * 模块5：任务调度与主备容灾
 * 按园区限流/队列隔离、唯一写权与旧主拒写、API/定时任务/消费者一致切换、错峰升级与回退、A主/B备。
 */
'use strict';
const { clone, assert, now } = require('./core.js');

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

  function submitLeased(authCtx, action, req, handler) {
    return auth.guard(authCtx, action, 'park_write', pid => {
      const ck = checkLease(req);
      if (!ck.ok) return ck;
      const site = ck.lease.site;
      const t = takeToken(site, pid, req.limit);
      if (!t.ok) return t;
      if (req.opId && ctx.ops['sched:' + req.opId]) {
        return Object.assign({ ok: true, idempotent: true }, ctx.ops['sched:' + req.opId]);
      }
      const ret = handler(pid, ck.lease);
      if (req.opId && ret.ok) ctx.ops['sched:' + req.opId] = clone(ret);
      ctx.log({ action, parkId: pid, site, epoch: ck.lease.epoch, ok: !!ret.ok, error: ret.error || null });
      return ret;
    });
  }

  function verifyIndependentSites() {
    const A = ctx.sites.A, B = ctx.sites.B;
    if (!A.envId || !B.envId || A.envId === B.envId) return { ok: false, error: 'SAME_ENV_NOT_INDEPENDENT' };
    if (A.faultDomain && B.faultDomain && A.faultDomain === B.faultDomain) return { ok: false, error: 'SAME_FAULT_DOMAIN' };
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
        const stale = (o.componentLeases || []).filter(l => l.site !== 'A' || l.epoch !== ctx.epoch);
        if (stale.length) return { ok: false, error: 'LEASE_INCONSISTENT', staleComponents: stale.map(x => x.component) };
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
    });
  }

  function failback(authCtx, reason, opts) {
    const o = opts || {};
    return auth.guard(authCtx, 'failback', 'route_admin', pid => {
      if (ctx.activeSite !== 'B' || ctx.sites.A.health !== 'healthy' || ctx.sites.B.health !== 'healthy') {
        return { ok: false, error: 'FAILBACK_BLOCKED' };
      }
      if (o.requireComponentLeases) {
        const stale = (o.componentLeases || []).filter(l => l.site !== 'B' || l.epoch !== ctx.epoch);
        if (stale.length) return { ok: false, error: 'LEASE_INCONSISTENT', staleComponents: stale.map(x => x.component) };
      }
      ctx.epoch += 1;
      ctx.activeSite = 'A';
      ctx.log({ action: 'failbackSwitch', parkId: pid, from: 'B', to: 'A', epoch: ctx.epoch, reason });
      return { ok: true, from: 'B', to: 'A', epoch: ctx.epoch };
    });
  }

  /** API/定时任务/消费者一致切换：所有组件须对齐同一 lease */
  function consistentSwitch(authCtx, componentLeases) {
    return auth.guard(authCtx, 'consistentSwitch', 'route_admin', pid => {
      const target = lease();
      const stale = componentLeases.filter(l => l.site !== target.site || l.epoch !== target.epoch);
      if (stale.length) return { ok: false, error: 'LEASE_INCONSISTENT',
        target, staleComponents: stale.map(x => x.component) };
      return { ok: true, parkId: pid, lease: target, components: componentLeases.map(x => x.component) };
    });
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
    });
  }

  /** 服务故障仅切服务；数据库故障走备份/恢复或离线待同步，不把服务切换当数据灾备 */
  function classifyFault(authCtx, faultType) {
    return auth.guard(authCtx, 'classifyFault', 'route_admin', pid => {
      if (faultType === 'SERVICE_DOWN') return { ok: true, parkId: pid, faultType, action: 'SERVICE_FAILOVER_TO_STANDBY', dataDr: false };
      if (faultType === 'DB_UNAVAILABLE') return { ok: true, parkId: pid, faultType, action: 'PARK_DEGRADE_READONLY_AND_OFFLINE_QUEUE_OR_BACKUP_RESTORE', dataDr: false, serviceFailoverWouldNotRecoverData: true };
      return { ok: true, parkId: pid, faultType, action: 'SHARED_INFRASTRUCTURE_ALERT_AND_PARK_RECOVERY', dataDr: false, notIsolated: true };
    });
  }

  return {
    RECOVERY_TARGETS, takeToken, enqueue, lease, checkLease, submitLeased,
    verifyIndependentSites, failover, failback, consistentSwitch, staggeredUpgrade, classifyFault,
  };
}

module.exports = { createScheduler, RECOVERY_TARGETS };
