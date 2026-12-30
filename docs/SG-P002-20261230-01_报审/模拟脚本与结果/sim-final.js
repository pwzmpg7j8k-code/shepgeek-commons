/**
 * SG-P002-20261230-01 最终轮 —— 配置驱动开通、专属环境迁移、公共卡升级回退、故障处置策略
 * 性质：纯离线内存合成数据模拟（非云端实测、不创建云资源、不写生产库、不改正式代码）。
 * 不重复 sim.js(15项) 与 sim-resilience.js(18项) 已通过实验；结果写入 sim-final-results.json。
 * 运行：node sim-final.js
 */
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const V3_HEADER = ['建筑', '区域', '检查类别', '具体对象名称', '点位编号'];
const clone = x => JSON.parse(JSON.stringify(x));
const sha = o => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex').slice(0, 16);
let seq = 0;
const tick = () => 20261230140000 + (++seq);
const ms = t => Number((Number(process.hrtime.bigint() - t) / 1e6).toFixed(3));
const assert = (c, m) => { if (!c) throw new Error(m); };

function makeEnv(name) {
  const env = {
    name, DB: {}, LAYOUTS: {}, CARDS: {}, SUB: {}, ROLES: {}, BASE_RELEASES: 0,
    coll(k) { if (!this.DB[k]) this.DB[k] = []; return this.DB[k]; },
    add(k, d) { const c = clone(d); c._id = c._id || 'D' + tick(); this.coll(k).push(c); return c; },
    docs(k, p) { return this.coll(k).filter(d => d.parkId === p); },
    hash(p) {
      const out = {};
      Object.keys(this.DB).sort().forEach(k => {
        out[k] = this.DB[k].filter(d => d.parkId === p)
          .sort((a, b) => String(a._id).localeCompare(String(b._id)))
          .map(d => ({ _id: d._id, parkId: d.parkId, hash: sha(d) }));
      });
      return sha(out);
    },
  };
  return env;
}

const MAIN = makeEnv('shared-logical-env');
const DEDICATED = makeEnv('dedicated-business-env');
MAIN.CARDS['fire.402'] = {
  '1': [{ id: 'c1', lv: 'A', t: '栓体完好[V1]' }],
  '2': [{ id: 'c1', lv: 'A', t: '栓体完好[V2]' }, { id: 'c2', lv: 'A', t: '水带齐全[V2]' }],
  '5': [{ id: 'c1', lv: 'A', t: '栓体完好[V5]' }, { id: 'c2', lv: 'A', t: '水带齐全[V5]' }],
};
DEDICATED.CARDS = clone(MAIN.CARDS); // 专属环境保留同一公共卡版本注册接口

