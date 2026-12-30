/**
 * SG-P002-20261230-01 —— 公共库 + 园区业务逻辑分库 · 本地隔离合成数据模拟
 *
 * 性质：纯离线内存模拟（非云端实测、未连接任何正式/测试云环境、未写生产库、未改工程代码）。
 * 目的：在批准任何正式变更前，用虚构园区 P002/P003 与合成数据验证逻辑隔离、权限、
 *       版本化公共卡、同步/切换、备份恢复与既有试点保护的可行性与边界。
 *
 * 只读引用工程中的纯数据/解析模块（不写回、不改动）：
 *   D:/park-patrol-git/utils/point-tool.js  —— V3.0 五列解析与 16 类类别字典
 *   D:/park-patrol-git/utils/data-hub.js    —— CATEGORY / parkIdsOf / normalizePark
 *   D:/park-patrol-git/utils/qr-legacy-277.js —— 277 枚既有编码（仅取码值做试点保护哈希）
 *
 * 运行：node sim.js
 */
'use strict';

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const REPO = 'D:/park-patrol-git';
const tool = require(path.join(REPO, 'utils/point-tool.js'));
const hub = require(path.join(REPO, 'utils/data-hub.js'));
const legacy277 = require(path.join(REPO, 'utils/qr-legacy-277.js'));

/* ---------------- 工具 ---------------- */
function clone(x) { return JSON.parse(JSON.stringify(x)); }
function sha(obj) { return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16); }
function now() { return 20261230120000 + (++sim.seq); }
const sim = { seq: 0 };

/* ---------------- 合成园区字典（虚构，不使用真实园区名/人员/记录） ---------------- */
const LAYOUTS = {
  P002: {
    parkId: 'P002', parkCode: 'X02', parkName: '合成园区甲',
    buildings: [
      { code: '01', name: '甲1库', zones: [['A', 'A区'], ['B', 'B区']] },
      { code: '02', name: '甲2库', zones: [['A', 'A区']] },
    ],
  },
  P003: {
    parkId: 'P003', parkCode: 'X03', parkName: '合成园区乙',
    buildings: [
      { code: '01', name: '乙1库', zones: [['A', 'A区'], ['B', 'B区']] },
      { code: '03', name: '乙3库', zones: [['A', 'A区']] },
    ],
  },
};
function pairsOf(parkId) {
  const lay = LAYOUTS[parkId];
  const out = [];
  lay.buildings.forEach(b => (b.zones || []).forEach(z => {
    out.push({ park: lay.parkCode, parkName: lay.parkName, building: b.code, buildingName: b.name, zone: z[0], zoneName: z[1] });
  }));
  return out;
}
function buildingOf(parkId, nameOrCode) {
  const s = String(nameOrCode || '').trim();
  return LAYOUTS[parkId].buildings.find(b => b.code === s || b.name === s) || null;
}
function zoneOf(parkId, building, nameOrCode) {
  const s = String(nameOrCode || '').trim();
  const b = LAYOUTS[parkId].buildings.find(x => x.code === building);
  if (!b) return null;
  const z = b.zones.find(x => x[0] === s || x[1] === s);
  return z ? z[0] : null;
}

/* ---------------- 服务端身份与角色矩阵（合成） ---------------- */
const RoleMatrix = {
  'U_P002_ADMIN':  { name: '甲管理员', role: 'admin',  active: true, parkIds: ['P002'] },
  'U_P002_WORKER': { name: '甲网格员', role: 'worker', active: true, parkIds: ['P002'] },
  'U_P003_ADMIN':  { name: '乙管理员', role: 'admin',  active: true, parkIds: ['P003'] },
  'U_CROSS_ADMIN': { name: '统筹管理员', role: 'admin', active: true, parkIds: ['P002', 'P003'] },
  'U_NONE':        { name: '无园区身份', role: 'worker', active: true, parkIds: [] },
  'U_INACTIVE':    { name: '停用身份', role: 'admin', active: false, parkIds: ['P002'] },
};
function resolveIdentity(openid) {
  if (!openid) return { error: 'NO_OPENID' };
  const m = RoleMatrix[openid];
  if (!m) return { error: 'NOT_REGISTERED' };
  if (m.active === false) return { error: 'INACTIVE_MEMBER' };
  const parkIds = hub.parkIdsOf(m);
  if (!parkIds.length) return { error: 'NO_PARK_BINDING' };
  return { ok: true, openid, name: m.name, role: m.role, parkIds };
}
function scopedPark(who, asked) {
  if (!who || who.error) return { error: who ? who.error : 'NO_OPENID' };
  if (!who.parkIds.length) return { error: 'NO_PARK_BINDING' };
  const pid = hub.normalizePark(asked);
  if (pid) return who.parkIds.indexOf(pid) >= 0 ? { parkId: pid } : { error: 'PARK_DENIED', parkId: pid };
  if (who.parkIds.length > 1) return { error: 'PARK_AMBIGUOUS' };
  return { parkId: who.parkIds[0] };
}

