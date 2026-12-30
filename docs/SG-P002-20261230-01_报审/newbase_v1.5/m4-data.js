/**
 * 模块4：数据存储、同步与独立备份
 * 园区分域、事务式/可回滚导入、独立同步水位、离线唯一记录ID、
 * 同ID同内容幂等/异内容保留冲突并进入待裁定、未裁定不得销项、单园区恢复不影响他园。
 */
'use strict';
const { clone, sha, assert, now } = require('./core.js');
const C = require('./contract.js');

function createData(ctx, auth) {
  const keyOf = (entity, id) => entity + ':' + id;
  const confKey = (parkId, entity, id) => parkId + '|' + entity + '|' + id;

  function idempotentScope(namespace, action, opId, parkId, payloadHash) {
    const key = ctx.idempotencyKey(namespace, parkId, action, payloadHash, opId);
    const conflicts = ctx.findOpIdConflict(namespace, opId, key);
    return { key, conflict: conflicts.length > 0 };
  }
  function idempotentGet(namespace, action, opId, parkId, payloadHash) {
    const sc = idempotentScope(namespace, action, opId, parkId, payloadHash);
    if (sc.conflict) return { conflict: true };
    const hit = ctx.ops[sc.key];
    if (!hit) return null;
    assert(hit.parkId === parkId && hit.action === action && hit.payloadHash === payloadHash,
      'OP_ID_REUSED_WITH_DIFFERENT_CONTENT');
    return hit.result;
  }
  function idempotentPut(namespace, action, opId, parkId, payloadHash, result) {
    const key = ctx.idempotencyKey(namespace, parkId, action, payloadHash, opId);
    ctx.ops[key] = { parkId, action, payloadHash, result: clone(result) };
  }

  /** 事务式或可回滚导入：安全关键字段强制必填，任一行非法则整批回滚文档、全局/实体序号与变更日志，不留脏状态（N07） */
  function importTransactional(authCtx, entity, docs, opId) {
    const badEntity = C.checkEntityDirection(entity, 'up', 'm4.importTransactional');
    if (!badEntity.ok) return badEntity;
    const badOp = C.requireString({ opId }, 'opId', 'm4.importTransactional');
    if (badOp) return badOp;
    return auth.guard(authCtx, 'importTransactional', 'point_import', pid => {
      if (!Array.isArray(docs) || !docs.length) return { ok: false, error: 'EMPTY_IMPORT' };
      const hash = sha(docs);
      const hit = idempotentGet('data', 'importTransactional', opId, pid, hash);
      if (hit && hit.conflict) return { ok: false, error: 'IDEMPOTENCY_KEY_CONFLICT', opId };
      if (hit) return Object.assign({ idempotent: true }, hit);
      const hadColl = !!(ctx.data[pid] && ctx.data[pid][entity]);
      const hadSeq = ctx.seq[pid] !== undefined;
      const hadEntitySeq = !!(ctx.entitySeq[pid] && ctx.entitySeq[pid][entity] !== undefined);
      const hadLog = !!ctx.changelog[pid];
      const col = ctx.coll(pid, entity);
      const snap = col.slice();
      const seqBefore = ctx.seq[pid];
      const entitySeqBefore = ctx.entitySeq[pid] && ctx.entitySeq[pid][entity];
      const logBefore = (ctx.changelog[pid] || []).slice();
      const rollback = () => {
        if (!hadColl) {
          delete ctx.data[pid][entity];
          if (ctx.data[pid] && !Object.keys(ctx.data[pid]).length) delete ctx.data[pid];
        } else ctx.data[pid][entity] = snap;
        if (hadSeq) ctx.seq[pid] = seqBefore; else delete ctx.seq[pid];
        if (hadEntitySeq) ctx.entitySeq[pid][entity] = entitySeqBefore;
        else if (ctx.entitySeq[pid]) delete ctx.entitySeq[pid][entity];
        if (hadLog) ctx.changelog[pid] = logBefore; else delete ctx.changelog[pid];
      };
      const seen = col.map(d => d.id);
      const batch = [];
      for (let i = 0; i < docs.length; i++) {
        const d = docs[i];
        if (!d || !d.id || d.parkId !== pid) {
          rollback();
          return { ok: false, error: 'IMPORT_ROLLED_BACK', line: i, reason: 'INVALID_DOC_OR_PARK' };
        }
        if (seen.indexOf(d.id) >= 0) {
          rollback();
          return { ok: false, error: 'IMPORT_ROLLED_BACK', line: i, reason: 'DUPLICATE_ID' };
        }
        seen.push(d.id);
        batch.push(clone(d));
      }
      batch.forEach(d => { col.push(d); ctx.appendChange(pid, entity, 'add', d.id, d); });
      const result = { ok: true, parkId: pid, entity, inserted: batch.length, ids: batch.map(d => d.id) };
      idempotentPut('data', 'importTransactional', opId, pid, hash, result);
      return result;
    });
  }

  /** 离线唯一记录ID提交：安全关键字段强制必填；同ID同内容幂等；同ID异内容保留双方进入待裁定 */
  function submitRecord(authCtx, entity, doc, opId) {
    const badEntity = C.checkEntityDirection(entity, 'up', 'm4.submitRecord');
    if (!badEntity.ok) return badEntity;
    const badOp = C.requireString({ opId }, 'opId', 'm4.submitRecord');
    if (badOp) return badOp;
    const badDoc = C.requireObject(doc, 'm4.submitRecord.doc');
    if (badDoc) return badDoc;
    const badId = C.requireString(doc, 'id', 'm4.submitRecord.doc');
    if (badId) return badId;
    return auth.guard(authCtx, 'submitRecord', 'park_write', pid => {
      if (doc.parkId !== pid) return { ok: false, error: 'INVALID_DOC_OR_PARK' };
      const hash = sha(doc);
      const hit = idempotentGet('data', 'submitRecord', opId, pid, hash);
      if (hit && hit.conflict) return { ok: false, error: 'IDEMPOTENCY_KEY_CONFLICT', opId };
      if (hit) return Object.assign({ idempotent: true }, hit);
      const ck = confKey(pid, entity, doc.id);
      const existing = ctx.confirmed[ck];
      if (existing && sha(existing) === hash) {
        const result = { ok: true, parkId: pid, entity, id: doc.id, idempotent: true, status: 'confirmed' };
        idempotentPut('data', 'submitRecord', opId, pid, hash, result);
        return result;
      }
      if (existing && sha(existing) !== hash) {
        const dupConflict = pendingConflicts(pid, doc.id).find(c => c.incomingHash === hash && c.originalHash === sha(existing));
        if (dupConflict) {
          const result = { ok: false, error: 'CONFLICT_PENDING', conflictId: dupConflict.id,
            originalHash: dupConflict.originalHash, incomingHash: dupConflict.incomingHash, originalKept: true, idempotent: true };
          idempotentPut('data', 'submitRecord', opId, pid, hash, result);
          return result;
        }
        const cid = 'CF-' + pid + '-' + String((ctx.conflicts[pid] || []).length + 1).padStart(4, '0');
        const conflict = {
          id: cid, parkId: pid, entity, recordId: doc.id, status: 'pending',
          original: clone(existing), incoming: clone(doc),
          originalHash: sha(existing), incomingHash: hash,
          majorHazard: !!(doc.majorHazard || existing.majorHazard),
          signedOrAccepted: !!(doc.signedOrAccepted || existing.signedOrAccepted),
          conflictOfInterest: authCtx.openid === existing.by,
          submittedBy: authCtx.openid, at: now(),
        };
        if (!ctx.conflicts[pid]) ctx.conflicts[pid] = [];
        ctx.conflicts[pid].push(conflict);
        ctx.appendChange(pid, entity, 'conflict', doc.id, conflict);
        ctx.log({ action: 'conflictRegistered', parkId: pid, conflictId: cid, recordId: doc.id });
        const result = { ok: false, error: 'CONFLICT_PENDING', conflictId: cid,
          originalHash: conflict.originalHash, incomingHash: conflict.incomingHash, originalKept: true };
        idempotentPut('data', 'submitRecord', opId, pid, hash, result);
        return result;
      }
      // 首次确认
      ctx.confirmed[ck] = clone(doc);
      const col = ctx.coll(pid, entity);
      const idx = col.findIndex(x => x.id === doc.id);
      if (idx < 0) col.push(clone(doc)); else col[idx] = clone(doc);
      ctx.appendChange(pid, entity, 'add', doc.id, doc);
      const result = { ok: true, parkId: pid, entity, id: doc.id, status: 'confirmed' };
      idempotentPut('data', 'submitRecord', opId, pid, hash, result);
      return result;
    });
  }

  function pendingConflicts(parkId, recordId) {
    return (ctx.conflicts[parkId] || []).filter(c => c.status === 'pending' && (!recordId || c.recordId === recordId));
  }

  /** 未裁定版本不得作为正式整改完成/复检通过/销项/关闭隐患依据 */
  function blockIfUnresolved(parkId, recordId, action) {
    const list = pendingConflicts(parkId, recordId);
    if (list.length) return { ok: false, error: 'UNRESOLVED_CONFLICT_BLOCKS_ACTION',
      action, recordId, conflictIds: list.map(c => c.id), riskNotice: '新增风险信息仍应显著提示，原已确认历史继续可追溯' };
    return { ok: true, action, recordId };
  }

  /** 裁定：默认园区域管理员；重大隐患/已签发已验收/利益冲突须由园区负责人或授权安全管理人员复核 */
  function adjudicate(authCtx, conflictId, decision, opts) {
    const o = opts || {};
    const badCid = C.requireString({ conflictId }, 'conflictId', 'm4.adjudicate');
    if (badCid) return badCid;
    const badReason = C.requireString(o, 'reason', 'm4.adjudicate.opts');
    if (badReason) return badReason;
    const c = (ctx.conflicts[authCtx.parkId] || []).find(x => x.id === conflictId);
    if (!c) return { ok: false, error: 'CONFLICT_NOT_FOUND' };
    if (c.status !== 'pending') return { ok: false, error: 'CONFLICT_ALREADY_RESOLVED' };
    // 裁定人与提交人或原记录责任人重合 → 持久化利益冲突标记，升级至独立复核
    if (c.submittedBy === authCtx.openid || c.original.by === authCtx.openid) c.conflictOfInterest = true;
    const escalated = c.majorHazard || c.signedOrAccepted || c.conflictOfInterest === true;
    const required = escalated ? 'adjudicate_escalate' : 'adjudicate';
    return auth.guard(authCtx, 'adjudicate', required, pid => {
      let resultDoc, outcome;
      if (decision === 'keep_original') { resultDoc = clone(c.original); outcome = 'keep_original'; }
      else if (decision === 'accept_new') { resultDoc = clone(c.incoming); outcome = 'accept_new'; }
      else if (decision === 'merge') {
        if (!o.mergedDoc || o.mergedDoc.id !== c.recordId || o.mergedDoc.parkId !== pid) return { ok: false, error: 'INVALID_MERGED_DOC' };
        resultDoc = clone(o.mergedDoc); outcome = 'merge_new_version';
      } else return { ok: false, error: 'INVALID_DECISION' };
      c.status = 'resolved';
      c.resolvedAt = now();
      const ck = confKey(pid, c.entity, c.recordId);
      ctx.confirmed[ck] = clone(resultDoc);
      const col = ctx.coll(pid, c.entity);
      const idx = col.findIndex(x => x.id === c.recordId);
      if (idx < 0) col.push(clone(resultDoc)); else col[idx] = clone(resultDoc);
      ctx.appendChange(pid, c.entity, 'adjudicated', c.recordId, resultDoc);
      if (!ctx.decisions[pid]) ctx.decisions[pid] = [];
      const entry = {
        conflictId, parkId: pid, adjudicator: authCtx.openid, role: authCtx.role,
        at: now(), reason: o.reason, escalated, outcome,
        originalHash: c.originalHash, incomingHash: c.incomingHash, resultHash: sha(resultDoc),
        evidenceRetained: true,
      };
      ctx.decisions[pid].push(entry);
      ctx.log({ action: 'adjudicated', parkId: pid, conflictId, outcome, adjudicator: authCtx.openid, escalated });
      return { ok: true, decision: entry };
    });
  }

  /** 水位键：服务端 parkId+entity+direction；端侧另按账号/设备隔离 */
  function watermarkKey(parkId, entity, direction, accountId, deviceId) {
    const base = parkId + '|' + entity + '|' + direction;
    return accountId && deviceId ? base + '|' + accountId + ':' + deviceId : base;
  }
  /** 恢复纪元与账号/设备水位统一：纪元变化后所有旧水位（含 deviceWatermarks）失效并需重同步（N05） */
  function ensureWatermarkEpoch(parkId) {
    const epoch = ctx.restoreEpoch[parkId] || 0;
    if (ctx.watermarkEpoch[parkId] !== epoch) {
      ctx.watermarkEpoch[parkId] = epoch;
      ctx.watermarks[parkId] = {};
      ctx.deviceWatermarks[parkId] = {};
      return true;
    }
    return false;
  }
  function setWatermark(parkId, entity, direction, seq, accountId, deviceId) {
    ensureWatermarkEpoch(parkId);
    if (accountId && deviceId) {
      if (!ctx.deviceWatermarks[parkId]) ctx.deviceWatermarks[parkId] = {};
      const e = ctx.deviceWatermarks[parkId][entity] || (ctx.deviceWatermarks[parkId][entity] = {});
      const d = e[direction] || (e[direction] = {});
      d[accountId + ':' + deviceId] = seq;
    } else {
      if (!ctx.watermarks[parkId]) ctx.watermarks[parkId] = {};
      const e = ctx.watermarks[parkId][entity] || (ctx.watermarks[parkId][entity] = {});
      e[direction] = seq;
    }
  }
  function watermarkOf(parkId, entity, direction, accountId, deviceId) {
    ensureWatermarkEpoch(parkId);
    if (accountId && deviceId) {
      const d = ctx.deviceWatermarks[parkId] && ctx.deviceWatermarks[parkId][entity] && ctx.deviceWatermarks[parkId][entity][direction];
      return (d && d[accountId + ':' + deviceId]) || 0;
    }
    const e = ctx.watermarks[parkId] && ctx.watermarks[parkId][entity];
    return (e && e[direction]) || 0;
  }
  /** 实体内连续变更序号：全局 seq 用于审计，实体序号用于连续确认，避免多实体交织误报缺口（N01） */
  const entityOrder = e => (e.entitySeq !== undefined ? e.entitySeq : e.seq);
  /** 恢复纪元强制校验：缺/旧纪元一律拒绝，不允许旧请求自动补成当前 */
  function assertRestoreEpoch(parkId, o) {
    return C.checkRestoreEpoch(o, ctx, parkId, 'm4.sync');
  }
  /** 提取幂等账本中属于指定园区的键 */
  function opsKeysOfPark(parkId) {
    return Object.keys(ctx.ops).filter(k => {
      const idx = k.indexOf(':');
      return idx >= 0 && k.slice(idx + 1).indexOf(parkId + '|') === 0;
    });
  }

  /** 下拉：安全输入契约强制校验；仅连续批次全部持久写入或冲突已可靠登记后推进水位；分页中断保留最后确认值；旧纪元日志不作同步来源（N05） */
  function pull(authCtx, entity, direction, opts) {
    const o = opts || {};
    return auth.guard(authCtx, 'pull', 'park_read', (pid, recheck) => {
      const ep = assertRestoreEpoch(pid, o);
      if (!ep.ok) return ep;
      const ed = C.checkEntityDirection(entity, direction, 'm4.pull');
      if (!ed.ok) return ed;
      const sc = C.validateSyncOpts(o, ctx, pid, recheck, 'm4.pull');
      if (!sc.ok) return sc;
      const wm = watermarkOf(pid, entity, direction, o.accountId, o.deviceId);
      const log = (ctx.changelog[pid] || [])
        .filter(e => e.entity === entity && (e.restoreEpoch === undefined || e.restoreEpoch === ep.epoch)
          && entityOrder(e) > wm)
        .sort((a, b) => entityOrder(a) - entityOrder(b));
      const ops = [];
      let cursor = wm;
      for (let i = 0; i < log.length; i++) {
        const e = log[i];
        const ord = entityOrder(e);
        if (ord !== cursor + 1) {
          setWatermark(pid, entity, direction, cursor, o.accountId, o.deviceId);
          return { ok: false, error: 'WATERMARK_GAP', expected: cursor + 1, got: ord,
            watermark: cursor, ops, note: '遇缺口停止推进，等待补齐' };
        }
        if (o.interruptAfter !== undefined && ops.length >= o.interruptAfter) {
          setWatermark(pid, entity, direction, cursor, o.accountId, o.deviceId);
          return { ok: false, error: 'PAGINATION_INTERRUPTED', watermark: cursor, ops,
            note: '分页中断保留最后确认值，重试不丢不重' };
        }
        ops.push(clone(e));
        cursor = ord;
      }
      setWatermark(pid, entity, direction, cursor, o.accountId, o.deviceId);
      return { ok: true, parkId: pid, entity, direction, watermark: cursor, ops, restoreEpoch: ep.epoch,
        key: watermarkKey(pid, entity, direction, o.accountId, o.deviceId) };
    });
  }

  /**
   * 上推：安全输入契约强制校验（缺/非法/旧纪元/错误作用域一律零写入零推进）；
   * 按账号/设备/园区/实体/方向/恢复纪元仅连续且持久确认才推进水位（N01 补强）。
   * 缺口/乱序/旧纪元一律停止、不跳号；错误后重试从断点续传，既无丢失也无重复确认。
   * 已可靠登记冲突可结束传输但仍保留业务待裁定状态。
   */
  function push(authCtx, entity, direction, ops, opts) {
    const o = opts || {};
    if (!Array.isArray(ops)) return C.deny('CONTRACT_FIELD_REQUIRED', 'm4.push', 'ops', { expected: 'array' });
    return auth.guard(authCtx, 'push', 'park_write', (pid, recheck) => {
      const ep = assertRestoreEpoch(pid, o);
      if (!ep.ok) return ep;
      const ed = C.checkEntityDirection(entity, direction, 'm4.push');
      if (!ed.ok) return ed;
      const sc = C.validateSyncOpts(o, ctx, pid, recheck, 'm4.push');
      if (!sc.ok) return sc;
      if (o.skipConflicted !== undefined && !C.isBoolean(o.skipConflicted)) {
        return C.deny('CONTRACT_FIELD_INVALID', 'm4.push', 'skipConflicted', { expected: 'boolean' });
      }
      // 整批输入契约预校验：任一必填字段缺失/类型非法/旧纪元/伪造作用域，整批拒绝、零写入零水位推进
      for (let i = 0; i < ops.length; i++) {
        const bad = C.validateOpContract(ops[i], ctx, pid, ep.epoch, 'm4.push');
        if (!bad.ok) return Object.assign({ stoppedAt: i, watermark: watermarkOf(pid, entity, direction, o.accountId, o.deviceId), confirmed: 0 }, bad);
      }
      let confirmed = 0, conflicted = 0;
      for (let i = 0; i < ops.length; i++) {
        const op = ops[i];
        const cur = watermarkOf(pid, entity, direction, o.accountId, o.deviceId);
        const expected = cur + 1;
        if (op.localSeq !== expected) {
          return { ok: false,
            error: op.localSeq > expected ? 'UPLOAD_WATERMARK_GAP' : 'UPLOAD_WATERMARK_OUT_OF_ORDER',
            expected, got: op.localSeq, watermark: cur, stoppedAt: i, confirmed,
            note: '仅连续且持久确认才推进水位，缺口/乱序停止不跳号' };
        }
        const r = submitRecord(authCtx, entity, op.doc, op.opId);
        if (r.ok) { confirmed++; setWatermark(pid, entity, direction, expected, o.accountId, o.deviceId); }
        else if (r.error === 'CONFLICT_PENDING') {
          conflicted++;
          // skipConflicted 仅在冲突已可靠登记在待裁定账本后才允许推进，默认停止
          const registered = pendingConflicts(pid, op.doc.id).some(c => c.id === r.conflictId);
          if (o.skipConflicted !== true || !registered) {
            return { ok: false, error: 'PUSH_STOPPED_AT_CONFLICT', stoppedAt: i,
              conflictId: r.conflictId, confirmed, watermark: cur };
          }
          setWatermark(pid, entity, direction, expected, o.accountId, o.deviceId);
        } else return { ok: false, error: 'PUSH_STOPPED', stoppedAt: i, reason: r.error,
          confirmed, watermark: cur };
      }
      return { ok: true, parkId: pid, entity, direction, confirmed, conflicted,
        watermark: watermarkOf(pid, entity, direction, o.accountId, o.deviceId), restoreEpoch: ep.epoch,
        transportDone: true, stillPendingConflicts: pendingConflicts(pid).length };
    });
  }

  /** 单园区备份：只含目标园区文档、配置、卡订阅与水位；内容哈希＋整包哈希＋服务端登记三重可信来源 */
  function backupPark(authCtx, parkId) {
    return auth.guard(authCtx, 'backupPark', 'park_backup', pid => {
      if (parkId !== pid) return { ok: false, error: 'PARK_DENIED' };
      const data = {};
      Object.keys(ctx.data[pid] || {}).forEach(entity => { data[entity] = clone(ctx.coll(pid, entity)); });
      const ops = opsKeysOfPark(pid).reduce((acc, k) => (acc[k] = clone(ctx.ops[k]), acc), {});
      const bundle = {
        schema: 'park-backup-v1', parkId: pid, epoch: ctx.epoch,
        restoreEpoch: ctx.restoreEpoch[pid] || 0, seq: ctx.seq[pid] || 0,
        dataHash: sha(data),
        data, park: clone(ctx.parks[pid]), subs: clone(ctx.subs[pid] || {}),
        conflicts: clone(ctx.conflicts[pid] || []),
        confirmed: Object.keys(ctx.confirmed).filter(k => k.indexOf(pid + '|') === 0)
          .reduce((acc, k) => (acc[k] = clone(ctx.confirmed[k]), acc), {}),
        decisions: clone(ctx.decisions[pid] || []),
        watermarks: clone(ctx.watermarks[pid] || {}),
        deviceWatermarks: clone(ctx.deviceWatermarks[pid] || {}),
        entitySeq: clone(ctx.entitySeq[pid] || {}),
        changelog: clone(ctx.changelog[pid] || []),
        ops,
        watermarkEpoch: ctx.watermarkEpoch[pid],
        at: now(),
      };
      bundle.hash = sha(bundle);
      ctx.bundles[pid] = clone(bundle);
      ctx.log({ action: 'backupPark', parkId: pid, hash: bundle.hash, dataHash: bundle.dataHash });
      return { ok: true, bundle };
    });
  }

  /** 单园区恢复：先验内容哈希/整包哈希/可信来源/目标园区，任何不符即阻断且全局零变化（N02） */
  function restorePark(authCtx, parkId, bundle) {
    return auth.guard(authCtx, 'restorePark', 'park_restore', pid => {
      if (parkId !== pid || !bundle || bundle.parkId !== pid || bundle.schema !== 'park-backup-v1') {
        return { ok: false, error: 'INVALID_BACKUP_BUNDLE' };
      }
      const badBundle = C.validateBackupBundle(bundle, pid, 'm4.restorePark');
      if (!badBundle.ok) return badBundle;
      if (!bundle.dataHash || sha(bundle.data) !== bundle.dataHash) {
        return { ok: false, error: 'BACKUP_CONTENT_TAMPERED' };
      }
      const { hash, ...body } = bundle;
      if (!hash || sha(body) !== hash) {
        return { ok: false, error: 'BACKUP_HASH_INVALID' };
      }
      const trusted = ctx.bundles[pid];
      if (!trusted || trusted.hash !== hash || trusted.dataHash !== bundle.dataHash) {
        return { ok: false, error: 'UNTRUSTED_BACKUP_SOURCE' };
      }
      const othersBefore = {};
      Object.keys(ctx.data).forEach(k => { if (k !== pid) othersBefore[k] = ctx.parkHash(k); });
      const oldChangelog = (ctx.changelog[pid] || []).slice();
      const oldOpsKeys = opsKeysOfPark(pid);
      ctx.data[pid] = clone(bundle.data);
      ctx.parks[pid] = clone(bundle.park);
      ctx.subs[pid] = clone(bundle.subs);
      ctx.seq[pid] = bundle.seq;
      ctx.entitySeq[pid] = clone(bundle.entitySeq || {});
      ctx.conflicts[pid] = clone(bundle.conflicts || []);
      Object.keys(ctx.confirmed).filter(k => k.indexOf(pid + '|') === 0).forEach(k => delete ctx.confirmed[k]);
      Object.assign(ctx.confirmed, clone(bundle.confirmed || {}));
      ctx.decisions[pid] = clone(bundle.decisions || []);
      // 恢复纪元递增并清空服务端/账号设备双水位，统一绑定新纪元，旧水位与旧环境水位一律失效（N05）
      const oldWatermarks = { server: clone(bundle.watermarks || {}), device: clone(bundle.deviceWatermarks || {}) };
      const newEpoch = (ctx.restoreEpoch[pid] || 0) + 1;
      ctx.restoreEpoch[pid] = newEpoch;
      ctx.watermarks[pid] = {};
      ctx.deviceWatermarks[pid] = {};
      ctx.watermarkEpoch[pid] = newEpoch;
      // 旧纪元变更日志仅留审计；同步来源与去重账本与可信快照一致，恢复后重同步只发有效数据（N05 补强）
      if (!ctx.auditChangelog[pid]) ctx.auditChangelog[pid] = [];
      // 恢复后缺纪元的旧日志仅留审计，绝不作为新纪元同步来源
      const snapshotLogs = clone(bundle.changelog || []);
      const noEpochLogs = snapshotLogs.filter(e => !C.isNonNegativeInt(e && e.restoreEpoch));
      ctx.auditChangelog[pid] = ctx.auditChangelog[pid].concat(
        oldChangelog.map(e => Object.assign(clone(e), { auditedAfterRestoreEpoch: newEpoch })),
        noEpochLogs.map(e => Object.assign(clone(e), { auditedAfterRestoreEpoch: newEpoch, noEpochAuditOnly: true })));
      ctx.changelog[pid] = snapshotLogs.filter(e => C.isNonNegativeInt(e && e.restoreEpoch))
        .map(e => Object.assign(clone(e), { restoreEpoch: newEpoch }));
      oldOpsKeys.forEach(k => delete ctx.ops[k]);
      Object.assign(ctx.ops, clone(bundle.ops || {}));
      const othersAfter = {};
      Object.keys(ctx.data).forEach(k => { if (k !== pid) othersAfter[k] = ctx.parkHash(k); });
      assert(JSON.stringify(othersBefore) === JSON.stringify(othersAfter), 'other parks mutated on restore');
      const check = {
        qrMappings: (ctx.data[pid].point_index || []).filter(d => d.id && d.displayCode).length,
        checkHistory: (ctx.data[pid].pp_checks || []).length,
        cardRefsValid: Object.keys(ctx.subs[pid] || {}).every(ck => !!(ctx.cards[ck] && ctx.cards[ck][ctx.subs[pid][ck]])),
        watermarkInvalidated: true, restoreEpoch: newEpoch,
        deviceWatermarksCleared: true,
        previousWatermarksDiscarded: oldWatermarks,
        oldChangelogArchivedForAuditOnly: oldChangelog.length,
        syncChangelogFromTrustedSnapshot: ctx.changelog[pid].length,
        staleEpochOpsPurged: oldOpsKeys.length,
        opsRestoredFromSnapshot: Object.keys(bundle.ops || {}).length,
        watermarkEpoch: newEpoch,
        resyncRequired: true,
      };
      ctx.log({ action: 'restorePark', parkId: pid, hash, restoreEpoch: newEpoch,
        auditOnlyChangelog: oldChangelog.length, snapshotChangelog: ctx.changelog[pid].length,
        staleOpsPurged: oldOpsKeys.length });
      return { ok: true, parkId: pid, check, othersUnchanged: Object.keys(othersBefore).length };
    });
  }

  return {
    importTransactional, submitRecord, pendingConflicts, blockIfUnresolved, adjudicate,
    watermarkKey, watermarkOf, pull, push, backupPark, restorePark,
  };
}

module.exports = { createData };