/* 配置驱动开通：仅写配置，不改源码；幂等键 = parkId */
function provision(env, cfg) {
  if (!cfg || !cfg.parkId || !/^P\d{3}$/.test(cfg.parkId)) return { ok: false, error: 'INVALID_PARK_ID' };
  if (!cfg.layout || !Array.isArray(cfg.layout.buildings) || !cfg.layout.buildings.length) return { ok: false, error: 'INVALID_LAYOUT' };
  if (!cfg.cardVersion || !env.CARDS['fire.402'] || !validItems(env.CARDS['fire.402'][cfg.cardVersion])) return { ok: false, error: 'INVALID_CARD_VERSION' };
  if (!cfg.members || !cfg.members.length) return { ok: false, error: 'NO_MEMBERS' };
  const pid = cfg.parkId;
  if (env.LAYOUTS[pid]) return { ok: true, parkId: pid, idempotent: true, globalReleases: env.BASE_RELEASES };
  env.LAYOUTS[pid] = clone(cfg.layout);
  env.SUB[pid] = { 'fire.402': cfg.cardVersion };
  cfg.members.forEach(m => { env.ROLES[m.openid] = { role: m.role, active: true, parkIds: [pid] }; });
  env.BASE_RELEASES += 0; // 不开全局发布，源码零改动
  return { ok: true, parkId: pid, idempotent: false, globalReleases: env.BASE_RELEASES };
}
function validItems(items) {
  return Array.isArray(items) && items.length > 0 && items.every(x => x && x.id && x.t && ['A', 'B', 'C'].includes(x.lv));
}
function v3Import(env, openid, csvText) {
  const m = env.ROLES[openid];
  if (!m || m.active === false || !m.parkIds.length) return { ok: false, error: 'IDENTITY_DENIED' };
  const pid = m.parkIds[0];
  const lines = String(csvText || '').replace(/\r/g, '').split('\n').filter(Boolean);
  if (lines[0].split(',').map(s => s.trim()).join(',') !== V3_HEADER.join(',')) return { ok: false, error: 'HEADER_MISMATCH' };
  const lay = env.LAYOUTS[pid];
  const seen = {};
  env.docs('pp_areas', pid).forEach(d => (d.points || []).forEach(p => { seen[p.displayCode] = true; }));
  const additions = [];
  for (let i = 1; i < lines.length; i++) {
    const [bn, zn, , name, code] = lines[i].split(',').map(s => s.trim());
    const b = lay.buildings.find(x => x.name === bn || x.code === bn);
    const z = b && (b.zones || []).find(x => x[0] === zn || x[1] === zn);
    if (!b || !z || !name || !code) return { ok: false, error: 'VALIDATION_FAIL', line: i };
    if (seen[code]) return { ok: false, error: 'DUPLICATE_DISPLAY_CODE' };
    seen[code] = true;
    const meta = env.coll('pp_meta').find(d => d._id === 'UID_SEQ:' + pid);
    const n = meta ? meta.n + 1 : 1;
    if (meta) meta.n = n; else env.add('pp_meta', { _id: 'UID_SEQ:' + pid, parkId: pid, n });
    const uid = 'UID-' + pid + '-' + String(n).padStart(4, '0');
    additions.push({ uid, parkId: pid, displayCode: code, qrToken: 'QR-' + sha(uid), building: b.code, zone: z[0], name });
  }
  if (additions.length) env.add('pp_areas', { parkId: pid, key: 'AREA:' + pid, points: additions });
  env.add('pp_logs', { parkId: pid, action: 'importPoints', count: additions.length, at: tick() });
  return { ok: true, parkId: pid, written: additions.length, uids: additions.map(p => p.uid) };
}
function doCheck(env, openid, cardVersion, note) {
  const m = env.ROLES[openid];
  if (!m || !m.parkIds.length) return { ok: false, error: 'IDENTITY_DENIED' };
  const pid = m.parkIds[0];
  const ver = env.SUB[pid]['fire.402'];
  const items = env.CARDS['fire.402'][ver];
  const d = env.add('pp_checks', { parkId: pid, by: openid, cardKey: 'fire.402', cardVersion: ver,
    itemsSnapshot: clone(items), note, at: tick() });
  return { ok: true, id: d._id, parkId: pid, cardVersion: ver };
}
function publishCard(env, ver, items, active) {
  if (!active) return { ok: false, error: 'CARD_NOT_ACTIVATED' };
  if (!validItems(items) || env.CARDS['fire.402'][ver]) return { ok: false, error: 'CARD_VERSION_INVALID' };
  env.CARDS['fire.402'][ver] = clone(items);
  return { ok: true, cardKey: 'fire.402', version: ver };
}
function switchCard(env, pid, ver) {
  if (!env.CARDS['fire.402'][ver]) return { ok: false, error: 'CARD_VERSION_INVALID' };
  const from = env.SUB[pid]['fire.402'];
  env.SUB[pid]['fire.402'] = ver;
  return { ok: true, parkId: pid, from, to: ver };
}

/* 专属环境迁移：导出标准交换包（含卡版本引用、二维码映射、水位），导入独立业务环境 */
function exportBundle(env, pid) {
  const bundle = { schema: 'park-exchange-v1', parkId: pid, cardRegistry: clone(env.CARDS),
    cardVersion: clone(env.SUB[pid]), layout: clone(env.LAYOUTS[pid]), collections: {}, at: tick() };
  Object.keys(env.DB).forEach(k => { bundle.collections[k] = clone(env.DB[k].filter(d => d.parkId === pid)); });
  bundle.__sourceHash = env.hash(pid);
  return bundle;
}
function importDedicated(env, bundle, resourceScope) {
  if (resourceScope !== 'dedicated-instance') return { ok: false, error: 'DEDICATED_RESOURCE_REQUIRED',
    note: '同实例分表或文件夹不能冒充独立运行资源' };
  if (!bundle || bundle.schema !== 'park-exchange-v1') return { ok: false, error: 'BAD_BUNDLE' };
  const pid = bundle.parkId;
  Object.keys(env.CARDS).forEach(k => Object.keys(env.CARDS[k]).forEach(v => {
    if (!env.CARDS[k][v]) env.CARDS[k][v] = clone(bundle.cardRegistry[k][v]);
  }));
  env.LAYOUTS[pid] = clone(bundle.layout);
  env.SUB[pid] = clone(bundle.cardVersion);
  Object.keys(bundle.collections).forEach(k => (bundle.collections[k] || []).forEach(d => env.add(k, d)));
  return { ok: true, parkId: pid, targetHash: env.hash(pid), sourceHash: bundle.__sourceHash,
    resourceScope, sourceHashMatch: env.hash(pid) === bundle.__sourceHash };
}