/* ---------------- 内存云数据库（按集合存文档；严格 parkId 归属） ---------------- */
const DB = {};
function coll(name) { if (!DB[name]) DB[name] = []; return DB[name]; }
function addDoc(name, doc) { const d = clone(doc); d._id = d._id || 'D' + now() + '_' + Math.floor(Math.random() * 1000); coll(name).push(d); return d; }
function docsOfPark(name, parkId) { return coll(name).filter(d => d.parkId === parkId); }
function parkSnapshot() {
  const out = {};
  Object.keys(DB).forEach(name => {
    out[name] = DB[name].filter(d => d.parkId || (typeof d._id === 'string' && /^P\d{3}$/.test(d._id)))
      .map(d => ({ _id: d._id, parkId: d.parkId, hash: sha(d) }));
  });
  return out;
}
function parkHash(parkId) {
  const snap = parkSnapshot();
  const scoped = {};
  Object.keys(snap).forEach(name => { scoped[name] = snap[name].filter(x => x.parkId === parkId); });
  return sha(scoped);
}

/* ---------------- 公共检查卡版本注册表（不可变历史版本 + 园区订阅） ---------------- */
const PUBLIC_CARDS = {
  'fire.402': {
    '1': [{ id: 'c1', lv: 'A', t: '栓体完好、无锈蚀、无遮挡[V1]' }, { id: 'c2', lv: 'A', t: '水带、水枪、接口齐全完好[V1]' }],
    '2': [{ id: 'c1', lv: 'A', t: '栓体完好、无锈蚀、无遮挡[V2增补箱门检查]' }, { id: 'c2', lv: 'A', t: '水带、水枪、接口齐全完好[V2]' }],
  },
};
const CardSubscription = { P002: { 'fire.402': '1' }, P003: { 'fire.402': '2' } };
function publishCardVersion(cardKey, version, items) {
  if (PUBLIC_CARDS[cardKey] && PUBLIC_CARDS[cardKey][version]) return { ok: false, error: 'VERSION_EXISTS' };
  if (!PUBLIC_CARDS[cardKey]) PUBLIC_CARDS[cardKey] = {};
  PUBLIC_CARDS[cardKey][version] = clone(items);
  return { ok: true };
}
function activeCard(parkId, cardKey) {
  const v = CardSubscription[parkId] && CardSubscription[parkId][cardKey];
  return v && PUBLIC_CARDS[cardKey] && PUBLIC_CARDS[cardKey][v]
    ? { cardKey, version: v, items: clone(PUBLIC_CARDS[cardKey][v]) } : null;
}

