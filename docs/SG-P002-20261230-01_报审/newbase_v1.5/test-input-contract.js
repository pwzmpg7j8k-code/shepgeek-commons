/**
 * V1.5 新基座 —— 安全关键字段缺字段/非法输入负例实测（17:51 负责人裁定 K01–K41）
 * 运行：node newbase/test-input-contract.js → 写入 newbase/test-input-contract-results.json
 * 全部离线内存合成，非云端实测；每个负例均核对拒绝码且业务数据/日志/水位/账本零变化（除明确的既有状态）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { createContext, assert, ROLES } = require('./core.js');
const { createAuth } = require('./m1-auth.js');
const { createRouter } = require('./m2-router.js');
const { createCards } = require('./m3-cards.js');
const { createData } = require('./m4-data.js');
const { createScheduler } = require('./m5-scheduler.js');
const C = require('./contract.js');

const cases = [];
function check(id, name, fn) {
  const t = Date.now();
  try {
    cases.push({ id, name, status: 'PASS', evidence: fn(), ms: Date.now() - t });
  } catch (e) {
    cases.push({ id, name, status: 'FAIL', error: e.message, ms: Date.now() - t });
  }
}

function snap(ctx) {
  return JSON.stringify({
    data: ctx.data, changelog: ctx.changelog, auditChangelog: ctx.auditChangelog,
    watermarks: ctx.watermarks, deviceWatermarks: ctx.deviceWatermarks,
    ops: ctx.ops, seq: ctx.seq, entitySeq: ctx.entitySeq, restoreEpoch: ctx.restoreEpoch,
  });
}
function unchanged(ctx, before, label) {
  assert(snap(ctx) === before, label + ': state must be unchanged');
}
function isDenied(r, allowed, label) {
  assert(r && r.ok === false && allowed.indexOf(r.error) >= 0,
    label + ' expected one of [' + allowed.join('|') + '], got ' + JSON.stringify(r));
}

function fixture() {
  const ctx = createContext('input-contract-neg');
  const auth = createAuth(ctx);
  const router = createRouter(ctx, auth);
  const cards = createCards(ctx, auth);
  const data = createData(ctx, auth);
  const sched = createScheduler(ctx, auth);
  ctx.watermarkEpoch.P002 = 0; ctx.watermarkEpoch.P003 = 0;
  ['P002', 'P003'].forEach(pid => auth.registerPark({ parkId: pid, group: pid === 'P002' ? 'G1' : 'G2',
    layout: { buildings: [{ code: 'B1', name: pid + '库' }] } }));
  auth.registerIdentity('ADM_P002', { role: ROLES.ADMIN, parkIds: ['P002'] });
  auth.registerIdentity('ADM_P003', { role: ROLES.ADMIN, parkIds: ['P003'] });
  auth.registerDeviceBinding('ADM_P002', { accounts: [{ accountId: 'A1', deviceIds: ['D1'] }, { accountId: 'A2', deviceIds: ['D2'] }] });
  auth.registerDeviceBinding('ADM_P003', { accountId: 'A3', deviceIds: ['D3'] });
  const pub = auth.authorize('ADM_P002', 'P002', 'card_publish');
  cards.publishCard(pub, 'fire.402', '1', [{ id: 'c1', lv: 'A', t: '栓体完好[V1]' }], true);
  cards.subscribe(auth.authorize('ADM_P002', 'P002', 'park_write'), 'fire.402', '1');
  cards.subscribe(auth.authorize('ADM_P003', 'P003', 'park_write'), 'fire.402', '1');
  const sync = (pid, extra) => Object.assign({
    restoreEpoch: ctx.restoreEpoch[pid] || 0,
    accountId: pid === 'P003' ? 'A3' : 'A1',
    deviceId: pid === 'P003' ? 'D3' : 'D1',
  }, extra || {});
  return {
    ctx, auth, router, cards, data, sched, sync,
    wr: pid => auth.authorize('ADM_' + pid, pid, 'park_write'),
    rd: pid => auth.authorize('ADM_' + pid, pid, 'park_read'),
    imp: pid => auth.authorize('ADM_' + pid, pid, 'point_import'),
    cp: pid => auth.authorizeControlPlane('ADM_' + pid, pid, 'route_admin'),
    pub: pid => auth.authorize('ADM_' + pid, pid, 'card_publish'),
    bak: pid => auth.authorize('ADM_' + pid, pid, 'park_backup'),
    res: pid => auth.authorize('ADM_' + pid, pid, 'park_restore'),
  };
}
function seedPoints(f) {
  const r = f.data.importTransactional(f.imp('P002'), 'point_index', [
    { id: 'PT-P002-01', parkId: 'P002', displayCode: '01-A-402-01' },
    { id: 'PT-P002-02', parkId: 'P002', displayCode: '01-A-402-02' },
  ], 'k-seed-points');
  assert(r.ok, 'seed points');
}
function routeFixture(f) {
  const pub = f.router.publishRouteTable({
    version: 'RT-K-01', epoch: 1, issuedAt: 1000, ttlSec: 300,
    primary: { site: 'A', envId: 'env-primary-01', endpoint: 'https://entry.example/primary' },
    standby: { site: 'B', envId: 'env-standby-01', endpoint: 'https://entry.example/standby' },
  });
  assert(pub.ok, 'route table published');
  const st = f.router.publishRouteTable({
    version: 'RT-K-STANDBY', epoch: 1, issuedAt: 1000, ttlSec: 3600,
    primary: { site: 'B', envId: 'env-standby-01', endpoint: 'https://trusted.example/standby' },
    standby: { site: 'B', envId: 'env-standby-01', endpoint: 'https://trusted.example/standby' },
  });
  return { table: pub.table, trustedStandby: st.table, qr: f.router.makeQrPayload('P002', 'UID-P002-01') };
}

/* ---------- C01/C02 恢复纪元 ---------- */
check('K01', 'pull 缺 opts 或 opts 非对象 → 拒绝且零推进', () => {
  const f = fixture(); seedPoints(f);
  const before = snap(f.ctx);
  const r1 = f.data.pull(f.rd('P002'), 'point_index', 'down');
  const r2 = f.data.pull(f.rd('P002'), 'point_index', 'down', 'restoreEpoch=0');
  isDenied(r1, ['CONTRACT_FIELD_INVALID', 'CONTRACT_FIELD_REQUIRED'], 'pull no opts');
  isDenied(r2, ['CONTRACT_FIELD_REQUIRED'], 'pull string opts');
  unchanged(f.ctx, before, 'K01');
  return { noOpts: r1.error, stringOpts: r2.error };
});