/* ---------------- 用例 ---------------- */
const cases = [];
function run(id, group, name, experiment, improvement, fn) {
  const t0 = process.hrtime.bigint();
  let status = 'PASS', evidence = '';
  try {
    const ev = fn();
    evidence = typeof ev === 'string' ? ev : JSON.stringify(ev);
    if (ev && ev.__status) status = ev.__status;
  } catch (e) { status = 'FAIL'; evidence = 'EXCEPTION: ' + String(e && e.message || e); }
  cases.push({ id, group, name, status, experiment, evidence, durationMs: ms(t0), improvement });
}
const mark = (s, o) => Object.assign({}, o, { __status: s });

const CFG5 = { parkId: 'P005', layout: { parkId: 'P005', parkCode: 'X05', parkName: '合成园区丁',
  buildings: [{ code: '01', name: '丁1库', zones: [['A', 'A区']] }] }, cardVersion: '1',
  members: [{ openid: 'U_P005_ADMIN', role: 'admin' }, { openid: 'U_P005_WORKER', role: 'worker' }] };
const CFG6 = { parkId: 'P006', layout: { parkId: 'P006', parkCode: 'X06', parkName: '合成园区戊',
  buildings: [{ code: '01', name: '戊1库', zones: [['A', 'A区']] }] }, cardVersion: '5',
  members: [{ openid: 'U_P006_ADMIN', role: 'admin' }] };
const CSV = (b, code) => V3_HEADER.join(',') + '\n' + b + ',A区,消火栓,合成对象,' + code;

run('C01', '配置驱动开通', '配置清单开通多园区且重复执行幂等，零全局源码发布',
  '以配置清单开通 P005/P006 后五列导入各 1 行，再重复执行同一清单；核对配置不重复、文档不重复、BASE_RELEASES=0',
  '开通入口以 parkId 为幂等键；园区差异全部落配置表，禁止按客户复制或修改业务源码',
  () => {
    const a1 = provision(MAIN, CFG5), b1 = provision(MAIN, CFG6);
    const i5 = v3Import(MAIN, 'U_P005_ADMIN', CSV('丁1库', '01-A-402-01'));
    const i6 = v3Import(MAIN, 'U_P006_ADMIN', CSV('戊1库', '01-A-402-01'));
    const a2 = provision(MAIN, CFG5), b2 = provision(MAIN, CFG6);
    assert(a1.ok && b1.ok && i5.ok && i6.ok && a2.idempotent && b2.idempotent, 'idempotent provisioning');
    assert(MAIN.BASE_RELEASES === 0 && MAIN.docs('pp_areas', 'P005').length === 1 && MAIN.docs('pp_areas', 'P006').length === 1, 'no duplicate / no release');
    return { p5: i5.uids, p6: i6.uids, repeatIdempotent: [a2.idempotent, b2.idempotent], globalReleases: MAIN.BASE_RELEASES };
  });

run('C02', '配置驱动开通', '非法配置 fail-closed，不产生半成品园区',
  '依次提交空字典、不存在卡版本、空成员三类非法配置；核对未新增 LAYOUTS 与业务文档',
  '开通前做字典/卡版本/成员完整校验并原子提交；失败配置留审计记录，禁止落半成品',
  () => {
    const before = Object.keys(MAIN.LAYOUTS).length;
    const r1 = provision(MAIN, Object.assign({}, CFG5, { parkId: 'P007', layout: { buildings: [] } }));
    const r2 = provision(MAIN, Object.assign({}, CFG5, { parkId: 'P007', cardVersion: '999' }));
    const r3 = provision(MAIN, Object.assign({}, CFG5, { parkId: 'P007', members: [] }));
    assert(r1.error === 'INVALID_LAYOUT' && r2.error === 'INVALID_CARD_VERSION' && r3.error === 'NO_MEMBERS', 'all rejected');
    assert(Object.keys(MAIN.LAYOUTS).length === before && MAIN.docs('pp_areas', 'P007').length === 0, 'no partial state');
    return { errors: [r1.error, r2.error, r3.error], layoutsUnchanged: Object.keys(MAIN.LAYOUTS).length === before };
  });