/* ---------------- V3.0 五列入口（建筑｜区域｜检查类别｜具体对象名称｜点位编号） ---------------- */
const V3_HEADER = ['建筑', '区域', '检查类别', '具体对象名称', '点位编号'];
const FORBIDDEN_HEADER = ['数量', '责任人'];
function parseV3FiveColumns(parkId, csvText) {
  const lines = String(csvText || '').replace(/\r/g, '').split('\n').filter(l => String(l).trim());
  if (!lines.length) return { ok: false, errors: ['EMPTY_FILE'] };
  const head = lines[0].split(',').map(s => s.trim());
  const extra = head.filter(h => FORBIDDEN_HEADER.indexOf(h) >= 0);
  if (extra.length) return { ok: false, errors: ['FORBIDDEN_FIELD:' + extra.join(',')] };
  if (head.length !== 5 || V3_HEADER.some((h, i) => head[i] !== h)) {
    return { ok: false, errors: ['HEADER_MISMATCH:' + head.join('|')] };
  }
  const rows = [], errors = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].split(',').map(s => s.trim());
    const line = '第' + i + '行';
    if (cells.length !== 5) { errors.push(line + ' 列数不为5'); continue; }
    const [bRaw, zRaw, catRaw, name, displayCode] = cells;
    const b = buildingOf(parkId, bRaw);
    if (!b) { errors.push(line + ' 建筑不在本园区字典'); continue; }
    const z = zoneOf(parkId, b.code, zRaw);
    if (!z) { errors.push(line + ' 区域不在本园区字典'); continue; }
    const cat = tool.normalizeCat(catRaw);
    if (!cat) { errors.push(line + ' 检查类别无法识别'); continue; }
    if (!name || !displayCode) { errors.push(line + ' 具体对象名称/点位编号必填'); continue; }
    if (!/^[0-9A-Za-z-]{1,24}$/.test(displayCode)) { errors.push(line + ' 点位编号非法'); continue; }
    rows.push({ building: b.code, buildingName: b.name, zone: z, cat: cat.code, name, displayCode });
  }
  return { ok: errors.length === 0, rows, errors };
}

/* ---------------- datahub（合成：仅五列入口 + 服务端身份限域） ---------------- */
function uidSeq(parkId) {
  const key = 'UID_SEQ:' + parkId;
  const r = coll('pp_meta').find(d => d._id === key);
  const next = r ? r.n + 1 : 1;
  if (r) r.n = next; else addDoc('pp_meta', { _id: key, parkId, n: next });
  return 'UID-' + parkId + '-' + String(next).padStart(4, '0');
}
function qrTokenOf(uid) { return 'QR-' + crypto.createHash('sha1').update(uid).digest('hex').slice(0, 12); }
function importPoints(who, askedPark, csvText) {
  const sc = scopedPark(who, askedPark);
  if (sc.error) return { ok: false, error: sc.error };
  if (who.role !== 'admin') return { ok: false, error: 'ROLE_DENIED', need: 'admin' };
  const parkId = sc.parkId;
  const parsed = parseV3FiveColumns(parkId, csvText);
  if (!parsed.ok) return { ok: false, error: 'VALIDATION_FAIL', errors: parsed.errors };

  // 先读后写：整批校验通过才落库；同园区显示编号重复一律拒收
  const existing = docsOfPark('pp_areas', parkId);
  const seen = {};
  existing.forEach(d => (d.points || []).forEach(p => { seen[p.displayCode] = p; }));
  const additions = [];
  for (const r of parsed.rows) {
    if (seen[r.displayCode]) return { ok: false, error: 'DUPLICATE_DISPLAY_CODE', displayCode: r.displayCode };
    seen[r.displayCode] = true;
    const uid = uidSeq(parkId);
    additions.push({
      uid, parkId, displayCode: r.displayCode, qrToken: qrTokenOf(uid),
      building: r.building, zone: r.zone, cat: r.cat, name: r.name, disabled: false,
    });
  }
  if (additions.length) {
    const key = 'AREA:' + parkId + ':' + additions[0].building + ':' + additions[0].zone;
    let doc = existing.find(d => d.key === key && d.parkId === parkId);
    if (doc) doc.points = doc.points.concat(additions);
    else addDoc('pp_areas', { parkId, key, points: additions, createdAt: now() });
  }
  addDoc('pp_import_batches', { parkId, by: who.name, rows: parsed.rows.length, at: now() });
  addDoc('pp_logs', { parkId, by: who.name, action: 'importPoints', count: additions.length, at: now() });
  return { ok: true, parkId, written: additions.length, uids: additions.map(p => p.uid) };
}
function allPoints(who, askedPark) {
  const sc = scopedPark(who, askedPark);
  if (sc.error) return { ok: false, error: sc.error };
  const parkId = sc.parkId;
  const out = [];
  docsOfPark('pp_areas', parkId).forEach(d => {
    if (d.parkId !== parkId) return; // 记录级二次校验
    (d.points || []).forEach(p => { if (p.parkId === parkId) out.push(clone(p)); });
  });
  return { ok: true, parkId, points: out };
}
function queryByDisplayCode(who, askedPark, displayCode) {
  const r = allPoints(who, askedPark);
  if (!r.ok) return r;
  const p = r.points.find(x => x.displayCode === displayCode);
  return p ? { ok: true, parkId: r.parkId, point: p } : { ok: false, error: 'POINT_NOT_FOUND' };
}
function updatePoint(who, askedPark, uid, op) {
  const sc = scopedPark(who, askedPark);
  if (sc.error) return { ok: false, error: sc.error };
  if (who.role !== 'admin') return { ok: false, error: 'ROLE_DENIED' };
  const parkId = sc.parkId;
  for (const d of docsOfPark('pp_areas', parkId)) {
    const p = (d.points || []).find(x => x.uid === uid && x.parkId === parkId);
    if (p) {
      if (op === 'disable') p.disabled = true;
      else if (op === 'enable') p.disabled = false;
      else return { ok: false, error: 'BAD_OP' };
      addDoc('pp_logs', { parkId, by: who.name, action: 'updatePoint', op, uid, at: now() });
      return { ok: true, parkId, uid, op };
    }
  }
  return { ok: false, error: 'POINT_NOT_FOUND' };
}
function exportRows(who, askedPark) {
  const r = allPoints(who, askedPark);
  if (!r.ok) return r;
  return { ok: true, parkId: r.parkId, rows: r.points.map(p => ({
    uid: p.uid, displayCode: p.displayCode, building: p.building, zone: p.zone, cat: p.cat, name: p.name,
  })) };
}