check('K02', 'pull restoreEpoch 缺/null/空串/NaN → 拒绝', () => {
  const f = fixture(); seedPoints(f);
  const before = snap(f.ctx);
  const out = {};
  const variants = { missing: { accountId: 'A1', deviceId: 'D1' }, null: { restoreEpoch: null, accountId: 'A1', deviceId: 'D1' },
    empty: { restoreEpoch: '', accountId: 'A1', deviceId: 'D1' }, nan: { restoreEpoch: NaN, accountId: 'A1', deviceId: 'D1' } };
  Object.keys(variants).forEach(k => {
    const r = f.data.pull(f.rd('P002'), 'point_index', 'down', variants[k]);
    isDenied(r, ['CONTRACT_FIELD_INVALID', 'CONTRACT_FIELD_REQUIRED'], 'pull restoreEpoch ' + k);
    out[k] = r.error;
  });
  unchanged(f.ctx, before, 'K02');
  return out;
});

check('K03', 'pull restoreEpoch 非整数/负数/字符串数字 → 拒绝', () => {
  const f = fixture(); seedPoints(f);
  const before = snap(f.ctx);
  const out = {};
  [['string', '0'], ['negative', -1], ['float', 1.5], ['bool', true]].forEach(([k, v]) => {
    const r = f.data.pull(f.rd('P002'), 'point_index', 'down', { restoreEpoch: v, accountId: 'A1', deviceId: 'D1' });
    isDenied(r, ['CONTRACT_FIELD_INVALID'], 'pull restoreEpoch ' + k);
    out[k] = r.error;
  });
  unchanged(f.ctx, before, 'K03');
  return out;
});

check('K04', 'pull 旧纪元 restoreEpoch → STALE_RESTORE_EPOCH 且零推进', () => {
  const f = fixture(); seedPoints(f);
  f.ctx.restoreEpoch.P002 = 1;
  const before = snap(f.ctx);
  const r = f.data.pull(f.rd('P002'), 'point_index', 'down', { restoreEpoch: 0, accountId: 'A1', deviceId: 'D1' });
  assert(r.error === 'STALE_RESTORE_EPOCH' && r.current === 1 && r.got === 0, 'stale epoch rejected');
  unchanged(f.ctx, before, 'K04');
  return { error: r.error, current: r.current, got: r.got };
});

check('K05', 'push 单条操作缺 restoreEpoch/null → 拒绝且零写入零推进', () => {
  const f = fixture();
  const before = snap(f.ctx);
  const mk = extra => Object.assign({ opId: 'k05', localSeq: 1, doc: { id: 'R-K05', parkId: 'P002', v: 1 } }, extra);
  const r1 = f.data.push(f.wr('P002'), 'pp_logs', 'up', [mk({})], f.sync('P002'));
  const r2 = f.data.push(f.wr('P002'), 'pp_logs', 'up', [mk({ restoreEpoch: null })], f.sync('P002'));
  isDenied(r1, ['CONTRACT_FIELD_INVALID'], 'missing op restoreEpoch');
  isDenied(r2, ['CONTRACT_FIELD_INVALID'], 'null op restoreEpoch');
  unchanged(f.ctx, before, 'K05');
  return { missing: r1.error, null: r2.error, field: r1.field };
});

check('K06', 'push 单条操作旧纪元 restoreEpoch → STALE_RESTORE_EPOCH 且零写入', () => {
  const f = fixture();
  const before = snap(f.ctx);
  const r = f.data.push(f.wr('P002'), 'pp_logs', 'up',
    [{ opId: 'k06', restoreEpoch: 1, localSeq: 1, doc: { id: 'R-K06', parkId: 'P002', v: 1 } }], f.sync('P002'));
  assert(r.error === 'STALE_RESTORE_EPOCH' && r.current === 0 && r.got === 1, 'stale op epoch rejected');
  unchanged(f.ctx, before, 'K06');
  return { error: r.error, current: r.current, got: r.got };
});

/* ---------- C03 连续序号 ---------- */
check('K07', 'push localSeq 缺/null → 拒绝且零写入', () => {
  const f = fixture();
  const before = snap(f.ctx);
  const mk = extra => Object.assign({ opId: 'k07', restoreEpoch: 0, doc: { id: 'R-K07', parkId: 'P002', v: 1 } }, extra);
  const r1 = f.data.push(f.wr('P002'), 'pp_logs', 'up', [mk({})], f.sync('P002'));
  const r2 = f.data.push(f.wr('P002'), 'pp_logs', 'up', [mk({ localSeq: null })], f.sync('P002'));
  isDenied(r1, ['CONTRACT_FIELD_INVALID'], 'missing localSeq');
  isDenied(r2, ['CONTRACT_FIELD_INVALID'], 'null localSeq');
  unchanged(f.ctx, before, 'K07');
  return { missing: r1.error, null: r2.error, field: r1.field };
});

