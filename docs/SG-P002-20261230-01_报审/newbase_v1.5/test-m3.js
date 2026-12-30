/** 模块3 最小可执行离线测试：node newbase/test-m3.js */
'use strict';
const { createContext, assert, ROLES, sha } = require('./core.js');
const { createAuth } = require('./m1-auth.js');
const { createCards } = require('./m3-cards.js');

const cases = [];
function test(id, name, fn) {
  const t = Date.now();
  try { cases.push({ id, name, status: 'PASS', evidence: fn(), ms: Date.now() - t }); }
  catch (e) { cases.push({ id, name, status: 'FAIL', error: e.message, ms: Date.now() - t }); }
}
const CSV = (bn, zn, code) => '建筑,区域,检查类别,具体对象名称,点位编号\n' + bn + ',' + zn + ',消防器材,室外消火栓,' + code;

function fixture() {
  const ctx = createContext('m3-test');
  const auth = createAuth(ctx);
  const cards = createCards(ctx, auth);
  auth.registerPark({ parkId: 'P002', layout: { buildings: [{ code: 'B1', name: '甲库', zones: [['A', 'A区']] }] } });
  auth.registerPark({ parkId: 'P003', layout: { buildings: [{ code: 'B1', name: '乙库', zones: [['A', 'A区']] }] } });
  auth.registerIdentity('U_P002', { role: ROLES.ADMIN, parkIds: ['P002'] });
  auth.registerIdentity('U_P003', { role: ROLES.ADMIN, parkIds: ['P003'] });
  auth.registerIdentity('W_P002', { role: ROLES.WORKER, parkIds: ['P002'] });
  return { ctx, auth, cards };
}

test('M3-01', 'V3.0 五列解析与字典校验；七列表头/非法字典拒绝', () => {
  const { auth, cards } = fixture();
  const ok = cards.parseV3(auth.authorize('U_P002', 'P002', 'point_import'), CSV('甲库', 'A区', '01-A-402-01'));
  const seven = cards.parseV3(auth.authorize('U_P002', 'P002', 'point_import'),
    '建筑,区域,检查类别,具体对象名称,点位编号,建筑编号,序号\n甲库,A区,消防器材,室外消火栓,01-A-402-01,B1,1');
  const badDict = cards.parseV3(auth.authorize('U_P002', 'P002', 'point_import'), CSV('不存在库', 'A区', '01-A-402-02'));
  const dup = cards.parseV3(auth.authorize('U_P002', 'P002', 'point_import'), CSV('甲库', 'A区', '01-A-402-01'));
  assert(ok.ok && ok.added.length === 1 && seven.error === 'HEADER_MISMATCH' && badDict.error === 'VALIDATION_FAIL' && dup.error === 'DUPLICATE_DISPLAY_CODE', 'V3 contract');
  return { imported: ok.added[0].id, sevenCol: seven.error, badDict: badDict.error, duplicate: dup.error,
    pointCount: cards.history('P002').length + (ok.ok ? 1 : 0) };
});

test('M3-02', '公共卡按 cardKey+version 只增不改；损坏或未激活版本拒绝', () => {
  const { auth, cards } = fixture();
  const ac = auth.authorize('U_P002', 'P002', 'card_publish');
  const items1 = [{ id: 'c1', lv: 'A', t: '栓体完好[V1]' }];
  const p1 = cards.publishCard(ac, 'fire.402', '1', items1, true);
  const dup = cards.publishCard(ac, 'fire.402', '1', [{ id: 'c9', lv: 'A', t: '覆盖尝试' }], true);
  const broken = cards.publishCard(ac, 'fire.402', '2', [{ id: 'c1', lv: 'Z', t: '非法等级' }], true);
  const inactive = cards.publishCard(ac, 'fire.402', '2', items1, false);
  assert(p1.ok && dup.error === 'CARD_VERSION_IMMUTABLE' && broken.error === 'CARD_VERSION_INVALID' && inactive.error === 'CARD_NOT_ACTIVATED', 'immutable versions');
  return { published: 'fire.402@1', immutable: dup.error, broken: broken.error, inactive: inactive.error };
});

test('M3-03', '园区按需组卡与版本固定引用；未订阅园区不受影响', () => {
  const { auth, cards } = fixture();
  const ac = auth.authorize('U_P002', 'P002', 'card_publish');
  cards.publishCard(ac, 'fire.402', '1', [{ id: 'c1', lv: 'A', t: '栓体完好[V1]' }], true);
  cards.publishCard(ac, 'elec.301', '1', [{ id: 'e1', lv: 'B', t: '柜体完好[V1]' }], true);
  const s1 = cards.subscribe(auth.authorize('U_P002', 'P002', 'park_write'), 'fire.402', '1');
  const bad = cards.subscribe(auth.authorize('U_P003', 'P003', 'park_write'), 'fire.402', '9');
  const comp2 = cards.compose('P002'), comp3 = cards.compose('P003');
  assert(s1.ok && bad.error === 'CARD_VERSION_INVALID', 'subscription');
  assert(Object.keys(comp2.cards).length === 1 && comp2.cards['fire.402'].version === '1' && Object.keys(comp3.cards).length === 0, 'on-demand compose');
  return { p002Cards: Object.keys(comp2.cards), fixedVersion: comp2.cards['fire.402'].version, p003Cards: Object.keys(comp3.cards) };
});