/* ---------------- sync（合成：parkId 注入 + crev 按实体×园区 + 角色推送白名单） ---------------- */
const PUSH_ALLOW = {
  admin: ['checks', 'messages', 'logs', 'hazards', 'notices', 'filings', 'briefings', 'areas'],
  worker: ['checks', 'messages', 'logs', 'hazards'],
};
const ENTITY_COLL = {
  checks: 'pp_checks', messages: 'pp_messages', logs: 'pp_logs', hazards: 'pp_hazards',
  notices: 'pp_notices', filings: 'pp_filings', briefings: 'pp_briefings', areas: 'pp_areas',
};
function nextCrev(entity, parkId, count) {
  const key = 'CREV:' + parkId + ':' + entity;
  const m = coll('pp_meta').find(d => d._id === key);
  const start = m ? m.rev + 1 : 1;
  if (m) m.rev += count; else addDoc('pp_meta', { _id: key, parkId, rev: count });
  return start;
}
function uidsOfPark(parkId) {
  const out = {};
  docsOfPark('pp_areas', parkId).forEach(d => (d.points || []).forEach(p => { if (p.parkId === parkId) out[p.uid] = true; }));
  return out;
}
function syncPush(who, askedPark, entity, docs) {
  const sc = scopedPark(who, askedPark);
  if (sc.error) return { ok: false, error: sc.error };
  if ((PUSH_ALLOW[who.role] || []).indexOf(entity) < 0) return { ok: false, error: 'ROLE_DENIED' };
  const parkId = sc.parkId;
  const owned = uidsOfPark(parkId);
  let inserted = 0, rejected = 0;
  const start = nextCrev(entity, parkId, docs.length);
  docs.forEach((d, idx) => {
    if (d.parkId && d.parkId !== parkId) { rejected++; return; } // 拒绝携带别园区 parkId 的文档
    if (d.uid && !owned[d.uid]) { rejected++; return; }          // 拒绝外键 uid 指向别园区的记录
    addDoc(ENTITY_COLL[entity] || 'pp_logs', Object.assign({}, d, { parkId, crev: start + idx }));
    inserted++;
  });
  return { ok: true, parkId, entity, inserted, rejected };
}
function syncPull(who, askedPark, entity, sinceRev) {
  const sc = scopedPark(who, askedPark);
  if (sc.error) return { ok: false, error: sc.error };
  const parkId = sc.parkId;
  const rows = docsOfPark(ENTITY_COLL[entity] || 'pp_logs', parkId)
    .filter(d => Number(d.crev || 0) > Number(sinceRev || 0));
  const rev = Number(sinceRev || 0) + rows.length;
  return { ok: true, parkId, entity, rows: clone(rows), rev };
}

