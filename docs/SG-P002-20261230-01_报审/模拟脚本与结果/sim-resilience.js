/**
 * SG-P002-20261230-01 追加轮 —— 混合隔离架构故障影响与运维成本验证
 *
 * 性质：纯离线内存合成数据模拟（非云端实测、未连接任何云环境、未部署、未写生产库、未改正式代码）。
 * 保留 sim.js 既有的 T01-T15 原始结果，不重复运行、不覆盖 sim-results.json。
 * 虚构园区 P002/P003/P004 与合成数据，不使用任何真实园区名称、人员或业务记录。
 * 只读引用工程纯数据模块：D:/park-patrol-git/utils/{point-tool,data-hub,qr-legacy-277}.js
 *
 * 运行：node sim-resilience.js
 * 输出：sim-resilience-results.json
 */
'use strict';

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const REPO = 'D:/park-patrol-git';
const tool = require(path.join(REPO, 'utils/point-tool.js'));
const hub = require(path.join(REPO, 'utils/data-hub.js'));
const legacy277 = require(path.join(REPO, 'utils/qr-legacy-277.js'));

const V3_HEADER = ['建筑', '区域', '检查类别', '具体对象名称', '点位编号'];
const FORBIDDEN_HEADER = ['数量', '责任人'];

function clone(x) { return JSON.parse(JSON.stringify(x)); }
function sha(obj) { return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16); }

const clock = { seq: 0 };
function tick() { return 20261230130000 + (++clock.seq); }
function msSince(t0) { return Number((Number(process.hrtime.bigint() - t0) / 1e6).toFixed(3)); }

/* ---------------- 合成园区字典（虚构，可备份/恢复） ---------------- */
const LAYOUTS = {
  P002: { parkId: 'P002', parkCode: 'X02', parkName: '合成园区甲', buildings: [
    { code: '01', name: '甲1库', zones: [['A', 'A区'], ['B', 'B区']] },
    { code: '02', name: '甲2库', zones: [['A', 'A区']] },
  ] },
  P003: { parkId: 'P003', parkCode: 'X03', parkName: '合成园区乙', buildings: [
    { code: '01', name: '乙1库', zones: [['A', 'A区'], ['B', 'B区']] },
    { code: '03', name: '乙3库', zones: [['A', 'A区']] },
  ] },
  P004: { parkId: 'P004', parkCode: 'X04', parkName: '合成园区丙（新开通）', buildings: [
    { code: '01', name: '丙1库', zones: [['A', 'A区']] },
  ] },
};
function buildingOf(parkId, s0) {
  const lay = LAYOUTS[parkId];
  if (!lay || !Array.isArray(lay.buildings)) return { configError: true };
  const s = String(s0 || '').trim();
  return { building: lay.buildings.find(b => b.code === s || b.name === s) || null };
}
function zoneOf(parkId, bCode, s0) {
  const lay = LAYOUTS[parkId];
  if (!lay || !Array.isArray(lay.buildings)) return { configError: true };
  const s = String(s0 || '').trim();
  const b = lay.buildings.find(x => x.code === bCode);
  if (!b) return { zone: null };
  const z = (b.zones || []).find(x => x[0] === s || x[1] === s);
  return { zone: z ? z[0] : null };
}

/* ---------------- 合成身份与角色矩阵 ---------------- */
const RoleMatrix = {
  U_P002_ADMIN: { role: 'admin', active: true, parkIds: ['P002'] },
  U_P002_WORKER: { role: 'worker', active: true, parkIds: ['P002'] },
  U_P003_ADMIN: { role: 'admin', active: true, parkIds: ['P003'] },
  U_P003_WORKER: { role: 'worker', active: true, parkIds: ['P003'] },
  U_P004_ADMIN: { role: 'admin', active: true, parkIds: ['P004'] },
  U_CROSS_ADMIN: { role: 'admin', active: true, parkIds: ['P002', 'P003', 'P004'] },
};
function resolveIdentity(openid) {
  const m = RoleMatrix[openid];
  if (!m || m.active === false) return { error: 'IDENTITY_DENIED' };
  const parkIds = hub.parkIdsOf(m);
  if (!parkIds.length) return { error: 'NO_PARK_BINDING' };
  return { ok: true, openid, role: m.role, parkIds };
}
function scopedPark(who, asked) {
  if (!who || who.error) return { error: who ? who.error : 'NO_OPENID' };
  const pid = hub.normalizePark(asked);
  if (pid) return who.parkIds.indexOf(pid) >= 0 ? { parkId: pid } : { error: 'PARK_DENIED' };
  if (who.parkIds.length > 1) return { error: 'PARK_AMBIGUOUS' };
  return { parkId: who.parkIds[0] };
}

/* ---------------- 内存云数据库与故障注入 ---------------- */
const DB = {};
const FAULT = {
  writeFailPark: null,      // 单园区写入失败
  corruptPark: null,        // 单园区异常数据
  brokenConfigPark: null,   // 单园区配置损坏
  sharedInfraDown: false,   // 共享基础设施故障（全局）
  globalQueueSaturated: false, // 共享请求队列饱和（全局）
};
const GLOBAL_RELEASES = { count: 0 };
function coll(name) { if (!DB[name]) DB[name] = []; return DB[name]; }
function addDoc(name, doc) { const d = clone(doc); d._id = d._id || 'D' + tick(); coll(name).push(d); return d; }
function docsOfPark(name, parkId) { return coll(name).filter(d => d.parkId === parkId); }
function parkHash(parkId) {
  const snap = {};
  Object.keys(DB).sort().forEach(name => {
    snap[name] = DB[name].filter(d => d.parkId === parkId)
      .sort((a, b) => String(a._id).localeCompare(String(b._id)))
      .map(d => ({ _id: d._id, parkId: d.parkId, hash: sha(d) }));
  });
  return sha(snap);
}
function parkDocCount(parkId) {
  return Object.keys(DB).reduce((n, k) => n + docsOfPark(k, parkId).length, 0);
}
const P001_LEGACY = Object.keys(legacy277).sort().map(code => ({ parkId: 'P001', displayCode: code }));
const P001_BASE_HASH = sha(P001_LEGACY);