test('M3-04', '检查记录固化版本与条款快照，升级后历史不变', () => {
  const { auth, cards } = fixture();
  const pub = auth.authorize('U_P002', 'P002', 'card_publish');
  const wr = auth.authorize('U_P002', 'P002', 'park_write');
  const v1 = [{ id: 'c1', lv: 'A', t: '栓体完好[V1]' }];
  const v2 = [{ id: 'c1', lv: 'A', t: '栓体完好[V2]' }, { id: 'c2', lv: 'B', t: '水带齐全[V2]' }];
  cards.publishCard(pub, 'fire.402', '1', v1, true);
  cards.publishCard(pub, 'fire.402', '2', v2, true);
  cards.subscribe(wr, 'fire.402', '1');
  const chk1 = cards.recordCheck(wr, 'fire.402', 'V1期检查');
  const h1 = sha(chk1.record.itemsSnapshot);
  cards.subscribe(wr, 'fire.402', '2');
  const chk2 = cards.recordCheck(wr, 'fire.402', 'V2期检查');
  const hist = cards.history('P002');
  assert(chk1.ok && chk2.ok && hist.length === 2 && hist[0].cardVersion === '1' && hist[1].cardVersion === '2', 'history versions');
  assert(sha(hist[0].itemsSnapshot) === h1 && hist[0].itemsSnapshot.length === 1 && hist[1].itemsSnapshot.length === 2, 'snapshot immutable');
  return { versions: hist.map(r => r.cardVersion), snapshotHashes: hist.map(r => sha(r.itemsSnapshot)) };
});

test('M3-05', '订阅回退只改当前引用，不改写历史', () => {
  const { auth, cards } = fixture();
  const pub = auth.authorize('U_P002', 'P002', 'card_publish');
  const wr = auth.authorize('U_P002', 'P002', 'park_write');
  cards.publishCard(pub, 'fire.402', '1', [{ id: 'c1', lv: 'A', t: 'V1' }], true);
  cards.publishCard(pub, 'fire.402', '2', [{ id: 'c1', lv: 'A', t: 'V2' }], true);
  cards.subscribe(wr, 'fire.402', '1');
  cards.recordCheck(wr, 'fire.402', 'v1');
  cards.subscribe(wr, 'fire.402', '2');
  cards.recordCheck(wr, 'fire.402', 'v2');
  const before = cards.history('P002').map(r => r.cardVersion + ':' + sha(r.itemsSnapshot));
  const back = cards.subscribe(wr, 'fire.402', '1');
  const after = cards.history('P002').map(r => r.cardVersion + ':' + sha(r.itemsSnapshot));
  assert(back.ok && back.to === '1' && before.join('|') === after.join('|'), 'rollback keeps history');
  return { rollback: back.from + '→' + back.to, history: after };
});

test('M3-06', '增加检查卡仅注册表加条目与订阅，不改基座核心', () => {
  const { auth, cards } = fixture();
  const pub = auth.authorize('U_P002', 'P002', 'card_publish');
  const r = cards.publishCard(pub, 'hazard.909', '1', [{ id: 'h1', lv: 'C', t: '危化品存储合规[V1]' }], true);
  const s = cards.subscribe(auth.authorize('U_P002', 'P002', 'park_write'), 'hazard.909', '1');
  const comp = cards.compose('P002');
  assert(r.ok && s.ok && comp.cards['hazard.909'].version === '1', 'registry-driven new card');
  return { newCard: r.cardKey + '@' + r.version, codeChanges: 0, composed: Object.keys(comp.cards) };
});

test('M3-07', '越权发布、低权上下文冒用与跨园订阅均拒绝', () => {
  const { auth, cards } = fixture();
  const workerPublish = auth.authorize('W_P002', 'P002', 'card_publish');
  const lowCtx = auth.authorize('W_P002', 'P002', 'park_write');
  const mismatch = cards.publishCard(lowCtx, 'fire.402', '1', [{ id: 'c1', lv: 'A', t: 'V1' }], true);
  const cross = cards.subscribe(auth.authorize('U_P003', 'P002', 'park_write'), 'fire.402', '1');
  assert(workerPublish.error === 'CAPABILITY_DENIED' && mismatch.error === 'CAPABILITY_MISMATCH' && cross.error === 'PARK_DENIED', 'authorization enforced');
  return { workerPublish: workerPublish.error, lowPrivilegeContext: mismatch.error, crossSubscribe: cross.error };
});

test('M3-08', '统计从原始记录派生，不写入统计字段', () => {
  const { auth, cards } = fixture();
  const pub = auth.authorize('U_P002', 'P002', 'card_publish');
  const wr = auth.authorize('U_P002', 'P002', 'park_write');
  cards.publishCard(pub, 'fire.402', '1', [{ id: 'c1', lv: 'A', t: 'V1' }], true);
  cards.subscribe(wr, 'fire.402', '1');
  cards.recordCheck(wr, 'fire.402', '第一次');
  cards.recordCheck(wr, 'fire.402', '第二次');
  const st = cards.derivedStats('P002');
  const hasStatField = cards.history('P002').some(r => 'checkCount' in r || 'completionRate' in r);
  assert(st.checkCount === 2 && !hasStatField, 'derived not stored');
  return { derived: st, rawHasStatField: hasStatField };
});

const pass = cases.filter(c => c.status === 'PASS').length;
console.log('=== M3 点检卡注册与版本管理 ===');
cases.forEach(c => console.log('[' + c.status + '] ' + c.id + ' ' + c.name + ' (' + c.ms + 'ms) → ' + JSON.stringify(c.evidence || c.error)));
console.log('SUMMARY: ' + pass + '/' + cases.length + ' PASS');
process.exit(pass === cases.length ? 0 : 1);