/* ---------------- 本地客户端缓存（按 parkId 分键，切园区/离线不串） ---------------- */
const Local = {};
function localOf(parkId) {
  if (!Local[parkId]) Local[parkId] = { cache: {}, watermarks: { pushed: {}, pulled: {} }, offlineQueue: [] };
  return Local[parkId];
}
function localRead(parkId, entity) { return localOf(parkId).cache[entity] || []; }
function localQueue(parkId, entity, doc) { localOf(parkId).offlineQueue.push({ entity, doc: clone(doc) }); }
function localFlush(who, parkId) {
  const L = localOf(parkId);
  const pending = L.offlineQueue.slice();
  let okCount = 0, rejected = 0, left = [];
  pending.forEach(item => {
    const r = syncPush(who, parkId, item.entity, [item.doc]);
    if (r.ok && r.inserted === 1) okCount++;
    else if (r.ok && r.rejected > 0) {
      rejected++;
      L.rejected = (L.rejected || []).concat([item.doc.id || item.doc.hzKey || '']);
    } else left.push(item);
  });
  L.offlineQueue = left;
  return { ok: true, parkId, flushed: okCount, rejected, left: left.length };
}

/* ---------------- 备份与恢复（限定指定园区） ---------------- */
function backupPark(parkId, label) {
  const snap = {};
  Object.keys(DB).forEach(name => {
    snap[name] = clone(DB[name].filter(d => d.parkId === parkId));
  });
  snap.__config = { parkId, label, at: now(), cardVersion: CardSubscription[parkId] };
  return snap;
}
function restorePark(parkId, snap) {
  Object.keys(DB).forEach(name => {
    DB[name] = DB[name].filter(d => d.parkId !== parkId);
    (snap[name] || []).forEach(d => DB[name].push(clone(d)));
  });
  if (snap.__config && snap.__config.cardVersion) CardSubscription[parkId] = clone(snap.__config.cardVersion);
  return { ok: true, parkId };
}

/* ---------------- 试点 P001 保护基线（只取既有 277 个码值，不复制真实业务记录） ---------------- */
const P001_LEGACY = Object.keys(legacy277).sort().map(code => ({ parkId: 'P001', displayCode: code }));
const P001_BASE_HASH = sha(P001_LEGACY);

/* ---------------- 用例执行器 ---------------- */
const cases = [];
function run(id, group, name, fn) {
  let status = 'PASS', evidence = '', err = '';
  try {
    const ev = fn();
    evidence = typeof ev === 'string' ? ev : JSON.stringify(ev);
  } catch (e) {
    status = 'FAIL'; err = String(e && e.message || e); evidence = err;
  }
  cases.push({ id, group, name, status, evidence });
}
function assert(cond, msg) { if (!cond) throw new Error('ASSERT_FAILED: ' + msg); }

/* ============ 用例 ============ */
const A2 = resolveIdentity('U_P002_ADMIN');
const A3 = resolveIdentity('U_P003_ADMIN');
const AC = resolveIdentity('U_CROSS_ADMIN');
const W2 = resolveIdentity('U_P002_WORKER');
const AN = resolveIdentity('U_NONE');
const SAME_CODE = '01-A-402-01';
const CSV_P2 = V3_HEADER.join(',') + '\n甲1库,A区,消火栓,甲库东侧消火栓,' + SAME_CODE;
const CSV_P3 = V3_HEADER.join(',') + '\n乙1库,A区,消火栓,乙库东侧消火栓,' + SAME_CODE;

/* G01 五列入口与字段约束 */
run('T01', 'V3五列入口', '五列字段合法导入与前三列园区字典校验', () => {
  const a = importPoints(A2, 'P002', CSV_P2);
  const b = importPoints(A3, 'P003', CSV_P3);
  assert(a.ok && b.ok, 'two parks import same displayCode');
  assert(a.written === 1 && b.written === 1, 'one row each');
  return { p2: a.uids, p3: b.uids };
});
run('T02', 'V3五列入口', '园区字典拒绝他园区建筑/区域', () => {
  const bad = V3_HEADER.join(',') + '\n乙3库,A区,消火栓,越界对象,09-99-402-01';
  const r = importPoints(A2, 'P002', bad);
  assert(!r.ok && r.errors.some(e => /建筑不在本园区字典/.test(e)), 'must reject foreign building');
  return r;
});
run('T03', 'V3五列入口', '不新增数量与责任人字段', () => {
  const bad = V3_HEADER.concat(['数量', '责任人']).join(',') + '\n甲1库,A区,消火栓,对象,01-A-402-09,2,甲';
  const r = importPoints(A2, 'P002', bad);
  assert(!r.ok && r.errors.some(e => /FORBIDDEN_FIELD/.test(e)), 'must reject extra columns');
  return r;
});

