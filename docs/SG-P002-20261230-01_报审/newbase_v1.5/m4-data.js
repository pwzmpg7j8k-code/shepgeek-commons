/**
 * 模块4：数据存储、同步与独立备份
 * 园区分域、事务式/可回滚导入、独立同步水位、离线唯一记录ID、
 * 同ID同内容幂等/异内容保留冲突并进入待裁定、未裁定不得销项、单园区恢复不影响他园。
 */
'use strict';
const { clone, sha, assert, now } = require('./core.js');

function createData(ctx, auth) {
  const keyOf = (entity, id) => entity + ':' + id;
  const confKey = (parkId, entity, id) => parkId + '|' + entity + '|' + id;

  function idempotentGet(opId, parkId, hash) {
    const hit = ctx.ops[opId];
    if (!hit) return null;
    assert(hit.parkId === parkId && hit.hash === hash, 'OP_ID_REUSED_WITH_DIFFERENT_CONTENT');
    return hit.result;
  }
  function idempotentPut(opId, parkId, hash, result) {
    ctx.ops[opId] = { parkId, hash, result: clone(result) };
  }

  /** 事务式或可回滚导入：任一行非法则整批回滚文档、变更序号与变更日志 */
  function importTransactional(authCtx, entity, docs, opId) {
    return auth.guard(authCtx, 'importTransactional', 'point_import', pid => {
      if (!Array.isArray(docs) || !docs.length) return { ok: false, error: 'EMPTY_IMPORT' };
      const hash = sha(docs);
      if (opId) { const hit = idempotentGet(opId, pid, hash); if (hit) return Object.assign({ idempotent: true }, hit); }
      const col = ctx.coll(pid, entity);
      const snap = col.slice();
      const seqBefore = ctx.seq[pid] || 0;
      const logBefore = (ctx.changelog[pid] || []).length;
      const seen = col.map(d => d.id);
      const batch = [];
      for (let i = 0; i < docs.length; i++) {
        const d = docs[i];
        if (!d || !d.id || d.parkId !== pid) {
          ctx.data[pid][entity] = snap; ctx.seq[pid] = seqBefore; ctx.changelog[pid].length = logBefore;
          return { ok: false, error: 'IMPORT_ROLLED_BACK', line: i, reason: 'INVALID_DOC_OR_PARK' };
        }
        if (seen.indexOf(d.id) >= 0) {
          ctx.data[pid][entity] = snap; ctx.seq[pid] = seqBefore; ctx.changelog[pid].length = logBefore;
          return { ok: false, error: 'IMPORT_ROLLED_BACK', line: i, reason: 'DUPLICATE_ID' };
        }
        seen.push(d.id);
        batch.push(clone(d));
      }
      batch.forEach(d => { col.push(d); ctx.appendChange(pid, entity, 'add', d.id, d); });
      const result = { ok: true, parkId: pid, entity, inserted: batch.length, ids: batch.map(d => d.id) };
      if (opId) idempotentPut(opId, pid, hash, result);
      return result;
    });
  }

  /** 离线唯一记录ID提交：同ID同内容幂等；同ID异内容保留双方进入待裁定，不覆盖已确认记录 */
  function submitRecord(authCtx, entity, doc, opId) {
    return auth.guard(authCtx, 'submitRecord', 'park_write', pid => {
      if (!doc || !doc.id || doc.parkId !== pid) return { ok: false, error: 'INVALID_DOC_OR_PARK' };
      const hash = sha(doc);
      if (opId) { const hit = idempotentGet(opId, pid, hash); if (hit) return Object.assign({ idempotent: true }, hit); }
      const ck = confKey(pid, entity, doc.id);
      const existing = ctx.confirmed[ck];
      if (existing && sha(existing) === hash) {
        const result = { ok: true, parkId: pid, entity, id: doc.id, idempotent: true, status: 'confirmed' };
        if (opId) idempotentPut(opId, pid, hash, result);
        return result;
      }
      if (existing && sha(existing) !== hash) {
        const dupConflict = pendingConflicts(pid, doc.id).find(c => c.incomingHash === hash && c.originalHash === sha(existing));
        if (dupConflict) {
          const result = { ok: false, error: 'CONFLICT_PENDING', conflictId: dupConflict.id,
            originalHash: dupConflict.originalHash, incomingHash: dupConflict.incomingHash, originalKept: true, idempotent: true };
          if (opId) idempotentPut(opId, pid, hash, result);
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
        if (opId) idempotentPut(opId, pid, hash, result);
        return result;
      }
      // 首次确认
      ctx.confirmed[ck] = clone(doc);
      const col = ctx.coll(pid, entity);
      const idx = col.findIndex(x => x.id === doc.id);
      if (idx < 0) col.push(clone(doc)); else col[idx] = clone(doc);
      ctx.appendChange(pid, entity, 'add', doc.id, doc);
      const result = { ok: true, parkId: pid, entity, id: doc.id, status: 'confirmed' };
      if (opId) idempotentPut(opId, pid, hash, result);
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
    const c = (ctx.conflicts[authCtx.parkId] || []).find(x => x.id === conflictId);
    if (!c) return { ok: false, error: 'CONFLICT_NOT_FOUND' };
    if (c.status !== 'pending') return { ok: false, error: 'CONFLICT_ALREADY_RESOLVED' };
    // 裁定人与提交人或原记录责任人重合 → 持久化利益冲突标记，升级至独立复核
    if (c.submittedBy === authCtx.openid || c.original.by === authCtx.openid) c.conflictOfInterest = true;
    const escalated = c.majorHazard || c.signedOrAccepted || c.conflictOfInterest === true;
    const required = escalated ? 'adjudicate_escalate' : 'adjudicate';
    return auth.guard(authCtx, 'adjudicate', required, pid => {
      if (!o.reason) return { ok: false, error: 'REASON_REQUIRED' };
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
  function setWatermark(parkId, entity, direction, seq, accountId, deviceId) {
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
    if (accountId && deviceId) {
      const d = ctx.deviceWatermarks[parkId] && ctx.deviceWatermarks[parkId][entity] && ctx.deviceWatermarks[parkId][entity][direction];
      return (d && d[accountId + ':' + deviceId]) || 0;
    }
    const e = ctx.watermarks[parkId] && ctx.watermarks[parkId][entity];
    return (e && e[direction]) || 0;
  }

  /** 下拉：仅连续批次全部持久写入或冲突已可靠登记后推进水位；分页中断保留最后确认值；遇缺口停推 */
  function pull(authCtx, entity, direction, opts) {
    const o = opts || {};
    return auth.guard(authCtx, 'pull', 'park_read', pid => {
      const wm = watermarkOf(pid, entity, direction, o.accountId, o.deviceId);
      const log = (ctx.changelog[pid] || []).filter(e => e.entity === entity && e.seq > wm)
        .sort((a, b) => a.seq - b.seq);
      const ops = [];
      let cursor = wm;
      for (let i = 0; i < log.length; i++) {
        const e = log[i];
        if (e.seq !== cursor + 1) {
          setWatermark(pid, entity, direction, cursor, o.accountId, o.deviceId);
          return { ok: false, error: 'WATERMARK_GAP', expected: cursor + 1, got: e.seq,
            watermark: cursor, ops, note: '遇缺口停止推进，等待补齐' };
        }
        if (o.interruptAfter !== undefined && ops.length >= o.interruptAfter) {
          setWatermark(pid, entity, direction, cursor, o.accountId, o.deviceId);
          return { ok: false, error: 'PAGINATION_INTERRUPTED', watermark: cursor, ops,
            note: '分页中断保留最后确认值，重试不丢不重' };
        }
        ops.push(clone(e));
        cursor = e.seq;
      }
      setWatermark(pid, entity, direction, cursor, o.accountId, o.deviceId);
      return { ok: true, parkId: pid, entity, direction, watermark: cursor, ops,
        key: watermarkKey(pid, entity, direction, o.accountId, o.deviceId) };
    });
  }

  /** 上推：按本地操作ID逐项确认，错误或未持久化不得越过；已登记冲突可结束传输但保留待裁定 */
  function push(authCtx, entity, direction, ops, opts) {
    const o = opts || {};
    return auth.guard(authCtx, 'push', 'park_write', pid => {
      let confirmed = 0, conflicted = 0;
      for (let i = 0; i < ops.length; i++) {
        const op = ops[i];
        const r = submitRecord(authCtx, entity, op.doc, op.opId);
        if (r.ok) { confirmed++; setWatermark(pid, entity, direction, op.localSeq || (i + 1), o.accountId, o.deviceId); }
        else if (r.error === 'CONFLICT_PENDING') {
          conflicted++;
          if (!o.skipConflicted) return { ok: false, error: 'PUSH_STOPPED_AT_CONFLICT', stoppedAt: i, conflictId: r.conflictId, confirmed };
        } else return { ok: false, error: 'PUSH_STOPPED', stoppedAt: i, reason: r.error, confirmed };
      }
      return { ok: true, parkId: pid, entity, direction, confirmed, conflicted,
        transportDone: true, stillPendingConflicts: pendingConflicts(pid).length };
    });
  }

  /** 单园区备份：只含目标园区文档、配置、卡订阅与水位；禁止整库导出 */
  function backupPark(authCtx, parkId) {
    return auth.guard(authCtx, 'backupPark', 'park_backup', pid => {
      if (parkId !== pid) return { ok: false, error: 'PARK_DENIED' };
      const data = {};
      Object.keys(ctx.data[pid] || {}).forEach(entity => { data[entity] = clone(ctx.coll(pid, entity)); });
      const bundle = {
        schema: 'park-backup-v1', parkId: pid, epoch: ctx.epoch,
        restoreEpoch: ctx.restoreEpoch[pid] || 0, seq: ctx.seq[pid] || 0,
        data, park: clone(ctx.parks[pid]), subs: clone(ctx.subs[pid] || {}),
        conflicts: clone(ctx.conflicts[pid] || []),
        confirmed: Object.keys(ctx.confirmed).filter(k => k.indexOf(pid + '|') === 0)
          .reduce((acc, k) => (acc[k] = clone(ctx.confirmed[k]), acc), {}),
        decisions: clone(ctx.decisions[pid] || []),
        watermarks: clone(ctx.watermarks[pid] || {}),
        at: now(),
      };
      bundle.hash = sha(bundle);
      ctx.bundles[pid] = bundle;
      ctx.log({ action: 'backupPark', parkId: pid, hash: bundle.hash });
      return { ok: true, bundle };
    });
  }

  /** 单园区恢复：只替换目标园区，他园哈希不变；恢复后识别纪元变化、旧水位失效需从可信快照重新同步 */
  function restorePark(authCtx, parkId, bundle) {
    return auth.guard(authCtx, 'restorePark', 'park_restore', pid => {
      if (parkId !== pid || !bundle || bundle.parkId !== pid || bundle.schema !== 'park-backup-v1') {
        return { ok: false, error: 'INVALID_BACKUP_BUNDLE' };
      }
      const othersBefore = {};
      Object.keys(ctx.data).forEach(k => { if (k !== pid) othersBefore[k] = ctx.parkHash(k); });
      ctx.data[pid] = clone(bundle.data);
      ctx.parks[pid] = clone(bundle.park);
      ctx.subs[pid] = clone(bundle.subs);
      ctx.watermarks[pid] = clone(bundle.watermarks);
      ctx.seq[pid] = bundle.seq;
      ctx.conflicts[pid] = clone(bundle.conflicts || []);
      Object.keys(ctx.confirmed).filter(k => k.indexOf(pid + '|') === 0).forEach(k => delete ctx.confirmed[k]);
      Object.assign(ctx.confirmed, clone(bundle.confirmed || {}));
      ctx.decisions[pid] = clone(bundle.decisions || []);
      ctx.restoreEpoch[pid] = (ctx.restoreEpoch[pid] || 0) + 1;
      // 恢复后旧水位失效：标记需从可信快照重新同步，禁止复用其他园区或旧环境水位
      const oldWatermarks = bundle.watermarks;
      ctx.watermarks[pid] = {};
      const othersAfter = {};
      Object.keys(ctx.data).forEach(k => { if (k !== pid) othersAfter[k] = ctx.parkHash(k); });
      assert(JSON.stringify(othersBefore) === JSON.stringify(othersAfter), 'other parks mutated on restore');
      const check = {
        qrMappings: (ctx.data[pid].point_index || []).filter(d => d.id && d.displayCode).length,
        checkHistory: (ctx.data[pid].pp_checks || []).length,
        cardRefsValid: Object.keys(ctx.subs[pid] || {}).every(ck => !!(ctx.cards[ck] && ctx.cards[ck][ctx.subs[pid][ck]])),
        watermarkInvalidated: true, restoreEpoch: ctx.restoreEpoch[pid],
        previousWatermarksDiscarded: oldWatermarks,
        resyncRequired: true,
      };
      ctx.log({ action: 'restorePark', parkId: pid, hash: bundle.hash, restoreEpoch: check.restoreEpoch });
      return { ok: true, parkId: pid, check, othersUnchanged: Object.keys(othersBefore).length };
    });
  }

  return {
    importTransactional, submitRecord, pendingConflicts, blockIfUnresolved, adjudicate,
    watermarkKey, watermarkOf, pull, push, backupPark, restorePark,
  };
}

module.exports = { createData };