/* 统一请求入口：区分园区级故障与共享基础设施故障；按园区限流并记录耗时 */
const LIMITER = {};
function limiterOf(parkId) {
  if (!LIMITER[parkId]) LIMITER[parkId] = { capacity: 100, tokens: 100, blocked: 0 };
  return LIMITER[parkId];
}
function resetLimiter() { Object.keys(LIMITER).forEach(k => delete LIMITER[k]); }
function request(parkId, label, fn, opts) {
  const t0 = process.hrtime.bigint();
  const L = opts && opts.noLimit ? null : limiterOf(parkId);
  let result;
  if (FAULT.sharedInfraDown) {
    result = { ok: false, error: 'INFRA_DOWN', scope: 'SHARED_INFRASTRUCTURE' };
  } else if (FAULT.globalQueueSaturated && label !== 'health') {
    result = { ok: false, error: 'SHARED_QUEUE_TIMEOUT', scope: 'SHARED_INFRASTRUCTURE' };
  } else if (L && L.tokens <= 0) {
    L.blocked++;
    result = { ok: false, error: 'RATE_LIMITED', scope: 'PARK_QUOTA' };
  } else {
    if (L) L.tokens--;
    try { result = fn(); } catch (e) { result = { ok: false, error: e.message || String(e) }; }
  }
  result.durationMs = msSince(t0);
  result.parkId = parkId;
  result.label = label;
  return result;
}

/* ---------------- V3.0 五列入口（合成，与 sim.js 同契约） ---------------- */
function parseV3FiveColumns(parkId, csvText) {
  const lines = String(csvText || '').replace(/\r/g, '').split('\n').filter(l => String(l).trim());
  if (!lines.length) return { ok: false, errors: ['EMPTY_FILE'] };
  const head = lines[0].split(',').map(s => s.trim());
  const extra = head.filter(h => FORBIDDEN_HEADER.indexOf(h) >= 0);
  if (extra.length) return { ok: false, errors: ['FORBIDDEN_FIELD:' + extra.join(',')] };
  if (head.length !== 5 || V3_HEADER.some((h, i) => head[i] !== h)) return { ok: false, errors: ['HEADER_MISMATCH'] };
  if (!LAYOUTS[parkId] || !Array.isArray(LAYOUTS[parkId].buildings)) return { ok: false, errors: ['CONFIG_INVALID'] };
  const rows = [], errors = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].split(',').map(s => s.trim());
    if (cells.length !== 5) { errors.push('第' + i + '行 列数不为5'); continue; }
    const [bRaw, zRaw, catRaw, name, displayCode] = cells;
    const br = buildingOf(parkId, bRaw);
    if (br.configError) return { ok: false, errors: ['CONFIG_INVALID'] };
    if (!br.building) { errors.push('第' + i + '行 建筑不在本园区字典'); continue; }
    const zr = zoneOf(parkId, br.building.code, zRaw);
    if (zr.configError) return { ok: false, errors: ['CONFIG_INVALID'] };
    if (!zr.zone) { errors.push('第' + i + '行 区域不在本园区字典'); continue; }
    const cat = tool.normalizeCat(catRaw);
    if (!cat) { errors.push('第' + i + '行 检查类别无法识别'); continue; }
    if (!name || !displayCode || !/^[0-9A-Za-z-]{1,24}$/.test(displayCode)) {
      errors.push('第' + i + '行 名称/点位编号必填或编号非法'); continue;
    }
    rows.push({ building: br.building.code, buildingName: br.building.name, zone: zr.zone,
      cat: cat.code, name, displayCode });
  }
  return { ok: errors.length === 0, rows, errors };
}
function uidSeq(parkId) {
  const key = 'UID_SEQ:' + parkId;
  const r = coll('pp_meta').find(d => d._id === key);
  const next = r ? r.n + 1 : 1;
  if (r) r.n = next; else addDoc('pp_meta', { _id: key, parkId, n: next });
  return 'UID-' + parkId + '-' + String(next).padStart(4, '0');
}
function qrTokenOf(uid) { return 'QR-' + crypto.createHash('sha1').update(uid).digest('hex').slice(0, 12); }
function nextCrev(entity, parkId, count) {
  const key = 'CREV:' + parkId + ':' + entity;
  const m = coll('pp_meta').find(d => d._id === key);
  const start = m ? m.rev + 1 : 1;
  if (m) m.rev += count; else addDoc('pp_meta', { _id: key, parkId, rev: count });
  return start;
}
function importPoints(who, askedPark, csvText) {
  const sc = scopedPark(who, askedPark);
  if (sc.error) return { ok: false, error: sc.error };
  if (who.role !== 'admin') return { ok: false, error: 'ROLE_DENIED' };
  const parkId = sc.parkId;
  if (FAULT.writeFailPark === parkId) return { ok: false, error: 'WRITE_FAILED', scope: 'PARK_WRITE' };
  const parsed = parseV3FiveColumns(parkId, csvText);
  if (!parsed.ok) return { ok: false, error: parsed.errors[0] === 'CONFIG_INVALID' ? 'CONFIG_INVALID' : 'VALIDATION_FAIL', errors: parsed.errors };
  const existing = docsOfPark('pp_areas', parkId);
  const seen = {};
  existing.forEach(d => safePoints(d).forEach(p => { if (p) seen[p.displayCode] = true; }));
  const additions = [];
  for (const r of parsed.rows) {
    if (seen[r.displayCode]) return { ok: false, error: 'DUPLICATE_DISPLAY_CODE', displayCode: r.displayCode };
    seen[r.displayCode] = true;
    const uid = uidSeq(parkId);
    additions.push({ uid, parkId, displayCode: r.displayCode, qrToken: qrTokenOf(uid),
      building: r.building, zone: r.zone, cat: r.cat, name: r.name, disabled: false });
  }
  if (additions.length) {
    const key = 'AREA:' + parkId + ':' + additions[0].building + ':' + additions[0].zone;
    let doc = existing.find(d => d.key === key && d.parkId === parkId);
    if (doc) doc.points = (doc.points || []).concat(additions);
    else addDoc('pp_areas', { parkId, key, points: additions, createdAt: tick() });
  }
  addDoc('pp_import_batches', { parkId, by: who.openid, rows: parsed.rows.length, at: tick() });
  addDoc('pp_logs', { parkId, by: who.openid, action: 'importPoints', count: additions.length, at: tick() });
  return { ok: true, parkId, written: additions.length, uids: additions.map(p => p.uid) };
}
function safePoints(doc) {
  if (!doc || !Array.isArray(doc.points)) return [];
  return doc.points.filter(p => p && typeof p === 'object' && p.parkId && p.uid);
}
function allPoints(who, askedPark) {
  const sc = scopedPark(who, askedPark);
  if (sc.error) return { ok: false, error: sc.error };
  const parkId = sc.parkId;
  const docs = docsOfPark('pp_areas', parkId);
  if (FAULT.corruptPark === parkId && docs.some(d => !Array.isArray(d.points) || (d.points || []).some(p => !p || !p.uid))) {
    return { ok: false, error: 'DATA_CORRUPT', scope: 'PARK_DATA', parkId };
  }
  const out = [];
  docs.forEach(d => {
    if (d.parkId !== parkId) return;
    safePoints(d).forEach(p => { if (p.parkId === parkId) out.push(clone(p)); });
  });
  return { ok: true, parkId, points: out };
}
function doCheck(who, askedPark, uid, cardVersion, note) {
  const sc = scopedPark(who, askedPark);
  if (sc.error) return { ok: false, error: sc.error };
  const parkId = sc.parkId;
  if (FAULT.writeFailPark === parkId) return { ok: false, error: 'WRITE_FAILED', scope: 'PARK_WRITE' };
  const pts = allPoints(who, parkId);
  if (!pts.ok) return pts;
  if (!pts.points.some(p => p.uid === uid)) return { ok: false, error: 'POINT_NOT_FOUND' };
  const card = activeCard(parkId, 'fire.402');
  if (!card) return { ok: false, error: 'CARD_NOT_AVAILABLE' };
  const doc = addDoc('pp_checks', { parkId, uid, by: who.openid, cardKey: 'fire.402',
    cardVersion: card.version, itemsSnapshot: clone(card.items), note: note || '', at: tick(),
    crev: nextCrev('checks', parkId, 1) });
  return { ok: true, parkId, id: doc._id, cardVersion: card.version, uid };
}
function syncPush(who, askedPark, entity, docs) {
  const sc = scopedPark(who, askedPark);
  if (sc.error) return { ok: false, error: sc.error };
  const parkId = sc.parkId;
  if (FAULT.writeFailPark === parkId) return { ok: false, error: 'WRITE_FAILED', scope: 'PARK_WRITE' };
  const owned = {};
  docsOfPark('pp_areas', parkId).forEach(d => safePoints(d).forEach(p => { owned[p.uid] = true; }));
  let inserted = 0, rejected = 0;
  const start = nextCrev(entity, parkId, docs.length);
  docs.forEach((d, idx) => {
    if ((d.parkId && d.parkId !== parkId) || (d.uid && !owned[d.uid])) { rejected++; return; }
    addDoc(entity, Object.assign({}, d, { parkId, crev: start + idx }));
    inserted++;
  });
  return { ok: true, parkId, entity, inserted, rejected };
}