check('K08', 'push localSeq 0/负数/小数/字符串 → 拒绝且零写入', () => {
  const f = fixture();
  const before = snap(f.ctx);
  const out = {};
  [['zero', 0], ['negative', -2], ['float', 1.5], ['string', '1']].forEach(([k, v]) => {
    const r = f.data.push(f.wr('P002'), 'pp_logs', 'up',
      [{ opId: 'k08-' + k, restoreEpoch: 0, localSeq: v, doc: { id: 'R-K08-' + k, parkId: 'P002', v: 1 } }], f.sync('P002'));
    isDenied(r, ['CONTRACT_FIELD_INVALID'], 'localSeq ' + k);
    out[k] = r.error;
  });
  unchanged(f.ctx, before, 'K08');
  return out;
});

check('K09', 'push 旧序号重放 → UPLOAD_WATERMARK_OUT_OF_ORDER 不重复确认', () => {
  const f = fixture();
  const first = f.data.push(f.wr('P002'), 'pp_logs', 'up',
    [{ opId: 'k09-a', restoreEpoch: 0, localSeq: 1, doc: { id: 'R-K09', parkId: 'P002', v: 1 } }], f.sync('P002'));
  assert(first.ok && first.watermark === 1, 'first push ok');
  const before = snap(f.ctx);
  const r = f.data.push(f.wr('P002'), 'pp_logs', 'up',
    [{ opId: 'k09-b', restoreEpoch: 0, localSeq: 1, doc: { id: 'R-K09-B', parkId: 'P002', v: 1 } }], f.sync('P002'));
  isDenied(r, ['UPLOAD_WATERMARK_OUT_OF_ORDER'], 'replay seq 1');
  unchanged(f.ctx, before, 'K09');
  return { error: r.error, expected: r.expected, got: r.got };
});

check('K10', 'push 序号缺口 → UPLOAD_WATERMARK_GAP 不跳号', () => {
  const f = fixture();
  const before = snap(f.ctx);
  const r = f.data.push(f.wr('P002'), 'pp_logs', 'up',
    [{ opId: 'k10', restoreEpoch: 0, localSeq: 5, doc: { id: 'R-K10', parkId: 'P002', v: 1 } }], f.sync('P002'));
  isDenied(r, ['UPLOAD_WATERMARK_GAP'], 'gap seq 5');
  assert(r.expected === 1 && r.watermark === 0, 'gap details');
  unchanged(f.ctx, before, 'K10');
  return { error: r.error, expected: r.expected, got: r.got };
});

/* ---------- C04 操作ID ---------- */
check('K11', 'push op.opId 缺/null/空串 → 拒绝且零写入', () => {
  const f = fixture();
  const before = snap(f.ctx);
  const mk = extra => Object.assign({ restoreEpoch: 0, localSeq: 1, doc: { id: 'R-K11', parkId: 'P002', v: 1 } }, extra);
  const r1 = f.data.push(f.wr('P002'), 'pp_logs', 'up', [mk({})], f.sync('P002'));
  const r2 = f.data.push(f.wr('P002'), 'pp_logs', 'up', [mk({ opId: null })], f.sync('P002'));
  const r3 = f.data.push(f.wr('P002'), 'pp_logs', 'up', [mk({ opId: '  ' })], f.sync('P002'));
  isDenied(r1, ['CONTRACT_FIELD_REQUIRED'], 'missing opId');
  isDenied(r2, ['CONTRACT_FIELD_REQUIRED'], 'null opId');
  isDenied(r3, ['CONTRACT_FIELD_REQUIRED'], 'blank opId');
  unchanged(f.ctx, before, 'K11');
  return { missing: r1.error, null: r2.error, blank: r3.error };
});

check('K12', 'submitRecord/importTransactional 缺 opId → 拒绝且零写入', () => {
  const f = fixture();
  const before = snap(f.ctx);
  const r1 = f.data.submitRecord(f.wr('P002'), 'pp_hazards', { id: 'HZ-K12', parkId: 'P002', status: 'open' });
  const r2 = f.data.importTransactional(f.imp('P002'), 'point_index',
    [{ id: 'PT-K12', parkId: 'P002', displayCode: '01-A-402-12' }]);
  isDenied(r1, ['CONTRACT_FIELD_REQUIRED'], 'submitRecord missing opId');
  isDenied(r2, ['CONTRACT_FIELD_REQUIRED'], 'import missing opId');
  unchanged(f.ctx, before, 'K12');
  return { submitRecord: r1.error, import: r2.error };
});

check('K13', '跨园复用 opId → 明确拒绝且不泄露他园结果', () => {
  const f = fixture();
  const ok = f.data.submitRecord(f.wr('P002'), 'pp_hazards', { id: 'HZ-P002-SECRET', parkId: 'P002', status: 'open' }, 'k13-shared');
  assert(ok.ok, 'first submit ok');
  const beforeP3 = JSON.stringify(f.ctx.data.P003 || {});
  const r = f.data.submitRecord(f.wr('P003'), 'pp_hazards', { id: 'HZ-P003', parkId: 'P003', status: 'open' }, 'k13-shared');
  assert(r.error === 'IDEMPOTENCY_KEY_CONFLICT', 'cross-park opId conflict');
  assert(JSON.stringify(r).indexOf('HZ-P002-SECRET') < 0 && JSON.stringify(r).indexOf('P002') < 0, 'no other-park leak');
  assert(JSON.stringify(f.ctx.data.P003 || {}) === beforeP3, 'P003 unchanged');
  return { error: r.error, leaked: false };
});