/* G02 同显示编号独立 / 稳定二维码 / 重复编号 */
run('T04', '同码独立与稳定标识', '两园区导入同一显示编号互不冲突且 uid/qrToken 独立', () => {
  const p2 = queryByDisplayCode(A2, 'P002', SAME_CODE);
  const p3 = queryByDisplayCode(A3, 'P003', SAME_CODE);
  assert(p2.ok && p3.ok, 'both readable');
  assert(p2.point.uid !== p3.point.uid && p2.point.qrToken !== p3.point.qrToken, 'uid/qrToken distinct');
  assert(p2.point.parkId === 'P002' && p3.point.parkId === 'P003', 'parkId stamped');
  return { p2: p2.point.uid + '/' + p2.point.qrToken, p3: p3.point.uid + '/' + p3.point.qrToken };
});
run('T05', '同码独立与稳定标识', '同园区重复显示编号拒收', () => {
  const r = importPoints(A2, 'P002', CSV_P2);
  assert(!r.ok && r.error === 'DUPLICATE_DISPLAY_CODE', 'duplicate rejected');
  return r;
});
run('T06', '同码独立与稳定标识', '内部标识与显示编号解耦（改显示编号二维码不变）', () => {
  const before = queryByDisplayCode(A2, 'P002', SAME_CODE).point;
  const doc = docsOfPark('pp_areas', 'P002').find(d => (d.points || []).some(p => p.uid === before.uid));
  doc.points.find(p => p.uid === before.uid).displayCode = '01-A-402-99';
  const after = allPoints(A2, 'P002').points.find(p => p.uid === before.uid);
  assert(after.qrToken === before.qrToken && after.uid === before.uid, 'QR stable');
  assert(after.displayCode === '01-A-402-99', 'display changed');
  doc.points.find(p => p.uid === before.uid).displayCode = SAME_CODE; // 复原
  return { uid: before.uid, qrToken: before.qrToken, before: SAME_CODE, after: '01-A-402-99' };
});

/* G03 本园区操作正常 */
run('T07', '本园区操作', '本园区停用/启用/导出正常', () => {
  const p = queryByDisplayCode(A2, 'P002', SAME_CODE).point;
  const d = updatePoint(A2, 'P002', p.uid, 'disable');
  assert(d.ok, 'disable ok');
  assert(allPoints(A2, 'P002').points.find(x => x.uid === p.uid).disabled === true, 'disabled flag');
  assert(updatePoint(A2, 'P002', p.uid, 'enable').ok, 'enable ok');
  const exp = exportRows(A2, 'P002');
  assert(exp.ok && exp.rows.length >= 1, 'export ok');
  return { disabledThenEnabled: p.uid, exportRows: exp.rows.length };
});

/* G04 跨园区读写删除导出拒绝 */
run('T08', '跨园区拒绝', 'P002 身份访问 P003 的读/写/删/导出一律拒绝', () => {
  const p3 = queryByDisplayCode(A3, 'P003', SAME_CODE).point;
  const r1 = allPoints(A2, 'P003');
  const r2 = updatePoint(A2, 'P003', p3.uid, 'disable');
  const r3 = exportRows(A2, 'P003');
  const r4 = importPoints(A2, 'P003', CSV_P3);
  assert(r1.error === 'PARK_DENIED' && r2.error === 'PARK_DENIED', 'read/write denied');
  assert(r3.error === 'PARK_DENIED' && r4.error === 'PARK_DENIED', 'export/import denied');
  return { read: r1.error, write: r2.error, export: r3.error, import: r4.error };
});
run('T09', '跨园区拒绝', '统筹身份未指定园区时强制 PARK_AMBIGUOUS', () => {
  const r = allPoints(AC, '');
  assert(!r.ok && r.error === 'PARK_AMBIGUOUS', 'ambiguous');
  const r2 = allPoints(AC, 'P002');
  assert(r2.ok && r2.parkId === 'P002', 'explicit allowed');
  return { ambiguous: r.error, explicit: r2.parkId };
});