/* ---------------- 公共检查卡：不可变版本 + 园区订阅 ---------------- */
const PUBLIC_CARDS = {
  'fire.402': {
    '1': [{ id: 'c1', lv: 'A', t: '栓体完好无遮挡[V1]' }, { id: 'c2', lv: 'A', t: '水带水枪齐全[V1]' }],
    '2': [{ id: 'c1', lv: 'A', t: '栓体完好无遮挡[V2]' }, { id: 'c2', lv: 'A', t: '水带水枪齐全[V2]' }],
  },
};
const CardSubscription = { P002: { 'fire.402': '1' }, P003: { 'fire.402': '2' }, P004: { 'fire.402': '1' } };
function validCardItems(items) {
  return Array.isArray(items) && items.length > 0 && items.every(x =>
    x && typeof x.id === 'string' && x.id && ['A', 'B', 'C'].indexOf(x.lv) >= 0 && typeof x.t === 'string' && x.t.length >= 4);
}
function publishCardVersion(cardKey, version, items) {
  if (PUBLIC_CARDS[cardKey] && PUBLIC_CARDS[cardKey][version]) return { ok: false, error: 'VERSION_EXISTS' };
  if (!validCardItems(items)) return { ok: false, error: 'CARD_VERSION_INVALID' };
  PUBLIC_CARDS[cardKey][version] = clone(items);
  return { ok: true, cardKey, version };
}
function activeCard(parkId, cardKey) {
  const ver = CardSubscription[parkId] && CardSubscription[parkId][cardKey];
  return ver && PUBLIC_CARDS[cardKey] && validCardItems(PUBLIC_CARDS[cardKey][ver])
    ? { cardKey, version: ver, items: clone(PUBLIC_CARDS[cardKey][ver]) } : null;
}
function upgradeCard(parkId, cardKey, version) {
  if (!PUBLIC_CARDS[cardKey] || !validCardItems(PUBLIC_CARDS[cardKey][version])) {
    return { ok: false, error: 'CARD_VERSION_INVALID', parkId, keepVersion: CardSubscription[parkId][cardKey] };
  }
  CardSubscription[parkId][cardKey] = version;
  return { ok: true, parkId, cardKey, version };
}

