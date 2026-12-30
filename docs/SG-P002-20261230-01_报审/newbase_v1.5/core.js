/**
 * V1.5 新基座 —— 共享上下文与通用原语
 * 仅用于独立开发分支的离线合成验证；不依赖也不修改 0.4.7.55 既有页面与云函数。
 * 复用既有业务概念：V3.0 五列、admin/leader/worker/dev 角色键、园区上下文、证据实存/统计派生。
 */
'use strict';
const crypto = require('crypto');

const V3_HEADER = ['建筑', '区域', '检查类别', '具体对象名称', '点位编号'];
const ROLES = {
  ADMIN: 'admin', LEADER: 'leader', WORKER: 'worker', DEV: 'dev',
  AREA_ADMIN: 'area_admin', SAFETY_OFFICER: 'safety_officer',
};
const CAPABILITIES = {
  park_read: [ROLES.ADMIN, ROLES.LEADER, ROLES.WORKER, ROLES.DEV, ROLES.AREA_ADMIN, ROLES.SAFETY_OFFICER],
  park_write: [ROLES.ADMIN, ROLES.LEADER, ROLES.WORKER, ROLES.DEV, ROLES.AREA_ADMIN, ROLES.SAFETY_OFFICER],
  point_import: [ROLES.ADMIN, ROLES.DEV],
  card_publish: [ROLES.ADMIN, ROLES.DEV],
  adjudicate: [ROLES.AREA_ADMIN],
  adjudicate_escalate: [ROLES.LEADER, ROLES.SAFETY_OFFICER],
  park_backup: [ROLES.ADMIN, ROLES.DEV],
  park_restore: [ROLES.ADMIN, ROLES.DEV],
  route_admin: [ROLES.ADMIN, ROLES.DEV],
};

const clone = x => JSON.parse(JSON.stringify(x));
const sha = o => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex').slice(0, 16);
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
let clock = 20261230150000;
const now = () => ++clock;

function createContext(name) {
  return {
    name: name || 'newbase-v1.5-offline',
    parks: {},          // parkId -> { code, name, group, mode, layout }
    roles: {},          // openid -> { role, parkIds[], active }
    bindings: {},       // openid -> { accountId, deviceIds[] }：服务端登记的账号/设备作用域
    data: {},           // parkId -> entity -> docs[]
    changelog: {},      // parkId -> [{ seq, entitySeq, parkId, entity, op, id, hash, restoreEpoch, at }]
    auditChangelog: {}, // parkId -> 仅审计留存的旧纪元日志，不作新纪元同步来源（N05）
    seq: {},            // parkId -> 全局单调递增变更序号
    entitySeq: {},      // parkId -> entity -> 实体内连续变更序号（连续确认协议）
    watermarks: {},     // parkId -> entity -> direction -> entitySeq
    deviceWatermarks: {}, // parkId -> entity -> direction -> account:device -> entitySeq
    watermarkEpoch: {}, // parkId -> 水位所属恢复纪元；与 restoreEpoch 不一致即旧水位失效
    restoreEpoch: {},   // parkId -> 恢复纪元（用于识别恢复后旧水位失效）
    conflicts: {},      // parkId -> [conflict]
    confirmed: {},      // parkId -> entity:id -> confirmed doc
    cards: {},          // cardKey -> version -> { items, publishedAt }
    subs: {},           // parkId -> cardKey -> version
    ops: {},            // opId -> result（跨切换幂等账本）
    decisions: {},      // parkId -> [decision]
    logs: [],
    epoch: 1,
    activeSite: 'A',
    sites: { A: { envId: 'env-primary-01', faultDomain: 'FD-A', health: 'healthy', dbAvailable: true },
             B: { envId: 'env-standby-01', faultDomain: 'FD-B', health: 'healthy', dbAvailable: true } },
    limits: {},         // site:parkId -> tokens
    queues: {},         // site:parkId -> tasks
    bundles: {},        // parkId -> backup bundle
    // 通用园区集合与变更日志原语
    coll(parkId, entity) {
      if (!this.data[parkId]) this.data[parkId] = {};
      if (!this.data[parkId][entity]) this.data[parkId][entity] = [];
      return this.data[parkId][entity];
    },
    docs(parkId, entity) { return this.coll(parkId, entity); },
    parkHash(parkId) {
      const out = {};
      Object.keys(this.data[parkId] || {}).sort().forEach(entity => {
        out[entity] = this.coll(parkId, entity)
          .slice().sort((a, b) => String(a.id).localeCompare(String(b.id)))
          .map(d => ({ id: d.id, hash: sha(d) }));
      });
      return sha(out);
    },
    appendChange(parkId, entity, op, id, doc) {
      const s = (this.seq[parkId] || 0) + 1;
      this.seq[parkId] = s;
      if (!this.entitySeq[parkId]) this.entitySeq[parkId] = {};
      const es = (this.entitySeq[parkId][entity] || 0) + 1;
      this.entitySeq[parkId][entity] = es;
      if (!this.changelog[parkId]) this.changelog[parkId] = [];
      const entry = { seq: s, entitySeq: es, parkId, entity, op, id, hash: sha(doc || { id }),
        restoreEpoch: this.restoreEpoch[parkId] || 0, at: now() };
      this.changelog[parkId].push(entry);
      return entry;
    },
    /** 统一写权/任期校验：API、定时任务、队列消费者与所有业务写入口共用 */
    currentLease() { return { site: this.activeSite, epoch: this.epoch }; },
    assertWriteLease(lease) {
      const cur = this.currentLease();
      if (!lease || lease.site !== cur.site || lease.epoch !== cur.epoch) {
        return { ok: false, error: 'STALE_WRITE_LEASE', current: cur, got: lease || null };
      }
      return { ok: true, lease: cur };
    },
    /** 按园区/动作/载荷/操作号构造幂等键；N03 全局唯一操作 ID 语义跨 namespace/动作一致 */
    idempotencyKey(namespace, parkId, action, payloadHash, opId) {
      return namespace + ':' + parkId + '|' + action + '|' + payloadHash + '|' + opId;
    },
    findOpIdConflict(namespace, opId, expectedKey) {
      const suffix = '|' + opId;
      const hits = Object.keys(this.ops).filter(k => k.slice(-suffix.length) === suffix);
      return hits.filter(k => k !== expectedKey);
    },
    log(entry) { this.logs.push(Object.assign({ at: now() }, entry)); return entry; },
  };
}

module.exports = { V3_HEADER, ROLES, CAPABILITIES, clone, sha, assert, now, createContext };