/* ---------- C05 账号/设备作用域 ---------- */
check('K14', 'pull 缺 accountId → 拒绝，禁止降级全园共享水位', () => {
  const f = fixture(); seedPoints(f);
  const before = snap(f.ctx);
  const r = f.data.pull(f.rd('P002'), 'point_index', 'down', { restoreEpoch: 0, deviceId: 'D1' });
  isDenied(r, ['CONTRACT_FIELD_REQUIRED'], 'missing accountId');
  unchanged(f.ctx, before, 'K14');
  return { error: r.error, field: r.field };
});

check('K15', 'pull 缺 deviceId → 拒绝，禁止降级全园共享水位', () => {
  const f = fixture(); seedPoints(f);
  const before = snap(f.ctx);
  const r = f.data.pull(f.rd('P002'), 'point_index', 'down', { restoreEpoch: 0, accountId: 'A1' });
  isDenied(r, ['CONTRACT_FIELD_REQUIRED'], 'missing deviceId');
  unchanged(f.ctx, before, 'K15');
  return { error: r.error, field: r.field };
});

check('K16', 'pull 账号未在服务端登记 → ACCOUNT_SCOPE_DENIED', () => {
  const f = fixture(); seedPoints(f);
  const before = snap(f.ctx);
  const r = f.data.pull(f.rd('P002'), 'point_index', 'down', { restoreEpoch: 0, accountId: 'A9', deviceId: 'D1' });
  assert(r.error === 'ACCOUNT_SCOPE_DENIED', 'unbound account denied');
  unchanged(f.ctx, before, 'K16');
  return { error: r.error };
});

check('K17', 'pull 设备不属于该账号/身份 → DEVICE_SCOPE_DENIED', () => {
  const f = fixture(); seedPoints(f);
  const before = snap(f.ctx);
  const r1 = f.data.pull(f.rd('P002'), 'point_index', 'down', { restoreEpoch: 0, accountId: 'A1', deviceId: 'D9' });
  const r2 = f.data.pull(f.rd('P002'), 'point_index', 'down', { restoreEpoch: 0, accountId: 'A1', deviceId: 'D2' });
  assert(r1.error === 'DEVICE_SCOPE_DENIED' && r2.error === 'DEVICE_SCOPE_DENIED', 'wrong/unbound device denied');
  unchanged(f.ctx, before, 'K17');
  return { wrong: r1.error, otherAccountDevice: r2.error };
});

/* ---------- C06 实体/方向/园区归属 ---------- */
check('K18', '实体不在白名单 → ENTITY_INVALID，零写入', () => {
  const f = fixture();
  const before = snap(f.ctx);
  const r1 = f.data.pull(f.rd('P002'), 'evil_entity', 'down', f.sync('P002'));
  const r2 = f.data.importTransactional(f.imp('P002'), 'evil_entity',
    [{ id: 'E1', parkId: 'P002' }], 'k18');
  assert(r1.error === 'ENTITY_INVALID' && r2.error === 'ENTITY_INVALID', 'invalid entity rejected');
  unchanged(f.ctx, before, 'K18');
  return { pull: r1.error, import: r2.error };
});

check('K19', '方向非 up/down → DIRECTION_INVALID，零写入', () => {
  const f = fixture();
  const before = snap(f.ctx);
  const r1 = f.data.pull(f.rd('P002'), 'point_index', 'sideways', f.sync('P002'));
  const r2 = f.data.push(f.wr('P002'), 'pp_logs', 'both', [
    { opId: 'k19', restoreEpoch: 0, localSeq: 1, doc: { id: 'R-K19', parkId: 'P002' } }], f.sync('P002'));
  assert(r1.error === 'DIRECTION_INVALID' && r2.error === 'DIRECTION_INVALID', 'invalid direction rejected');
  unchanged(f.ctx, before, 'K19');
  return { pull: r1.error, push: r2.error };
});

check('K20', '客户端自报 parkId 不得越过授权园区 → INVALID_DOC_OR_PARK/PARK_DENIED', () => {
  const f = fixture();
  const before = snap(f.ctx);
  const r1 = f.data.submitRecord(f.wr('P002'), 'pp_hazards', { id: 'HZ-K20', parkId: 'P003', status: 'open' }, 'k20');
  const r2 = f.auth.authorize('ADM_P002', 'P003', 'park_read');
  assert(r1.error === 'INVALID_DOC_OR_PARK' && r2.error === 'PARK_DENIED', 'park spoof rejected');
  unchanged(f.ctx, before, 'K20');
  return { docParkMismatch: r1.error, authorizeOtherPark: r2.error };
});