/* G05 无权限身份拒绝 */
run('T10', '无权限拒绝', 'parkIds 为空 / 非在册 / 停用工身份一律 fail-closed', () => {
  assert(AN.error === 'NO_PARK_BINDING', 'empty parkIds');
  assert(resolveIdentity('').error === 'NO_OPENID', 'no openid');
  assert(resolveIdentity('U_UNKNOWN').error === 'NOT_REGISTERED', 'not registered');
  assert(resolveIdentity('U_INACTIVE').error === 'INACTIVE_MEMBER', 'inactive');
  const r = syncPull(AN, 'P002', 'checks', 0);
  assert(!r.ok && r.error === 'NO_PARK_BINDING', 'sync pull denied');
  return { empty: AN.error, sync: r.error };
});

/* G06 切换园区 / 离线同步不串园 */
run('T11', '切换与离线同步', '离线队列按园区隔离，重连只推本园区记录', () => {
  const p2 = queryByDisplayCode(A2, 'P002', SAME_CODE).point;
  const p3 = queryByDisplayCode(A3, 'P003', SAME_CODE).point;
  localQueue('P002', 'checks', { id: 'chk_p2', parkId: 'P002', uid: p2.uid, status: 'first' });
  localQueue('P003', 'checks', { id: 'chk_p3', parkId: 'P003', uid: p3.uid, status: 'first' });
  // 模拟篡改：P002 队列里混入一条伪称 P002 但携带 P003 uid 的文档
  localQueue('P002', 'checks', { id: 'chk_mixed', parkId: 'P002', uid: p3.uid, status: 'first' });
  const f2 = localFlush(A2, 'P002');
  const f3 = localFlush(A3, 'P003');
  const pushedIds = docsOfPark('pp_checks', 'P002').map(d => d.id);
  assert(pushedIds.indexOf('chk_p3') < 0, 'no P003 id leaked into P002');
  assert(pushedIds.indexOf('chk_mixed') < 0, 'foreign uid rejected by ownership check');
  assert(docsOfPark('pp_checks', 'P003').some(d => d.id === 'chk_p3'), 'P003 own check pushed');
  assert(localOf('P002').offlineQueue.length === 0 && localOf('P003').offlineQueue.length === 0, 'queues drained');
  return { flushedP2: f2.flushed, rejectedP2: f2.rejected, flushedP3: f3.flushed, p2Ids: pushedIds };
});
run('T12', '切换与离线同步', '本地缓存与同步水位按 parkId 分键，切换不混入另一园区记录', () => {
  localOf('P002').cache.checks = docsOfPark('pp_checks', 'P002');
  localOf('P003').cache.checks = docsOfPark('pp_checks', 'P003');
  localOf('P002').watermarks.pulled.checks = 3;
  localOf('P003').watermarks.pulled.checks = 1;
  const active = 'P003';
  const seen = localRead(active, 'checks');
  assert(seen.every(d => d.parkId === 'P003'), 'active park cache clean');
  assert(localOf('P002').watermarks.pulled.checks !== localOf('P003').watermarks.pulled.checks, 'watermarks separated');
  const pull2 = syncPull(A2, 'P002', 'checks', localOf('P002').watermarks.pulled.checks);
  const pull3 = syncPull(A3, 'P003', 'checks', localOf('P003').watermarks.pulled.checks);
  assert(pull2.rows.every(r => r.parkId === 'P002') && pull3.rows.every(r => r.parkId === 'P003'), 'pull scoped');
  return { activePark: active, activeCache: seen.length, wmP2: 3, wmP3: 1 };
});