run('M01', '专属环境迁移', '按标准交换包迁至独立业务环境，哈希/二维码/卡版本引用/水位全等',
  '在 P005 执行检查并导出交换包 → 导入独立业务环境模拟器 → 逐项比对记录数、源/目标哈希、卡版本注册与订阅、uid/qrToken 与水位；核对原环境 P006 不变',
  '专属迁移只用标准交换包，保留统一公共卡版本注册接口；迁移前后做逐集合哈希对账并留审计',
  () => {
    doCheck(MAIN, 'U_P005_ADMIN', '1', '迁移前检查');
    const before6 = MAIN.hash('P006');
    const bundle = exportBundle(MAIN, 'P005');
    const r = importDedicated(DEDICATED, bundle, 'dedicated-instance');
    const srcPts = MAIN.docs('pp_areas', 'P005')[0].points.map(p => p.uid + ':' + p.qrToken);
    const dstPts = DEDICATED.docs('pp_areas', 'P005')[0].points.map(p => p.uid + ':' + p.qrToken);
    const srcChk = MAIN.docs('pp_checks', 'P005').map(d => d.cardVersion + ':' + sha(d.itemsSnapshot));
    const dstChk = DEDICATED.docs('pp_checks', 'P005').map(d => d.cardVersion + ':' + sha(d.itemsSnapshot));
    const srcMeta = MAIN.docs('pp_meta', 'P005').sort((a, b) => a._id.localeCompare(b._id)).map(d => d._id + '=' + d.n);
    const dstMeta = DEDICATED.docs('pp_meta', 'P005').sort((a, b) => a._id.localeCompare(b._id)).map(d => d._id + '=' + d.n);
    assert(r.ok && r.sourceHashMatch, 'hash equal');
    assert(JSON.stringify(srcPts) === JSON.stringify(dstPts), 'QR mapping equal');
    assert(JSON.stringify(srcChk) === JSON.stringify(dstChk) && dstChk.length > 0, 'check history & card refs equal');
    assert(JSON.stringify(srcMeta) === JSON.stringify(dstMeta), 'watermarks equal');
    assert(DEDICATED.SUB.P005['fire.402'] === '1' && DEDICATED.CARDS['fire.402']['1'], 'card interface preserved');
    assert(MAIN.hash('P006') === before6, 'source env other park untouched');
    return { sourceHash: r.sourceHash, targetHash: r.targetHash, qr: dstPts, checks: dstChk.length,
      cardVersion: DEDICATED.SUB.P005['fire.402'], watermarks: dstMeta, p6Hash: before6 };
  });

run('M02', '专属环境迁移', '拒绝以同实例分表/文件夹冒充独立运行资源',
  '以 resourceScope="same-instance-folder" 发起专属迁移；核对被拒绝且目标环境无写入',
  '专属服务校验必须落到独立数据库/独立业务环境资源标识，禁止仅靠表前缀或目录区分',
  () => {
    const bundle = exportBundle(MAIN, 'P006');
    const r = importDedicated(DEDICATED, bundle, 'same-instance-folder');
    assert(!r.ok && r.error === 'DEDICATED_RESOURCE_REQUIRED', 'fake dedicated rejected');
    assert(DEDICATED.docs('pp_areas', 'P006').length === 0, 'no write');
    return { error: r.error, note: r.note, dedicatedEnvCount: 1 };
  });