/* ---------- C07 冲突跳过 ---------- */
check('K21', 'skipConflicted 缺省/显式 false 遇冲突停推不推进水位', () => {
  const f = fixture();
  const r1 = f.data.push(f.wr('P002'), 'pp_hazards', 'up',
    [{ opId: 'k21-a', restoreEpoch: 0, localSeq: 1, doc: { id: 'HZ-K21', parkId: 'P002', status: 'open', by: 'A' } }], f.sync('P002'));
  assert(r1.ok && r1.watermark === 1, 'first op ok');
  const wmOf = () => f.ctx.deviceWatermarks.P002.pp_hazards.up['A1:D1'];
  const r2 = f.data.push(f.wr('P002'), 'pp_hazards', 'up',
    [{ opId: 'k21-b', restoreEpoch: 0, localSeq: 2, doc: { id: 'HZ-K21', parkId: 'P002', status: 'closed', by: 'B' } }], f.sync('P002'));
  assert(r2.error === 'PUSH_STOPPED_AT_CONFLICT' && r2.confirmed === 0, 'conflict stops when omitted');
  assert(wmOf() === 1, 'watermark not advanced on stop');
  const conflictCount = (f.ctx.conflicts.P002 || []).length;
  assert(conflictCount === 1, 'conflict registered for adjudication');
  const r3 = f.data.push(f.wr('P002'), 'pp_hazards', 'up',
    [{ opId: 'k21-c', restoreEpoch: 0, localSeq: 2, doc: { id: 'HZ-K21', parkId: 'P002', status: 'closed', by: 'B' } }],
    f.sync('P002', { skipConflicted: false }));
  assert(r3.error === 'PUSH_STOPPED_AT_CONFLICT', 'explicit false stops too');
  assert(wmOf() === 1 && (f.ctx.conflicts.P002 || []).length === 1, 'still stopped, no duplicate conflict');
  return { omitted: r2.error, explicitFalse: r3.error, watermark: wmOf(), conflicts: conflictCount };
});

/* ---------- C08 备份恢复 ---------- */
check('K22', '备份缺 dataHash/关键结构字段 → 拒绝且全局零变化', () => {
  const f = fixture(); seedPoints(f);
  const before = snap(f.ctx);
  const base = { schema: 'park-backup-v1', parkId: 'P002', data: {}, park: {}, subs: {}, conflicts: [],
    decisions: [], confirmed: {}, watermarks: {}, deviceWatermarks: {}, entitySeq: {}, changelog: [], ops: [],
    seq: 0, restoreEpoch: 0 };
  const r1 = f.data.restorePark(f.res('P002'), 'P002', base);
  const r2 = f.data.restorePark(f.res('P002'), 'P002', Object.assign({}, base, { dataHash: 'x' }));
  const r3 = f.data.restorePark(f.res('P002'), 'P002', Object.assign({}, base, { dataHash: 'x', hash: 'y',
    data: [], park: {}, subs: {}, conflicts: [], decisions: [], confirmed: {}, watermarks: {}, deviceWatermarks: {},
    entitySeq: {}, changelog: [], ops: {}, seq: 0, restoreEpoch: 0 }));
  isDenied(r1, ['CONTRACT_FIELD_REQUIRED'], 'missing dataHash');
  assert(r2.error === 'CONTRACT_FIELD_REQUIRED' || r2.error === 'CONTRACT_FIELD_INVALID', 'missing hash rejected');
  assert(r3.error === 'INVALID_BACKUP_BUNDLE', 'invalid structure typed rejected');
  unchanged(f.ctx, before, 'K22');
  return { noDataHash: r1.error, noHash: r2.error, badStructure: r3.error };
});

check('K23', '备份被篡改/无服务端可信来源 → 阻断且全局零变化', () => {
  const f = fixture(); seedPoints(f);
  const b = f.data.backupPark(f.bak('P002'), 'P002');
  assert(b.ok, 'backup ok');
  const before = snap(f.ctx);
  const tampered = JSON.parse(JSON.stringify(b.bundle));
  tampered.data.point_index[0].displayCode = 'TAMPERED';
  const r1 = f.data.restorePark(f.res('P002'), 'P002', tampered);
  assert(r1.error === 'BACKUP_CONTENT_TAMPERED', 'tampered data blocked');
  unchanged(f.ctx, before, 'K23 tampered');
  const forged = JSON.parse(JSON.stringify(b.bundle));
  delete f.ctx.bundles.P002;
  const r2 = f.data.restorePark(f.res('P002'), 'P002', forged);
  assert(r2.error === 'UNTRUSTED_BACKUP_SOURCE', 'untrusted source blocked');
  unchanged(f.ctx, before, 'K23 untrusted');
  return { tampered: r1.error, untrusted: r2.error };
});

/* ---------- C09 身份字段 ---------- */
check('K24', '身份 role 非法/缺失 → INVALID_ROLE', () => {
  const f = fixture();
  const r1 = f.auth.registerIdentity('X_ROLE', { role: 'superuser', parkIds: ['P002'] });
  const r2 = f.auth.registerIdentity('X_NO_ROLE', { parkIds: ['P002'] });
  assert(r1.error === 'INVALID_ROLE' && r2.error === 'INVALID_ROLE', 'invalid role rejected');
  assert(!f.ctx.roles.X_ROLE && !f.ctx.roles.X_NO_ROLE, 'no role registered');
  return { badRole: r1.error, missingRole: r2.error };
});

check('K25', '身份 parkIds 空/非法/重复 → CONTRACT_FIELD_INVALID', () => {
  const f = fixture();
  const r1 = f.auth.registerIdentity('X_EMPTY', { role: ROLES.ADMIN, parkIds: [] });
  const r2 = f.auth.registerIdentity('X_BAD', { role: ROLES.ADMIN, parkIds: ['XX'] });
  const r3 = f.auth.registerIdentity('X_DUP', { role: ROLES.ADMIN, parkIds: ['P002', 'P002'] });
  [r1, r2, r3].forEach(r => isDenied(r, ['CONTRACT_FIELD_INVALID'], 'parkIds'));
  assert(!f.ctx.roles.X_EMPTY && !f.ctx.roles.X_BAD && !f.ctx.roles.X_DUP, 'no invalid identity registered');
  return { empty: r1.error, badId: r2.error, duplicate: r3.error };
});