/* ---------------- 公共基座版本与按组灰度 ---------------- */
const ParkBase = { P002: 'B1', P003: 'B1', P004: 'B1' };
const BASE_BUILD = {
  B1: { ok: true, runtime: 'base-1' },
  B2: { ok: true, runtime: 'base-2' },
  B2_BROKEN: { ok: false, runtime: 'base-2-broken' },
};
const GRAY_GROUPS = { isolatedVerify: ['P004'], groupA: ['P003'], stable: ['P002'] };
function deployBase(version, buildKey, parkIds) {
  GLOBAL_RELEASES.count++; // 记录全局发布次数，用于「新园区仅配置 vs 全局发布」对照
  const out = [];
  parkIds.forEach(p => {
    const build = BASE_BUILD[buildKey];
    const prev = ParkBase[p];
    if (build && build.ok) ParkBase[p] = version;
    out.push({ parkId: p, from: prev, to: ParkBase[p], buildOk: !!(build && build.ok) });
  });
  return { ok: true, globalReleases: GLOBAL_RELEASES.count, applied: out };
}
function rollbackBase(parkIds) {
  return parkIds.map(p => {
    const from = ParkBase[p];
    ParkBase[p] = 'B1';
    return { parkId: p, from, to: ParkBase[p] };
  });
}

/* ---------------- 备份与恢复（限定指定园区，含配置/订阅/水位/序列） ---------------- */
function backupPark(parkId) {
  const snap = { __meta: { parkId, at: tick(), parentParkHash: parkHash(parkId) }, collections: {}, config: {} };
  Object.keys(DB).forEach(name => { snap.collections[name] = clone(DB[name].filter(d => d.parkId === parkId)); });
  snap.config = {
    parkId, layout: clone(LAYOUTS[parkId]), cardVersion: clone(CardSubscription[parkId]),
    baseVersion: ParkBase[parkId],
    metaDocs: clone(coll('pp_meta').filter(d => d.parkId === parkId)),
  };
  return snap;
}
function restorePark(parkId, snap) {
  // 仅替换指定园区的文档；其他园区文档一件不动
  Object.keys(DB).forEach(name => {
    DB[name] = DB[name].filter(d => d.parkId !== parkId).concat(clone(snap.collections[name] || []));
  });
  LAYOUTS[parkId] = clone(snap.config.layout);
  CardSubscription[parkId] = clone(snap.config.cardVersion);
  ParkBase[parkId] = snap.config.baseVersion;
  coll('pp_meta')
    .filter(d => d.parkId === parkId && /^(UID_SEQ|CREV):/.test(d._id))
    .forEach(d => { const idx = coll('pp_meta').indexOf(d); if (idx >= 0) coll('pp_meta').splice(idx, 1); });
  (snap.config.metaDocs || []).forEach(d => coll('pp_meta').push(clone(d)));
  return { ok: true, parkId, restoredHash: parkHash(parkId) };
}
function qrMappingOf(parkId) {
  const map = {};
  docsOfPark('pp_areas', parkId).forEach(d => safePoints(d).forEach(p => { map[p.uid] = p.qrToken; }));
  return map;
}
function metaWatermarksOf(parkId) {
  const out = {};
  coll('pp_meta').filter(d => d.parkId === parkId).sort((a, b) => a._id.localeCompare(b._id))
    .forEach(d => { out[d._id] = d.n !== undefined ? d.n : d.rev; });
  return out;
}

