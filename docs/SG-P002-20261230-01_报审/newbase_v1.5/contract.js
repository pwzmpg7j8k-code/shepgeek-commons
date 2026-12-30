/**
 * V1.5 新基座 —— 安全关键字段输入契约（17:51 负责人裁定）
 * 统一强制校验与缺失默认拒绝（fail-closed）；普通可选非安全业务字段不在此强制。
 * 只做离线合成验证，不依赖也不修改 0.4.7.55 既有页面与云函数。
 */
'use strict';

const ENTITY_ALLOWLIST = [
  'point_index', 'pp_areas', 'pp_checks', 'pp_hazards', 'pp_logs', 'pp_tasks',
  'pp_attachments', 'pp_import_batches',
];
const DIRECTIONS = ['up', 'down'];
const CONTROL_PLANE_ACTIONS = ['failover', 'failback', 'consistentSwitch', 'staggeredUpgrade', 'classifyFault'];
const REQUIRED_COMPONENTS = ['api', 'timer', 'consumer'];

const isPlainObject = x => !!x && typeof x === 'object' && !Array.isArray(x);
const isNonEmptyString = x => typeof x === 'string' && x.trim().length > 0 && x === x.trim();
const isNonNegativeInt = x => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const isPositiveInt = x => typeof x === 'number' && Number.isSafeInteger(x) && x > 0;
const isBoolean = x => typeof x === 'boolean';

/** 统一字段契约清单：字段/来源/适用入口/是否必填/缺失与非法预期/负例编号 */
const FIELD_CONTRACT = [
  { id: 'C01', module: 'M4', field: 'opts.restoreEpoch', source: '端侧同步请求（初次握手仅取服务端可信当前纪元，禁止旧请求自动补成当前）',
    entry: 'm4.pull / m4.push', required: true, missingOrInvalid: '缺/null/空/非非负整数/与服务端当前纪元不等 → 拒绝，零写入零水位推进', negativeTest: 'K01,K02,K03,K04' },
  { id: 'C02', module: 'M4', field: 'op.restoreEpoch', source: '每条上推操作（禁止省略自动补当前纪元）',
    entry: 'm4.push ops[]', required: true, missingOrInvalid: '缺/null/空/非非负整数/与服务端当前纪元不等 → 拒绝，零写入零水位推进', negativeTest: 'K05,K06' },
  { id: 'C03', module: 'M4', field: 'op.localSeq', source: '端侧同步请求，每条上推操作',
    entry: 'm4.push ops[]', required: true, missingOrInvalid: '缺/null/空/非正整数/负数/越界/乱序/缺口 → 拒绝，零写入零水位推进', negativeTest: 'K07,K08,K09,K10' },
  { id: 'C04', module: 'M4', field: 'op.opId', source: '端侧同步请求，每条上推操作（全局唯一操作ID语义）',
    entry: 'm4.push / submitRecord / importTransactional', required: true, missingOrInvalid: '缺/null/空/非字符串 → 拒绝；同ID异动作/异载荷/跨园/跨namespace 明确拒绝且不泄露他园信息', negativeTest: 'K11,K12,K13' },
  { id: 'C05', module: 'M4', field: 'opts.accountId / opts.deviceId', source: '服务端登记绑定（openid→accountId→deviceIds），不接受客户端自报',
    entry: 'm4.pull / m4.push', required: true, missingOrInvalid: '任缺/空/非字符串或不在服务端绑定作用域 → 拒绝，禁止降级到全园共享水位', negativeTest: 'K14,K15,K16,K17' },
  { id: 'C06', module: 'M4', field: 'entity / direction', source: '请求参数 + 授权园区上下文',
    entry: 'm4.pull / m4.push / importTransactional / submitRecord', required: true, missingOrInvalid: '实体不在白名单或方向非 up/down → 拒绝；客户端自报 parkId 不得改变权限', negativeTest: 'K18,K19,K20' },
  { id: 'C07', module: 'M4', field: 'skipConflicted', source: '端侧同步请求',
    entry: 'm4.push', required: false, missingOrInvalid: '缺省/false 遇冲突停推；true 仅在冲突已可靠登记待裁定后才推进；非严格布尔一律拒绝', negativeTest: 'K21' },
  { id: 'C08', module: 'M4', field: 'backup bundle 关键结构与双哈希/可信源', source: '服务端备份登记与快照',
    entry: 'm4.restorePark', required: true, missingOrInvalid: 'parkId/schema/dataHash/hash/可信来源/关键结构字段缺失或非法 → 阻断且全局零变化；旧纪元日志不作新纪元同步来源', negativeTest: 'K22,K23' },
  { id: 'C09', module: 'M1', field: 'identity.active / parkIds / role', source: '服务端身份登记',
    entry: 'm1.registerIdentity / scopedPark', required: true, missingOrInvalid: 'role 非法、parkIds 空或含非法ID、active 非严格布尔 → 拒绝；停用身份一律 IDENTITY_DENIED；多园区缺指定一律 PARK_AMBIGUOUS', negativeTest: 'K24,K25,K26' },
  { id: 'C10', module: 'M1', field: 'guard(requireLease:false) 控制面授权', source: '服务端签发的控制面上下文',
    entry: 'm1.guard', required: true, missingOrInvalid: '业务写上下文显式跳过写任期校验 → 拒绝 TRUSTED_CONTROL_PLANE_REQUIRED；仅可信控制面操作例外', negativeTest: 'K27' },
  { id: 'C11', module: 'M2', field: 'opts.intent / opts.requestEpoch / opts.writeLease', source: '端侧扫码解析请求',
    entry: 'm2.resolve', required: true, missingOrInvalid: 'intent 非 read/write 拒绝；写入无当前有效写任期拒绝；requestEpoch 缺/非整数/落后当前纪元拒绝；首次只读握手须验可信签名路由表', negativeTest: 'K28,K29,K30,K31' },
  { id: 'C12', module: 'M2', field: 'opts.standbyReachable', source: '服务端健康探测',
    entry: 'm2.resolve', required: true, missingOrInvalid: '缺省或 false 一律视为不可达，不得当已健康放行；备用不可达且控制面故障仅安全离线降级', negativeTest: 'K32' },
  { id: 'C13', module: 'M2', field: 'routeTable 关键字段与签名', source: '服务端签名路由表',
    entry: 'm2.publishRouteTable / verifyRouteTable', required: true, missingOrInvalid: 'publish 缺 version/primary.endpoint/standby.endpoint 或类型非法 → 拒绝；verify 缺 epoch/ttlSec/issuedAt/version/sig 任一或类型非法 → 拒绝，不套用普通放行', negativeTest: 'K33' },
  { id: 'C14', module: 'M5', field: 'req.opId / req.payload / req.site / req.epoch', source: '调度任务请求',
    entry: 'm5.submitLeased', required: true, missingOrInvalid: 'opId 缺/空、payload 非普通对象、写任期缺或过期 → 拒绝，不记账不执行', negativeTest: 'K34,K35,K36' },
  { id: 'C15', module: 'M5', field: 'faultDomain / componentLeases', source: '服务端站点与组件任期报告',
    entry: 'm5.verifyIndependentSites / failover / failback / consistentSwitch', required: true, missingOrInvalid: 'faultDomain 缺失拒绝；组件报告缺省/空数组/缺 api|timer|consumer/不同任期 → 拒绝', negativeTest: 'K37,K38,K39' },
  { id: 'C16', module: 'M3', field: 'active / cardKey / version / items', source: '服务端卡片发布与订阅',
    entry: 'm3.publishCard / subscribe / recordCheck', required: true, missingOrInvalid: 'active !== true 拒绝；cardKey/version 空或非字符串、items 非法、未订阅卡 → 拒绝；普通可选显示说明字段不强制', negativeTest: 'K40,K41' },
];