check('K26', '身份 active 非严格布尔拒绝；active:false 一律拒绝访问', () => {
  const f = fixture();
  const r1 = f.auth.registerIdentity('X_ACT', { role: ROLES.ADMIN, parkIds: ['P002'], active: 'true' });
  assert(r1.error === 'CONTRACT_FIELD_REQUIRED' && !f.ctx.roles.X_ACT, 'string active rejected');
  const r2 = f.auth.registerIdentity('X_OFF', { role: ROLES.ADMIN, parkIds: ['P002'], active: false });
  assert(r2.ok && r2.active === false, 'disabled identity registered inactive');
  const a = f.auth.authorize('X_OFF', 'P002', 'park_read');
  assert(a.error === 'IDENTITY_DENIED', 'inactive denied');
  return { stringActive: r1.error, inactive: a.error };
});

/* ---------- C10 guard 控制面 ---------- */
check('K27', '业务上下文显式 requireLease:false → TRUSTED_CONTROL_PLANE_REQUIRED', () => {
  const f = fixture();
  let handlerRan = false;
  const r = f.auth.guard(f.wr('P002'), 'anyBusinessWrite', 'park_write', () => { handlerRan = true; return { ok: true }; }, { requireLease: false });
  assert(r.error === 'TRUSTED_CONTROL_PLANE_REQUIRED' && handlerRan === false, 'business ctx cannot skip lease');
  return { error: r.error, handlerRan };
});

/* ---------- C11/C12/C13 路由 ---------- */
check('K28', 'resolve 缺 intent 或非法 intent → 拒绝', () => {
  const f = fixture(); const rf = routeFixture(f);
  const r1 = f.router.resolve({ openid: 'ADM_P002', parkId: 'P002' }, rf.qr,
    { cache: rf.table, trustedStandby: rf.trustedStandby, nowSec: 1010, standbyReachable: true });
  const r2 = f.router.resolve({ openid: 'ADM_P002', parkId: 'P002' }, rf.qr,
    { intent: 'execute', cache: rf.table, trustedStandby: rf.trustedStandby, nowSec: 1010, standbyReachable: true });
  isDenied(r1, ['CONTRACT_FIELD_REQUIRED'], 'missing intent');
  isDenied(r2, ['CONTRACT_FIELD_REQUIRED'], 'invalid intent');
  assert(r1.offlineAllowed === false && r2.offlineAllowed === false, 'no offline bypass');
  return { missing: r1.error, invalid: r2.error };
});

check('K29', 'intent=write 缺写任期/旧任期 → WRITE_LEASE_REQUIRED/STALE_WRITE_LEASE', () => {
  const f = fixture(); const rf = routeFixture(f);
  const base = { intent: 'write', cache: rf.table, trustedStandby: rf.trustedStandby, nowSec: 1010, standbyReachable: true };
  const r1 = f.router.resolve({ openid: 'ADM_P002', parkId: 'P002' }, rf.qr, base);
  const r2 = f.router.resolve({ openid: 'ADM_P002', parkId: 'P002' }, rf.qr,
    Object.assign({}, base, { writeLease: { site: 'A', epoch: 99 } }));
  assert(r1.error === 'WRITE_LEASE_REQUIRED', 'missing write lease rejected');
  assert(r2.error === 'STALE_WRITE_LEASE', 'stale write lease rejected');
  assert(r1.offlineAllowed === false && r2.offlineAllowed === false, 'no offline bypass');
  return { missing: r1.error, stale: r2.error };
});

check('K30', 'resolve requestEpoch 落后/非法 → STALE_ROUTE_EPOCH/CONTRACT_FIELD_INVALID', () => {
  const f = fixture(); const rf = routeFixture(f);
  f.ctx.epoch = 2;
  const r1 = f.router.resolve({ openid: 'ADM_P002', parkId: 'P002' }, rf.qr,
    { intent: 'read', requestEpoch: 1, cache: rf.table, trustedStandby: rf.trustedStandby, nowSec: 1010, standbyReachable: true });
  const r2 = f.router.resolve({ openid: 'ADM_P002', parkId: 'P002' }, rf.qr,
    { intent: 'read', requestEpoch: '2', cache: rf.table, trustedStandby: rf.trustedStandby, nowSec: 1010, standbyReachable: true });
  isDenied(r1, ['STALE_ROUTE_EPOCH'], 'stale requestEpoch');
  isDenied(r2, ['CONTRACT_FIELD_INVALID'], 'string requestEpoch');
  return { stale: r1.error, invalid: r2.error };
});

check('K31', '首次只读握手遇伪造路由表且无可信备用 → 不降级放行', () => {
  const f = fixture(); const rf = routeFixture(f);
  const forged = Object.assign({}, rf.table, { epoch: 9 });
  const r = f.router.resolve({ openid: 'ADM_P002', parkId: 'P002' }, rf.qr,
    { intent: 'read', cache: forged, nowSec: 1010, standbyReachable: true });
  assert(r.ok === false && r.error === 'ROUTE_UNAVAILABLE_DEGRADE' && r.offlineAllowed === false,
    'forged route not accepted');
  return { error: r.error, offlineAllowed: r.offlineAllowed };
});