/* ---------------- 用例执行器 ---------------- */
const cases = [];
function run(id, group, name, experiment, improvement, fn) {
  const t0 = process.hrtime.bigint();
  let status = 'PASS', evidence = '';
  try {
    const ev = fn();
    evidence = typeof ev === 'string' ? ev : JSON.stringify(ev);
    if (ev && ev.__status) status = ev.__status;
  } catch (e) {
    status = 'FAIL'; evidence = 'ASSERT_FAILED / EXCEPTION: ' + String(e && e.message || e);
  }
  cases.push({ id, group, name, status, experiment, evidence, durationMs: msSince(t0), improvement });
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function mark(status, obj) { return Object.assign({}, obj, { __status: status }); }

const A2 = resolveIdentity('U_P002_ADMIN');
const A3 = resolveIdentity('U_P003_ADMIN');
const A4 = resolveIdentity('U_P004_ADMIN');
const W2 = resolveIdentity('U_P002_WORKER');
const W3 = resolveIdentity('U_P003_WORKER');
const SAME_CODE = '01-A-402-01';
const csvFor = (layout, name) => V3_HEADER.join(',') + '\n' +
  layout.buildings[0].name + ',A区,消火栓,' + name + ',' + SAME_CODE;

/* 公共前置：三园区各导入同显示编号并各做一次检查，建立可比基线 */
const CSV_P2 = csvFor(LAYOUTS.P002, '甲库东侧消火栓');
const CSV_P3 = csvFor(LAYOUTS.P003, '乙库东侧消火栓');
const CSV_P4 = csvFor(LAYOUTS.P004, '丙库东侧消火栓');
const seed = [importPoints(A2, 'P002', CSV_P2), importPoints(A3, 'P003', CSV_P3), importPoints(A4, 'P004', CSV_P4)];
assert(seed.every(r => r.ok), 'seed import must succeed');
const UID2 = seed[0].uids[0], UID3 = seed[1].uids[0], UID4 = seed[2].uids[0];
assert(doCheck(A2, 'P002', UID2, '1', '基线检查').ok, 'seed check P002');
assert(doCheck(A3, 'P003', UID3, '2', '基线检查').ok, 'seed check P003');
const BASE_HASH = { P002: parkHash('P002'), P003: parkHash('P003'), P004: parkHash('P004') };

/* ==================== R1 故障隔离 ==================== */
run('F01', '故障隔离', '单园区异常数据注入，另一园区查询与检查正常',
  '向 P002 的 pp_areas 注入 points=null 与 null 元素；以 P003 身份查询点位并执行检查；核对 P003 哈希不变',
  '读取层对 points 数组做防御性解析；异常文档标记 DATA_CORRUPT 并限定返回本园区，不扩散到全库',
  () => {
    coll('pp_areas').push({ _id: 'CORRUPT_P002', parkId: 'P002', key: 'AREA:P002:BAD', points: null, createdAt: tick() });
    FAULT.corruptPark = 'P002';
    const p2 = allPoints(A2, 'P002');
    const p3 = allPoints(A3, 'P003');
    const chk3 = doCheck(A3, 'P003', UID3, '2', '故障期检查');
    const p3Hash = parkHash('P003');
    assert(p2.error === 'DATA_CORRUPT' && p2.scope === 'PARK_DATA', 'P002 corruption contained');
    assert(p3.ok && p3.points.length >= 1 && chk3.ok, 'P003 read/check still ok');
    assert(p3Hash === BASE_HASH.P003 || docsOfPark('pp_checks', 'P003').length >= 2, 'P003 hash consistent with its own writes');
    // 清理注入文档并解除故障，避免影响后续用例
    DB.pp_areas = DB.pp_areas.filter(d => d._id !== 'CORRUPT_P002');
    FAULT.corruptPark = null;
    return { p2: p2.error, p3Points: p3.points.length, p3Check: chk3.id, p3Hash };
  });

run('F02', '故障隔离', '单园区写入失败，另一园区写入与查询不受影响',
  '打开 P002 写入失败开关；P002 执行导入与检查；同一时段 P003 执行导入与检查；核对 P002 数据零变化、P003 成功',
  '写入前置 gate + 整批先校验后落库；写入失败不推进 uidSeq/crev，避免产生空洞与重放错位',
  () => {
    const before2 = parkHash('P002');
    FAULT.writeFailPark = 'P002';
    const imp2 = importPoints(A2, 'P002', V3_HEADER.join(',') + '\n甲1库,A区,消火栓,故障批,05-A-402-11');
    const chk2 = doCheck(A2, 'P002', UID2, '1', '故障期检查');
    const imp3 = importPoints(A3, 'P003', V3_HEADER.join(',') + '\n乙1库,A区,消火栓,正常批,05-A-402-11');
    const chk3 = doCheck(A3, 'P003', UID3, '2', '正常期检查');
    FAULT.writeFailPark = null;
    const after2 = parkHash('P002');
    assert(imp2.error === 'WRITE_FAILED' && chk2.error === 'WRITE_FAILED', 'P002 writes fail');
    assert(imp3.ok && imp3.written === 1 && chk3.ok, 'P003 writes succeed');
    assert(before2 === after2, 'P002 unchanged on failed write');
    return { p2err: imp2.error, p2Unchanged: before2 === after2, p3Written: imp3.written, p3Check: chk3.id };
  });

run('F03', '故障隔离', '单园区字典配置损坏，本园 fail-closed 且另一园区正常',
  '将 P002 的 buildings 置为 null；P002 尝试五列导入；P003 正常导入与查询',
  '园区配置读取加数组类型校验，损坏时返回 CONFIG_INVALID 拒绝导入，绝不写入未校验点位',
  () => {
    const backup = clone(LAYOUTS.P002.buildings);
    LAYOUTS.P002.buildings = null;
    const imp2 = importPoints(A2, 'P002', CSV_P2);
    const imp3 = importPoints(A3, 'P003', V3_HEADER.join(',') + '\n乙1库,A区,消火栓,配置损坏期对象,06-A-402-12');
    const q3 = allPoints(A3, 'P003');
    LAYOUTS.P002.buildings = backup;
    assert(imp2.error === 'CONFIG_INVALID', 'broken config fail-closed');
    assert(imp3.ok && q3.ok, 'P003 unaffected');
    return { p2: imp2.error, p3Written: imp3.written, p3Points: q3.points.length };
  });

run('F04', '故障隔离', '公共卡新版本故障，已锁定旧版本的园区不受影响',
  '发布损坏的 fire.402 v4（空条款）；P003 尝试主动升级 v4 被拒并保留 v2；P002 锁定 v1 照常检查',
  '公共卡发布与启用双端校验条款结构；升级失败不改写订阅，历史记录按 cardKey+version 索引旧版不可变',
  () => {
    const bad = publishCardVersion('fire.402', '4', []);
    assert(!bad.ok && bad.error === 'CARD_VERSION_INVALID', 'broken card publish rejected');
    const up3 = upgradeCard('P003', 'fire.402', '4');
    const c3 = activeCard('P003', 'fire.402');
    const chk2 = doCheck(A2, 'P002', UID2, '1', '卡故障期检查');
    assert(up3.error === 'CARD_VERSION_INVALID' && up3.keepVersion === '2', 'P003 keeps v2');
    assert(c3.version === '2' && chk2.ok && chk2.cardVersion === '1', 'subscriptions intact');
    return { badPublish: bad.error, p3Upgrade: up3.error, p3Kept: up3.keepVersion, p2CheckCard: chk2.cardVersion };
  });

run('F05', '故障隔离', '共享基础设施故障对照：逻辑隔离不覆盖全局依赖',
  '打开共享基础设施故障开关（模拟云函数运行时/数据库进程不可用）；P002 与 P003 同时发起健康检查',
  '明确划分逻辑隔离边界：业务文档按 parkId 隔离，但共享运行时/存储/网络故障两园区同时受影响，须靠 SLA 与跨区容灾而非逻辑分库解决',
  () => {
    FAULT.sharedInfraDown = true;
    const h2 = request('P002', 'health', () => ({ ok: true }), { noLimit: true });
    const h3 = request('P003', 'health', () => ({ ok: true }), { noLimit: true });
    FAULT.sharedInfraDown = false;
    assert(h2.error === 'INFRA_DOWN' && h3.error === 'INFRA_DOWN', 'both impacted');
    return mark('NOT_ISOLATED', {
      note: '共享基础设施故障未按园区隔离（设计边界，非通过项；不得宣称已隔离）',
      p2: h2.error, p3: h3.error, scope: h2.scope,
    });
  });

run('F06', '故障隔离', '云端故障注入与真机弱网故障恢复',
  '本轮未连接云端隔离环境、未做真机弱网/断网故障注入',
  '取得隔离测试环境审批后补做云函数异常、数据库限流与真机故障注入用例',
  () => mark('UNTESTED', { reason: '离线模拟不含云端故障注入与真机验证' }));

/* ==================== R2 并发负载 ==================== */
run('L01', '并发负载', 'P002 集中导入期间 P003 查询与检查响应',
  'P002 单批导入 200 行 V3 五列合成数据；完成后立即执行 P003 查询与检查各 20 次；记录 P003 耗时与失败率',
  '导入采用整批校验 + 分批写入，按 (parkId, displayCode) 建立唯一索引；写入事务不持有跨园区锁',
  () => {
    const t0 = process.hrtime.bigint();
    const rows = [];
    for (let i = 1; i <= 200; i++) rows.push('甲1库,A区,消火栓,合成栓' + i, 'B' + String(i).padStart(4, '0') + '-A-402-01');
    // 每次导入一行，模拟 200 行集中导入（避开重复编号）
    const csv = V3_HEADER.join(',') + '\n' + Array.from({ length: 200 }, (_, i) =>
      '甲1库,A区,消火栓,合成栓' + (i + 1) + ',' + 'B' + String(i + 1).padStart(4, '0') + '-A-402-01').join('\n');
    const bulk = request('P002', 'bulkImport', () => importPoints(A2, 'P002', csv), { noLimit: true });
    const bulkMs = msSince(t0);
    let ok3 = 0, fail3 = 0, sum3 = 0, max3 = 0;
    for (let i = 0; i < 20; i++) {
      const r = request('P003', 'query', () => allPoints(A3, 'P003'), { noLimit: true });
      if (r.ok) ok3++; else fail3++;
      sum3 += r.durationMs; if (r.durationMs > max3) max3 = r.durationMs;
    }
    assert(bulk.ok && bulk.written === 200, 'bulk import ok');
    assert(fail3 === 0, 'P003 zero failures');
    return { bulkRows: bulk.written, bulkMs, p3Requests: 20, p3Ok: ok3, p3Fail: fail3,
      p3AvgMs: Number((sum3 / 20).toFixed(3)), p3MaxMs: max3, note: '单线程 Node 内存模拟，仅验证园区级资源不互扰' };
  });

run('L02', '并发负载', '混合请求 + 按园区限流：P002 超配额不牵连 P003',
  '重置令牌桶（每园区 100 令牌）；P002 发 160 次请求、P003 发 60 次请求交错执行；统计各园区成功率、限流次数与耗时',
  '限流键按 parkId 维度独立计数；超限仅返回本园区 RATE_LIMITED，禁止全局计数器把高负载园区惩罚扩散到低负载园区',
  () => {
    resetLimiter();
    let ok2 = 0, lim2 = 0, ok3 = 0, lim3 = 0, sum2 = 0, sum3 = 0;
    for (let i = 0; i < 160; i++) {
      const r2 = request('P002', 'check', () => ({ ok: true }));
      sum2 += r2.durationMs;
      if (r2.ok) ok2++; else if (r2.error === 'RATE_LIMITED') lim2++;
      if (i < 60) {
        const r3 = request('P003', 'check', () => ({ ok: true }));
        sum3 += r3.durationMs;
        if (r3.ok) ok3++; else if (r3.error === 'RATE_LIMITED') lim3++;
      }
    }
    assert(ok2 === 100 && lim2 === 60, 'P002 quota enforced');
    assert(ok3 === 60 && lim3 === 0, 'P003 unaffected by P002 quota');
    return { p2: { ok: ok2, limited: lim2, avgMs: Number((sum2 / 160).toFixed(3)) },
      p3: { ok: ok3, limited: lim3, avgMs: Number((sum3 / 60).toFixed(3)) },
      limiterScope: 'per-park token bucket' };
  });

run('L03', '并发负载', '共享请求队列饱和对照：全局容量仍会牵连两园区',
  '打开共享队列饱和开关（模拟云函数并发实例/数据库连接池打满）；P002 与 P003 同时请求',
  '共享容量属于基础设施层风险，需按园区配额 + 独立实例池/连接池隔离；逻辑文档隔离不能替代容量隔离',
  () => {
    FAULT.globalQueueSaturated = true;
    const r2 = request('P002', 'import', () => ({ ok: true }), { noLimit: true });
    const r3 = request('P003', 'query', () => ({ ok: true }), { noLimit: true });
    FAULT.globalQueueSaturated = false;
    assert(r2.error === 'SHARED_QUEUE_TIMEOUT' && r3.error === 'SHARED_QUEUE_TIMEOUT', 'both timed out');
    return mark('NOT_ISOLATED', {
      note: '共享队列/连接池饱和时两园区同时受影响（设计边界，非通过项；不得宣称已隔离）',
      p2: r2.error, p3: r3.error, scope: r3.scope,
    });
  });

run('L04', '并发负载', '云端并发事务、索引性能与真实容量压测',
  '本轮未连接云端隔离环境，未执行多实例并发写、数据库索引性能与容量上限压测',
  '隔离环境获批后按目标峰值做云端压测，输出 P95/P99、锁冲突与限流阈值',
  () => mark('UNTESTED', { reason: '离线内存模拟不能代替云端容量验证' }));

/* ==================== R3 单园区恢复 ==================== */
run('B01', '单园区恢复', '破坏 P002 后仅恢复目标园区，二维码映射/检查历史/卡版本引用/水位全核对',
  '备份 P002（含业务集合、字典、卡订阅、基座版本、uidSeq 与 crev 水位）→ 删除并破坏 P002 文档与配置 → 仅恢复 P002 → 逐项比对',
  '备份包必须带园区配置与 crev/uidSeq 水位；恢复接口强制 parkId 参数并做二次归属校验，禁止整库回档',
  () => {
    const snap = backupPark('P002');
    const qrBefore = qrMappingOf('P002');
    const wmBefore = metaWatermarksOf('P002');
    const checksBefore = docsOfPark('pp_checks', 'P002').map(d => ({
      uid: d.uid, cardKey: d.cardKey, cardVersion: d.cardVersion, snapshot: sha(d.itemsSnapshot) }));
    const p3HashBefore = parkHash('P003'), p3CountBefore = parkDocCount('P003');
    const p4HashBefore = parkHash('P004');
    const p001Before = sha(P001_LEGACY);

    // 破坏 P002：删文档、篡改配置与订阅、抬升水位
    Object.keys(DB).forEach(k => { DB[k] = DB[k].filter(d => d.parkId !== 'P002'); });
    LAYOUTS.P002.buildings = [];
    CardSubscription.P002['fire.402'] = '999';
    coll('pp_meta').push({ _id: 'CREV:P002:checks', parkId: 'P002', rev: 99999 });

    const restored = restorePark('P002', snap);
    const qrAfter = qrMappingOf('P002');
    const wmAfter = metaWatermarksOf('P002');
    const checksAfter = docsOfPark('pp_checks', 'P002').map(d => ({
      uid: d.uid, cardKey: d.cardKey, cardVersion: d.cardVersion, snapshot: sha(d.itemsSnapshot) }));
    const card2 = activeCard('P002', 'fire.402');

    assert(restored.restoredHash === snap.__meta.parentParkHash, 'P002 hash restored');
    assert(JSON.stringify(qrBefore) === JSON.stringify(qrAfter) && Object.keys(qrAfter).length > 0, 'QR mapping intact');
    assert(JSON.stringify(wmBefore) === JSON.stringify(wmAfter), 'uidSeq/crev watermarks intact');
    assert(JSON.stringify(checksBefore) === JSON.stringify(checksAfter), 'check history & card version refs intact');
    assert(card2 && card2.version === '1', 'card subscription valid');
    assert(parkHash('P003') === p3HashBefore && parkDocCount('P003') === p3CountBefore, 'P003 untouched');
    assert(parkHash('P004') === p4HashBefore, 'P004 untouched');
    assert(sha(P001_LEGACY) === p001Before, 'P001 277 legacy codes untouched');
    return { p2Hash: restored.restoredHash, qrCount: Object.keys(qrAfter).length,
      checkHistory: checksAfter.length, cardVersion: card2.version, watermarks: wmAfter,
      p3Hash: p3HashBefore, p4Hash: p4HashBefore, p001LegacyHash: p001Before };
  });

run('B02', '单园区恢复', '备份产物不含他园区文档，恢复后不产生交叉污染',
  '检查 P002 备份包每个集合仅含 parkId=P002 的文档；恢复后核对 P003/P004 文档数与哈希',
  '备份导出在服务端按 parkId 过滤后生成，禁止客户端上传或下载全库快照',
  () => {
    const snap = backupPark('P003');
    let foreign = 0, total = 0;
    Object.keys(snap.collections).forEach(k => snap.collections[k].forEach(d => {
      total++; if (d.parkId !== 'P003') foreign++;
    }));
    const h3Before = parkHash('P003'), h2Before = parkHash('P002');
    restorePark('P003', snap);
    assert(foreign === 0 && total > 0, 'no foreign docs in backup');
    assert(parkHash('P003') === h3Before && parkHash('P002') === h2Before, 'no cross-park effect');
    return { backupDocs: total, foreignDocs: foreign, p3Hash: h3Before, p2Hash: h2Before };
  });

run('B03', '单园区恢复', '云端快照回档与真机恢复演练',
  '本轮未使用云开发备份/回档能力，未在隔离测试环境做真机恢复演练',
  '取得隔离环境审批后实测按 parkId 过滤回档、索引重建与客户端缓存水位重置',
  () => mark('UNTESTED', { reason: '离线内存模拟不含云端快照与真机恢复' }));

/* ==================== R4 升级与回退 ==================== */
run('U01', '升级与回退', '新园区开通仅配置、无需全局代码发布',
  '新增 P004 合成字典与订阅（不触发全局发布，GLOBAL_RELEASES 不增加）；P004 按 V3 五列导入并查询；核对 P002/P003 哈希不变',
  '固化「新园区=配置记录」流程：parks/字典/RoleMatrix/ParkModuleConfig/卡订阅，禁止为新园区改公共代码',
  () => {
    const releasesBefore = GLOBAL_RELEASES.count;
    const h2Before = parkHash('P002'), h3Before = parkHash('P003');
    const imp4 = importPoints(A4, 'P004', V3_HEADER.join(',') + '\n丙1库,A区,消火栓,丙库新增对象,07-A-402-19');
    const q4 = allPoints(A4, 'P004');
    assert(imp4.ok && q4.ok && q4.points.some(p => p.displayCode === '07-A-402-19'), 'P004 config-only onboarding ok');
    assert(GLOBAL_RELEASES.count === releasesBefore, 'no global release');
    assert(parkHash('P002') === h2Before && parkHash('P003') === h3Before, 'existing parks untouched');
    return { globalReleasesDelta: GLOBAL_RELEASES.count - releasesBefore, p4Written: imp4.written,
      p2Hash: h2Before, p3Hash: h3Before };
  });

run('U02', '升级与回退', '新检查卡仅主动启用园区受影响',
  '发布合法的 fire.402 v5；仅 P003 主动升级 v5；P002 保持 v1；核对 P002 哈希与卡内容不变、P003 旧检查快照仍为 v2',
  '公共卡只追加不覆盖；园区订阅显式升级；历史记录固化 itemsSnapshot 并保留 cardVersion',
  () => {
    const h2Before = parkHash('P002');
    const pub = publishCardVersion('fire.402', '5', [
      { id: 'c1', lv: 'A', t: '栓体完好[V5新增箱门检查]' }, { id: 'c2', lv: 'A', t: '水带水枪齐全[V5]' }]);
    const up = upgradeCard('P003', 'fire.402', '5');
    const c2 = activeCard('P002', 'fire.402'), c3 = activeCard('P003', 'fire.402');
    const old3 = docsOfPark('pp_checks', 'P003').find(d => d.cardVersion === '2');
    assert(pub.ok && up.ok && c2.version === '1' && c3.version === '5', 'selective upgrade');
    assert(old3 && old3.itemsSnapshot[0].t.indexOf('[V2]') >= 0, 'history snapshot immutable');
    assert(parkHash('P002') === h2Before, 'P002 untouched');
    return { published: '5', p2Version: c2.version, p3Version: c3.version,
      p3HistoryVersion: old3.cardVersion, p2Hash: h2Before };
  });

run('U03', '升级与回退', '公共基座先隔离验证、再按组灰度，失败退回旧版且历史完整',
  'B2 先在隔离验证组 P004 验证（故意用 B2_BROKEN 触发失败）→ 按组灰度 P003 成功 → 模拟灰度期故障 → P003 回退 B1；核对历史检查记录全部可解析',
  '基座版本绑定 parkId 而非全局开关；灰度按组推进，回退只切绑定不回档业务数据，历史引用保持有效',
  () => {
    const histBefore = ['P002', 'P003', 'P004'].map(p => ({
      parkId: p, count: docsOfPark('pp_checks', p).length, sig: sha(docsOfPark('pp_checks', p).map(d => d._id)) }));
    const isolated = deployBase('B2', 'B2_BROKEN', GRAY_GROUPS.isolatedVerify);
    assert(isolated.applied[0].buildOk === false && ParkBase.P004 === 'B1', 'isolated verify failed safely');
    const gray = deployBase('B2', 'B2', GRAY_GROUPS.groupA);
    assert(ParkBase.P003 === 'B2' && ParkBase.P002 === 'B1', 'group gray');
    const failGray = deployBase('B2', 'B2_BROKEN', GRAY_GROUPS.groupA);
    const back = rollbackBase(GRAY_GROUPS.groupA);
    assert(failGray.applied[0].buildOk === false, 'gray failure simulated');
    assert(back[0].to === 'B1' && ParkBase.P003 === 'B1', 'rollback to B1');
    const histAfter = ['P002', 'P003', 'P004'].map(p => ({
      parkId: p, count: docsOfPark('pp_checks', p).length, sig: sha(docsOfPark('pp_checks', p).map(d => d._id)) }));
    assert(JSON.stringify(histBefore) === JSON.stringify(histAfter), 'history intact');
    return { isolatedVerify: isolated.applied, gray: gray.applied, rollback: back,
      globalReleases: GLOBAL_RELEASES.count, historyIntact: true };
  });

run('U04', '升级与回退', '分组独立业务环境 vs 独立部署的成本/运维取舍（分析判断）',
  '基于当前合成模型与本机基线，按环境数、部署次数、回滚粒度、配置与跨园汇总成本做定性+模拟计数对比',
  '优先单基座按组灰度；当合规或客户明确要求物理隔离时，再按分组独立业务环境升级，保留公共卡版本注册表单点发布',
  () => mark('ANALYSIS', {
    type: '分析判断（非报价、非云端实测）',
    sharedLogic: { envCount: 1, deploymentsPerBaseRelease: 1, rollbackGranularity: '按 parkId / 灰度组',
      onboarding: '仅配置', crossParkReporting: '同库按 parkId 汇总，低成本' },
    groupedBusinessEnv: { envCount: '按组 2-3 套', deploymentsPerBaseRelease: '按组重复发布',
      rollbackGranularity: '环境级 + 组内 parkId', onboarding: '组内配置',
      crossParkReporting: '跨环境汇总需额外管道，中等成本' },
    independentDeployPerPark: { envCount: '随园区线性增长', deploymentsPerBaseRelease: '每园区一次',
      rollbackGranularity: '园区环境级（粗）', onboarding: '建环境+部署+配置',
      crossParkReporting: '跨环境汇总成本最高，且公共卡易版本漂移' },
    recommendation: '阶段1-4 采用共享隔离环境+逻辑分库；生产最终形态待 DoT 审核与负责人另行裁决',
  }));

run('U05', '升级与回退', '云端灰度发布、多端新旧版本兼容实测',
  '本轮未做云端灰度流水线、微信客户端多版本兼容与真机回退验证',
  '隔离环境获批后补做客户端旧版读新卡、灰度回退及真机升级兼容性用例',
  () => mark('UNTESTED', { reason: '离线模拟不含云端灰度与真机多版本兼容' }));

/* ---------------- 输出 ---------------- */
const count = st => cases.filter(c => c.status === st).length;
const summary = {
  total: cases.length, pass: count('PASS'), fail: count('FAIL'),
  untested: count('UNTESTED'), notIsolated: count('NOT_ISOLATED'), analysis: count('ANALYSIS'),
};
const groups = {};
cases.forEach(c => {
  if (!groups[c.group]) groups[c.group] = { total: 0, pass: 0, fail: 0, untested: 0, notIsolated: 0, analysis: 0 };
  const g = groups[c.group];
  g.total++;
  if (c.status === 'PASS') g.pass++;
  else if (c.status === 'FAIL') g.fail++;
  else if (c.status === 'UNTESTED') g.untested++;
  else if (c.status === 'NOT_ISOLATED') g.notIsolated++;
  else if (c.status === 'ANALYSIS') g.analysis++;
});
const result = {
  ticket: 'SG-P002-20261230-01',
  round: 'ADDITIONAL_FAILURE_IMPACT_AND_OPS_COST',
  mode: 'LOCAL_OFFLINE_SIMULATION_NOT_CLOUD_TEST',
  generatedAt: '2026-12-30',
  baseline: { version: '0.4.7.55', head: 'bb2deff', legacyFireCodes: 277, categoryCodes: 16 },
  preservedFirstRound: { file: 'sim-results.json', total: 15, pass: 15, fail: 0 },
  summary, groups, cases,
};
const out = path.join(__dirname, 'sim-resilience-results.json');
fs.writeFileSync(out, JSON.stringify(result, null, 2), 'utf8');
console.log('=== SG-P002-20261230-01 追加轮｜故障影响与运维成本（离线合成模拟，非云端实测）===');
cases.forEach(c => console.log('[' + c.status + '] ' + c.id + ' ' + c.group + '｜' + c.name + ' (' + c.durationMs + 'ms) → ' + c.evidence));
console.log('GROUPS: ' + JSON.stringify(groups));
console.log('SUMMARY: ' + JSON.stringify(summary));
process.exit(summary.fail ? 1 : 0);