function deny(error, scope, field, extra) {
  return Object.assign({ ok: false, error, scope, field }, extra || {});
}

function requireObject(obj, scope) {
  return isPlainObject(obj) ? null : deny('CONTRACT_FIELD_REQUIRED', scope, 'request', { expected: 'plain-object' });
}
function requireString(obj, field, scope) {
  if (!isNonEmptyString(obj[field])) return deny('CONTRACT_FIELD_REQUIRED', scope, field, { expected: 'non-empty-string' });
  return null;
}
function requireNonNegativeInt(obj, field, scope) {
  if (!isNonNegativeInt(obj[field])) return deny('CONTRACT_FIELD_INVALID', scope, field, { expected: 'non-negative-int' });
  return null;
}
function requirePositiveInt(obj, field, scope) {
  if (!isPositiveInt(obj[field])) return deny('CONTRACT_FIELD_INVALID', scope, field, { expected: 'positive-int' });
  return null;
}
function requireBoolean(obj, field, scope) {
  if (!isBoolean(obj[field])) return deny('CONTRACT_FIELD_REQUIRED', scope, field, { expected: 'boolean' });
  return null;
}

/** 恢复纪元严格校验：不允许未携带或旧请求自动补成当前 */
function checkRestoreEpoch(opts, ctx, pid, scope) {
  if (!isPlainObject(opts)) return deny('CONTRACT_FIELD_REQUIRED', scope, 'opts', { expected: 'plain-object' });
  const bad = requireNonNegativeInt(opts, 'restoreEpoch', scope);
  if (bad) return bad;
  const cur = ctx.restoreEpoch[pid] || 0;
  if (opts.restoreEpoch !== cur) return deny('STALE_RESTORE_EPOCH', scope, 'restoreEpoch', { current: cur, got: opts.restoreEpoch });
  return { ok: true, epoch: cur };
}