check('K32', 'standbyReachable 缺省/false/非严格 true → 不得当已健康放行', () => {
  const f = fixture(); const rf = routeFixture(f);
  const base = { intent: 'read', cache: rf.table, trustedStandby: rf.trustedStandby, nowSec: 1400 };
  const r1 = f.router.resolve({ openid: 'ADM_P002', parkId: 'P002' }, rf.qr, base);
  const r2 = f.router.resolve({ openid: 'ADM_P002', parkId: 'P002' }, rf.qr,
    Object.assign({}, base, { standbyReachable: 'yes' }));
  assert(r1.error === 'ROUTE_CACHE_EXPIRED_STANDBY_UNREACHABLE', 'omitted standby not trusted');
  assert(r2.error === 'ROUTE_CACHE_EXPIRED_STANDBY_UNREACHABLE', 'non-boolean standby not trusted');
  return { omitted: r1.error, stringTrue: r2.error };
});

check('K33', '路由表发布/校验关键字段缺失或非法 → 拒绝', () => {
  const f = fixture(); const rf = routeFixture(f);
  const p1 = f.router.publishRouteTable({ version: 'RT-BAD', primary: {}, standby: { endpoint: 'https://b' } });
  assert(p1.error === 'INVALID_ROUTE_SPEC', 'missing primary endpoint rejected');
  const p2 = f.router.publishRouteTable({ version: 'RT-BAD2', ttlSec: 0,
    primary: { endpoint: 'https://a' }, standby: { endpoint: 'https://b' } });
  assert(p2.error === 'CONTRACT_FIELD_INVALID', 'ttlSec 0 rejected');
  const v1 = f.router.verifyRouteTable({ version: 'RT', epoch: 1, primary: { endpoint: 'https://a' }, standby: { endpoint: 'https://b' } });
  assert(v1.error === 'ROUTE_SIGNATURE_INVALID', 'missing sig rejected');
  return { badSpec: p1.error, badTtl: p2.error, missingSig: v1.error };
});

/* ---------- C14/C15 调度 ---------- */
check('K34', 'submitLeased 缺 opId → 拒绝不记账不执行', () => {
  const f = fixture();
  let ran = false;
  const req = Object.assign({}, f.sched.lease(), { payload: {} });
  const r = f.sched.submitLeased(f.wr('P002'), 'taskExec', req, () => { ran = true; return { ok: true }; });
  assert(r.error === 'CONTRACT_FIELD_REQUIRED' && r.field === 'opId' && ran === false, 'missing opId rejected');
  assert(Object.keys(f.ctx.ops).length === 0, 'no ledger entry');
  return { error: r.error, ran, ops: Object.keys(f.ctx.ops).length };
});

check('K35', 'submitLeased payload 缺/非普通对象 → 拒绝不记账不执行', () => {
  const f = fixture();
  let ran = false;
  const base = Object.assign({}, f.sched.lease(), { opId: 'k35' });
  const r1 = f.sched.submitLeased(f.wr('P002'), 'taskExec', base, () => { ran = true; return { ok: true }; });
  const r2 = f.sched.submitLeased(f.wr('P002'), 'taskExec', Object.assign({}, base, { payload: [] }),
    () => { ran = true; return { ok: true }; });
  assert(r1.error === 'CONTRACT_FIELD_REQUIRED' && r1.field === 'payload', 'missing payload rejected');
  assert(r2.error === 'CONTRACT_FIELD_REQUIRED' && r2.field === 'payload', 'array payload rejected');
  assert(ran === false && Object.keys(f.ctx.ops).length === 0, 'no execution/ledger');
  return { missing: r1.error, array: r2.error, ran };
});

check('K36', 'submitLeased 缺/过期 site-epoch 写任期 → STALE_WRITE_LEASE', () => {
  const f = fixture();
  let ran = false;
  const r1 = f.sched.submitLeased(f.wr('P002'), 'taskExec', { opId: 'k36-a', payload: {} }, () => { ran = true; return { ok: true }; });
  const r2 = f.sched.submitLeased(f.wr('P002'), 'taskExec', { opId: 'k36-b', payload: {}, site: 'B', epoch: 1 }, () => { ran = true; return { ok: true }; });
  assert(r1.error === 'STALE_WRITE_LEASE' && r2.error === 'STALE_WRITE_LEASE', 'missing/stale lease rejected');
  assert(ran === false && Object.keys(f.ctx.ops).length === 0, 'no execution/ledger');
  return { missing: r1.error, staleSite: r2.error, ran };
});

check('K37', 'verifyIndependentSites faultDomain 缺失 → CONTRACT_FIELD_REQUIRED', () => {
  const f = fixture();
  assert(f.sched.verifyIndependentSites().ok, 'default sites independent');
  f.ctx.sites.B.faultDomain = '';
  const r = f.sched.verifyIndependentSites();
  assert(r.error === 'CONTRACT_FIELD_REQUIRED' && r.field === 'faultDomain', 'missing faultDomain rejected');
  return { error: r.error, field: r.field };
});

check('K38', 'failover 要求组件任期但缺 api 组件 → COMPONENT_SET_INCOMPLETE 不切换', () => {
  const f = fixture();
  f.ctx.sites.A.health = 'down';
  const L = { site: 'A', epoch: f.ctx.epoch };
  const r1 = f.sched.failover(f.cp('P002'), 'k38', { requireComponentLeases: true,
    componentLeases: [{ component: 'timer', site: L.site, epoch: L.epoch }, { component: 'consumer', site: L.site, epoch: L.epoch }] });
  const r2 = f.sched.failover(f.cp('P002'), 'k38b', { requireComponentLeases: true });
  assert(r1.error === 'COMPONENT_SET_INCOMPLETE' && r2.error === 'COMPONENT_SET_INCOMPLETE', 'missing components rejected');
  assert(f.ctx.activeSite === 'A' && f.ctx.epoch === 1, 'no switch occurred');
  return { missingApi: r1.error, omittedList: r2.error, activeSite: f.ctx.activeSite };
});