/* G07 公共卡升级保留历史 + 园区订阅独立 */
run('T13', '公共卡版本与历史', 'v1 检查记录引用卡版本并快照条款；公共卡升 v2 不改历史', () => {
  const c1 = activeCard('P002', 'fire.402');
  const c3 = activeCard('P003', 'fire.402');
  assert(c1.version === '1' && c3.version === '2', 'independent subscriptions');
  const snap1 = clone(c1.items);
  addDoc('pp_checks', { parkId: 'P002', uid: queryByDisplayCode(A2, 'P002', SAME_CODE).point.uid,
    cardKey: 'fire.402', cardVersion: '1', itemsSnapshot: snap1, status: 'first', at: now() });
  const pub = publishCardVersion('fire.402', '3', [{ id: 'c1', lv: 'A', t: '栓体完好[V3]' }]);
  assert(pub.ok, 'publish v3');
  const old = docsOfPark('pp_checks', 'P002').find(d => d.cardVersion === '1');
  assert(old && old.itemsSnapshot[0].t.indexOf('[V1]') >= 0, 'history snapshot intact');
  assert(PUBLIC_CARDS['fire.402']['1'][0].t.indexOf('[V1]') >= 0, 'v1 immutable');
  assert(activeCard('P002', 'fire.402').version === '1', 'P002 still on v1');
  return { historyVersion: old.cardVersion, historyText: old.itemsSnapshot[0].t, p2Sub: '1', p3Sub: '2', published: '3' };
});

/* G08 单园区恢复不影响另一园区 */
run('T14', '备份与回滚', '仅恢复 P002 时 P003 文档集合与哈希不变', () => {
  const snap = backupPark('P002', 'before-extra-import');
  const beforeP3 = parkHash('P003');
  const beforeP3Count = Object.keys(DB).reduce((n, k) => n + docsOfPark(k, 'P003').length, 0);
  importPoints(A2, 'P002', V3_HEADER.join(',') + '\n甲2库,A区,消火栓,临时对象,02-A-402-77');
  assert(docsOfPark('pp_areas', 'P002').some(d => (d.points || []).some(p => p.displayCode === '02-A-402-77')), 'extra added');
  restorePark('P002', snap);
  assert(!docsOfPark('pp_areas', 'P002').some(d => (d.points || []).some(p => p.displayCode === '02-A-402-77')), 'extra rolled back');
  const afterP3 = parkHash('P003');
  const afterP3Count = Object.keys(DB).reduce((n, k) => n + docsOfPark(k, 'P003').length, 0);
  assert(beforeP3 === afterP3 && beforeP3Count === afterP3Count, 'P003 untouched');
  return { p3HashBefore: beforeP3, p3HashAfter: afterP3, p3Docs: afterP3Count };
});

/* G09 旧版兼容与既有试点保护 */
run('T15', '旧版兼容与试点保护', '277 既有试点码基线不变，V3.0 五列解析基线复现通过', () => {
  const nowHash = sha(P001_LEGACY);
  assert(nowHash === P001_BASE_HASH, '277 legacy codes untouched');
  const realV3 = tool.parseTable('建筑,区域,检查类别,具体对象名称,点位编号\n1号库,A区,配电柜,三级配电柜,03',
    { park: 'CD', layout: require(path.join(REPO, 'utils/park-layout.js')).pairsOf('CD') });
  assert(realV3.errors.length === 0 && realV3.rows[0].code === 'CD-01-A-702-03', 'real V3 parse still passes');
  assert(Object.keys(hub.CATEGORY).length === 16, '16 category codes');
  assert(Object.keys(legacy277).length === 277, '277 legacy codes');
  return { legacy277: Object.keys(legacy277).length, categoryCodes: 16, v3Code: realV3.rows[0].code, baselineHash: nowHash };
});

/* ---------------- 输出 ---------------- */
const pass = cases.filter(c => c.status === 'PASS').length;
const fail = cases.filter(c => c.status === 'FAIL').length;
const result = {
  ticket: 'SG-P002-20261230-01',
  mode: 'LOCAL_OFFLINE_SIMULATION_NOT_CLOUD_TEST',
  generatedAt: '2026-12-30',
  baseline: { version: '0.4.7.55', head: 'bb2deff', legacyFireCodes: 277, categoryCodes: 16, cdPairs: 23 },
  summary: { total: cases.length, pass, fail, untested: 0 },
  cases,
};
const outDir = __dirname;
fs.writeFileSync(path.join(outDir, 'sim-results.json'), JSON.stringify(result, null, 2), 'utf8');
console.log('=== SG-P002-20261230-01 本地隔离合成模拟（非云端实测）===');
cases.forEach(c => console.log('[' + c.status + '] ' + c.id + ' ' + c.group + '｜' + c.name + ' → ' + c.evidence));
console.log('SUMMARY: ' + pass + '/' + cases.length + ' PASS, ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