/** 服务端可验证的账号/设备作用域：任缺或不在登记绑定内一律拒绝，禁止降级到全园共享水位 */
function checkAccountDevice(opts, ctx, authCtx, scope) {
  const a = requireString(opts, 'accountId', scope);
  if (a) return a;
  const d = requireString(opts, 'deviceId', scope);
  if (d) return d;
  const binding = ctx.bindings && ctx.bindings[authCtx.openid];
  const accounts = isPlainObject(binding)
    ? (Array.isArray(binding.accounts) ? binding.accounts : [binding]) : [];
  const matched = accounts.find(a => isPlainObject(a) && a.accountId === opts.accountId &&
    Array.isArray(a.deviceIds) && a.deviceIds.indexOf(opts.deviceId) >= 0);
  if (!matched) {
    const hasAccount = accounts.some(a => isPlainObject(a) && a.accountId === opts.accountId);
    return hasAccount
      ? deny('DEVICE_SCOPE_DENIED', scope, 'deviceId', { openid: authCtx.openid })
      : deny('ACCOUNT_SCOPE_DENIED', scope, 'accountId', { openid: authCtx.openid });
  }
  return { ok: true, accountId: opts.accountId, deviceId: opts.deviceId };
}

function checkEntityDirection(entity, direction, scope) {
  if (ENTITY_ALLOWLIST.indexOf(entity) < 0) return deny('ENTITY_INVALID', scope, 'entity', { got: entity });
  if (DIRECTIONS.indexOf(direction) < 0) return deny('DIRECTION_INVALID', scope, 'direction', { got: direction });
  return { ok: true, entity, direction };
}

/** 客户端同步输入契约（pull/push 共用）：契约校验先于任何写入与水位推进 */
function validateSyncOpts(opts, ctx, pid, authCtx, scope) {
  const ep = checkRestoreEpoch(opts, ctx, pid, scope);
  if (!ep.ok) return ep;
  const sc = checkAccountDevice(opts, ctx, authCtx, scope);
  if (!sc.ok) return sc;
  if (opts.interruptAfter !== undefined) {
    const bad = requireNonNegativeInt(opts, 'interruptAfter', scope);
    if (bad) return bad;
  }
  return Object.assign({ ok: true }, ep, sc);
}

/** 单条上推操作输入契约（不含连续序号）：restoreEpoch/localSeq/opId/doc 必填且类型/作用域合法，失败须零写入 */
function validateOpContract(op, ctx, pid, epoch, scope) {
  const badObj = requireObject(op, scope + '.op');
  if (badObj) return badObj;
  const e = requireNonNegativeInt(op, 'restoreEpoch', scope + '.op');
  if (e) return e;
  if (op.restoreEpoch !== epoch) return deny('STALE_RESTORE_EPOCH', scope + '.op', 'restoreEpoch', { current: epoch, got: op.restoreEpoch });
  const seq = requirePositiveInt(op, 'localSeq', scope + '.op');
  if (seq) return seq;
  const opId = requireString(op, 'opId', scope + '.op');
  if (opId) return opId;
  const doc = requireObject(op.doc, scope + '.op.doc');
  if (doc) return doc;
  const id = requireString(op.doc, 'id', scope + '.op.doc');
  if (id) return id;
  // 文档园区归属由执行层 submitRecord 对授权 pid 强制校验；客户端自报 parkId 不得改变授权作用域
  return { ok: true };
}

/** 备份包关键结构契约：任何关键字段缺失或类型非法即阻断恢复 */
function validateBackupBundle(bundle, pid, scope) {
  const badObj = requireObject(bundle, scope);
  if (badObj) return badObj;
  if (bundle.parkId !== pid) return deny('INVALID_BACKUP_BUNDLE', scope, 'parkId');
  if (bundle.schema !== 'park-backup-v1') return deny('INVALID_BACKUP_BUNDLE', scope, 'schema');
  const needStr = ['dataHash', 'hash'];
  for (const f of needStr) {
    const bad = requireString(bundle, f, scope);
    if (bad) return bad;
  }
  const needObj = ['data', 'park', 'subs', 'confirmed', 'watermarks', 'deviceWatermarks', 'entitySeq', 'ops'];
  for (const f of needObj) {
    if (!isPlainObject(bundle[f])) return deny('INVALID_BACKUP_BUNDLE', scope, f, { expected: 'plain-object' });
  }
  const needArr = ['conflicts', 'decisions', 'changelog'];
  for (const f of needArr) {
    if (!Array.isArray(bundle[f])) return deny('INVALID_BACKUP_BUNDLE', scope, f, { expected: 'array' });
  }
  const needInt = ['seq', 'restoreEpoch'];
  for (const f of needInt) {
    const bad = requireNonNegativeInt(bundle, f, scope);
    if (bad) return bad;
  }
  return { ok: true };
}

module.exports = {
  ENTITY_ALLOWLIST, DIRECTIONS, CONTROL_PLANE_ACTIONS, REQUIRED_COMPONENTS, FIELD_CONTRACT,
  isPlainObject, isNonEmptyString, isNonNegativeInt, isPositiveInt, isBoolean,
  deny, requireObject, requireString, requireNonNegativeInt, requirePositiveInt, requireBoolean,
  checkRestoreEpoch, checkAccountDevice, checkEntityDirection, validateSyncOpts,
  validateOpContract, validateBackupBundle,
};