check('K39', 'consistentSwitch 组件缺省/空/缺项/混任期 → 拒绝', () => {
  const f = fixture();
  const r1 = f.sched.consistentSwitch(f.cp('P002'), []);
  const r2 = f.sched.consistentSwitch(f.cp('P002'), undefined);
  const r3 = f.sched.consistentSwitch(f.cp('P002'), [
    { component: 'api', site: 'A', epoch: 1 }, { component: 'timer', site: 'A', epoch: 1 },
    { component: 'consumer', site: 'B', epoch: 1 }]);
  const r4 = f.sched.consistentSwitch(f.cp('P002'), [
    { component: 'api', site: 'A', epoch: 1 }, { component: 'timer', site: 'A', epoch: 1 },
    { component: 'timer', site: 'A', epoch: 1 }]);
  assert(r1.error === 'COMPONENT_SET_INCOMPLETE' && r2.error === 'COMPONENT_SET_INCOMPLETE', 'empty/undefined rejected');
  assert(r3.error === 'LEASE_INCONSISTENT', 'mixed site rejected');
  assert(r4.error === 'COMPONENT_SET_INCOMPLETE', 'duplicate/missing component rejected');
  return { empty: r1.error, undef: r2.error, mixed: r3.error, dup: r4.error };
});

/* ---------- C16 卡片 ---------- */
check('K40', 'publishCard active 非严格 true/空 key/空 items → 拒绝', () => {
  const f = fixture();
  const r1 = f.cards.publishCard(f.pub('P002'), 'fire.new', '1', [{ id: 'c9', lv: 'A', t: '新条款[V1]' }], 'yes');
  const r2 = f.cards.publishCard(f.pub('P002'), '', '1', [{ id: 'c9', lv: 'A', t: '新条款[V1]' }], true);
  const r3 = f.cards.publishCard(f.pub('P002'), 'fire.new', '1', [], true);
  assert(r1.error === 'CARD_NOT_ACTIVATED', 'truthy active not accepted');
  assert(r2.error === 'CARD_VERSION_INVALID' && r3.error === 'CARD_VERSION_INVALID', 'empty key/items rejected');
  assert(!f.ctx.cards['fire.new'], 'no card published');
  return { truthyActive: r1.error, emptyKey: r2.error, emptyItems: r3.error };
});

check('K41', 'recordCheck 缺 cardKey/未订阅卡 → CARD_NOT_SUBSCRIBED', () => {
  const f = fixture();
  const r1 = f.cards.recordCheck(f.wr('P002'), '', { note: 'x' });
  const r2 = f.cards.recordCheck(f.wr('P002'), 'unknown.card', { note: 'x' });
  assert(r1.error === 'CARD_NOT_SUBSCRIBED' && r2.error === 'CARD_NOT_SUBSCRIBED', 'missing/unsubscribed rejected');
  assert(!f.ctx.data.P002 || !(f.ctx.data.P002.pp_checks || []).length, 'no check record written');
  return { emptyKey: r1.error, unsubscribed: r2.error };
});

/* ---------- 正例对照：普通可选业务字段不被强制 ---------- */
check('P01', '正例：submitRecord 普通可选业务字段可省略，仍正常通过', () => {
  const f = fixture();
  const r = f.data.submitRecord(f.wr('P002'), 'pp_hazards', { id: 'HZ-OPT', parkId: 'P002', status: 'open' }, 'p01-op');
  assert(r.ok && r.status === 'confirmed', 'optional business fields not forced');
  return { status: r.status, optionalOmitted: ['remark', 'photos', 'assignee'] };
});

check('P02', '正例：recordCheck 只带必填 id 的最简条款可发布并记录', () => {
  const f = fixture();
  const pub = f.cards.publishCard(f.pub('P002'), 'fire.min', '1', [{ id: 'c1', lv: 'A', t: '最简条款[V1]' }], true);
  const sub = f.cards.subscribe(f.wr('P002'), 'fire.min', '1');
  const rec = f.cards.recordCheck(f.wr('P002'), 'fire.min', { note: 'ok' });
  assert(pub.ok && sub.ok && rec.ok, 'minimal card works');
  return { published: pub.ok, subscribed: sub.ok, recorded: rec.ok };
});

const output = {
  suite: 'input-contract-negative',
  generatedAt: new Date().toISOString(),
  environment: 'offline-in-memory-synthesis (not cloud-verified)',
  contractFieldCount: C.FIELD_CONTRACT.length,
  summary: {
    total: cases.length,
    pass: cases.filter(c => c.status === 'PASS').length,
    fail: cases.filter(c => c.status === 'FAIL').length,
    ms: cases.reduce((a, c) => a + (c.ms || 0), 0),
  },
  fieldContract: C.FIELD_CONTRACT,
  cases,
};
fs.writeFileSync(path.join(__dirname, 'test-input-contract-results.json'), JSON.stringify(output, null, 2), 'utf8');
cases.forEach(c => {
  console.log((c.status === 'PASS' ? '[PASS] ' : '[FAIL] ') + c.id + ' ' + c.name +
    (c.status === 'PASS' ? ' → ' + JSON.stringify(c.evidence) : ' → ' + c.error));
});
console.log('SUMMARY: ' + output.summary.pass + '/' + output.summary.total + ' PASS');
process.exitCode = output.summary.fail ? 1 : 0;