run('P01', '公共卡发布升级回退', '发布 v6 → 主动启用园区升级 → 回退 v5，历史快照与未启用园区不变',
  '发布合法 fire.402 v6；P006 升级 v6 并执行检查；再回退 P006 到 v5；比对 v2/v5/v6 历史快照与 P005 的 v1 订阅',
  '公共卡按 cardKey+version 只追加；园区订阅可回退；历史记录固化当时版本与条款快照，不随订阅回退改写',
  () => {
    doCheck(MAIN, 'U_P006_ADMIN', '5', 'v5期检查');
    const h5Before = MAIN.hash('P005');
    const pub = publishCard(MAIN, '6', [{ id: 'c1', lv: 'A', t: '栓体完好[V6]' }, { id: 'c2', lv: 'A', t: '水带齐全[V6]' }], true);
    const up = switchCard(MAIN, 'P006', '6');
    const c6 = doCheck(MAIN, 'U_P006_ADMIN', '6', 'v6期检查');
    const back = switchCard(MAIN, 'P006', '5');
    const hist = MAIN.docs('pp_checks', 'P006').map(d => d.cardVersion + ':' + sha(d.itemsSnapshot));
    assert(pub.ok && up.ok && c6.cardVersion === '6' && back.ok && back.to === '5', 'publish/upgrade/rollback');
    assert(hist.some(h => h.startsWith('5:')) && hist.some(h => h.startsWith('6:')), 'history keeps both versions');
    assert(MAIN.SUB.P005['fire.402'] === '1' && MAIN.hash('P005') === h5Before, 'non-enabled park untouched');
    return { published: '6', upgraded: up, rolledBack: back, historyVersions: hist.map(x => x.slice(0, 1)), p5Hash: h5Before };
  });

run('D01', '故障处置策略', '单园区写入故障自动降级只读并告警，另一园区继续；恢复后水位对账',
  '模拟 P005 写入失败触发只读降级与告警日志，同期 P006 导入成功；解除故障后 P005 恢复写入并核对水位连续',
  '故障处置按园区维度熔断降级，不全局停机；恢复后以 crev/uidSeq 对账防重放（策略级模拟，不消除共享层风险）',
  () => {
    const faultPark = 'P005';
    let faultActive = true;
    const degraded = {};
    const write = (openid, csv) => {
      const pid = MAIN.ROLES[openid].parkIds[0];
      if (pid === faultPark && faultActive) {
        degraded[pid] = true;
        return { ok: false, error: 'PARK_WRITE_FAILED' };
      }
      return v3Import(MAIN, openid, csv);
    };
    const r5 = write('U_P005_ADMIN', CSV('丁1库', '01-A-402-02'));
    MAIN.add('pp_logs', { parkId: 'P005', action: 'degradeReadOnly', alert: true, at: tick() });
    const r6 = write('U_P006_ADMIN', CSV('戊1库', '01-A-402-02'));
    faultActive = false;
    delete degraded[faultPark];
    const r5b = write('U_P005_ADMIN', CSV('丁1库', '01-A-402-03'));
    assert(r5.error === 'PARK_WRITE_FAILED' && r6.ok && r5b.ok, 'park-scoped degrade & recover');
    const seq5 = MAIN.docs('pp_meta', 'P005').find(d => d._id === 'UID_SEQ:P005').n;
    assert(seq5 === 2, 'no uid gap on failed write');
    return { p5Fault: r5.error, p6Written: r6.written, p5Recovered: r5b.written, uidSeq: seq5,
      alertLogged: MAIN.docs('pp_logs', 'P005').some(d => d.action === 'degradeReadOnly') };
  });

run('N01', '实测成本与剩余风险', '云端实例/存储/流量/备份费用与真机回归实测',
  '本轮未创建云环境、未部署、未产生费用，未做真机与云端容量实测',
  '隔离测试环境获批后按园区规模实测资源消耗与运维工时；商业报价不在公开区披露',
  () => mark('UNTESTED', { reason: '离线模拟无云资源与费用实测；成本数字未测，不估算报价' }));

const count = s => cases.filter(c => c.status === s).length;
const summary = { total: cases.length, pass: count('PASS'), fail: count('FAIL'), untested: count('UNTESTED') };
const result = {
  ticket: 'SG-P002-20261230-01', round: 'FINAL_CONFIG_DEPLOY_MIGRATION_CARD_ROLLBACK',
  mode: 'LOCAL_OFFLINE_SIMULATION_NOT_CLOUD_TEST', generatedAt: '2026-12-30',
  preservedRounds: { 'sim-results.json': '15/15 PASS', 'sim-resilience-results.json': '11 PASS / 0 FAIL / 4 UNTESTED / 2 NOT_ISOLATED / 1 ANALYSIS' },
  summary, cases,
};
fs.writeFileSync(path.join(__dirname, 'sim-final-results.json'), JSON.stringify(result, null, 2), 'utf8');
console.log('=== SG-P002-20261230-01 最终轮补充离线验证（非云端实测）===');
cases.forEach(c => console.log('[' + c.status + '] ' + c.id + ' ' + c.group + '｜' + c.name + ' (' + c.durationMs + 'ms) → ' + c.evidence));
console.log('SUMMARY: ' + JSON.stringify(summary));
process.exit(summary.fail ? 1 : 0);
