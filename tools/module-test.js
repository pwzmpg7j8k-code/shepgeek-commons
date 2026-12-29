'use strict';
const assert = require('assert');
const store = require('../utils/store');
const actions = require('../utils/module-actions');

module.exports = function testModules() {
  assert.strictEqual(store.lastInfo(null).text, '无记录');
  assert.ok(store.lastInfo({ last: '2026-12-01', owner: 'test', done: false }).text.startsWith('2026-12-01'));
  const parkConfig = require('../utils/park-module-config');
  const p001 = parkConfig.getParkConfig('P001');
  assert.strictEqual(parkConfig.validate(p001).ok, true);
  assert.strictEqual(parkConfig.getParkConfig('P002'), null, '未配置园区必须返回空，不回落到 P001');
  /* 2026-12-21 决策"默认 P001 开启"：四模块 enabled 全开；B03 业务项仍 planned，故下一行 itemEnabled 为 false */
  assert.deepStrictEqual(parkConfig.enabledModules(p001), ['B01', 'B02', 'B03', 'B04']);
  assert.strictEqual(parkConfig.itemEnabled(p001, 'fire_equipment'), true);
  assert.strictEqual(parkConfig.itemEnabled(p001, 'equipment_ledger'), false);
  assert.strictEqual(parkConfig.catalog.items.special_equipment_inspection.moduleId, 'B03');
  assert.strictEqual(parkConfig.itemEnabled(p001, 'special_equipment_inspection'), true);
  assert.strictEqual(parkConfig.moduleItems(p001, 'B02').some(x => x.id === 'special_equipment_inspection'), false);
  assert.strictEqual(parkConfig.moduleItems(p001, 'B03').some(x => x.id === 'special_equipment_inspection'), true);
  assert.strictEqual(parkConfig.catalog.items.equipment_ledger.moduleId, 'B03');
  assert.strictEqual(parkConfig.catalog.auxiliary.point_ledger.kind, 'platform');
  assert.strictEqual(parkConfig.catalog.auxiliary.hazardous_work.kind, 'extension');
  const invalidConfig = Object.assign({}, p001, { modules: Object.assign({}, p001.modules, {
    B01: { enabled: false, items: { fire_equipment: { enabled: true } } }
  }) });
  assert.ok(parkConfig.validate(invalidConfig).errors.includes('ITEM_WITH_MODULE_DISABLED:fire_equipment'));
  const ids = ['B01', 'B02', 'B03', 'B04'];
  assert.throws(() => store.createModules(['unknown']), RangeError);
  for (let mask = 0; mask < 16; mask++) {
    const selected = ids.filter((id, i) => mask & (1 << i));
    const modules = store.createModules(selected);
    assert.deepStrictEqual(Object.keys(modules), selected);
    const policy = require('../utils/module-policy')(modules);
    const f = policy.flags;
    assert.strictEqual(policy.status('admin').length, 4);
    for (const role of ['leader', 'worker', 'dev']) {
      assert.deepStrictEqual(policy.status(role).map(m => m.id), selected);
    }
    assert.strictEqual(policy.nav('assign'), !!(mask & 11));
    assert.strictEqual(policy.nav('tasks'), !!(mask & 3));
    assert.strictEqual(policy.route('points'), !!(mask & 4));
    /* 2026-12-28：B03 启用后特种设备检查可进点检页 */
    assert.strictEqual(policy.route('check'), !!(mask & 15));
    assert.strictEqual(policy.nav('hz'), !!(mask & 8));
    assert.strictEqual(policy.route('verify'), f.hazard);
    assert.strictEqual(policy.enabled('fire'), !!(mask & 1));
    assert.strictEqual(policy.enabled('store'), !!(mask & 2));
    assert.strictEqual(policy.enabled('member'), !!(mask & 4));
    assert.strictEqual(policy.enabled('verify'), !!(mask & 8));
    const api = actions(modules, store.findPoint, (code, error) => ({ code, error }));
    const points = ['fire', 'forklift'].map(biz => ({ c: biz, biz, owner: 'test', n: biz }));
    const d = { __sandbox: true, currentUser: 'test', role: store.ROLE.WORKER,
      areas: [{ key: 'test', points }], checks: [], hazards: [], counters: {},
      logs: [], messages: [], scans: {}, flowStep: 0 };
    if (modules.B01 || modules.B02 || modules.B04) {
      assert.strictEqual(api.scan(d, 'unknown').code, 'POINT_NOT_FOUND');
    }
    if (modules.B03) assert.strictEqual(modules.B03.findPoint(d, 'fire').point, points[0]);
    points.forEach(({ biz }, i) => {
      /* 2026-12-28：fire 归 B01，forklift 归 B03 */
      const mod = biz === 'fire' ? modules.B01 : modules.B03;
      if (mod) {
        assert.strictEqual(mod.scan(d, points[1-i].biz).code, 'MODULE_MISMATCH');
        assert.ok(mod.checklist(biz).length);
        assert.ok(!api.scan(d, biz).error);
        assert.deepStrictEqual(api.submitCheck(d, biz, mod.itemIds(biz), true, 'test.jpg'), {});
      } else {
        assert.strictEqual(api.submitCheck(d, biz, []).code, 'MODULE_DISABLED');
      }
    });
    if (modules.B04) {
      assert.ok(!api.scan(d, 'fire').error);
      const result = api.reportHazard(d, 'fire', { level: 'B', reason: store.REASON_DICT[0],
        desc: 'test hazard description' });
      assert.ok(result.id);
      assert.strictEqual(modules.B04.findHazard(d, result.id), d.hazards[0]);
    }
    if (modules.B01 && modules.B02) {
      assert.strictEqual(modules.B02.scanValid(d, 'fire'), false);
      assert.strictEqual(modules.B01.scanValid(d, 'forklift'), false);
      points[0].biz = 'forklift';
      assert.strictEqual(modules.B02.scanValid(d, 'fire'), false);
      points[0].biz = 'fire';
    }
    if (modules.B04 && modules.B01) {
      assert.ok(!modules.B04.scan(d, 'fire').error);
      assert.strictEqual(modules.B01.scanValid(d, 'fire'), false);
      assert.strictEqual(api.submitCheck(d, 'fire', []).code, 'NOT_SCANNED');
    }
    const before = JSON.stringify(d);
    const view = policy.view(d, store.recalc);
    /* 2026-12-28：特种设备类点位随 B03 准入，区域可见性按 fire || equipment 判定 */
    assert.strictEqual(view.areas.length, (f.fire || f.equipment) ? 1 : 0);
    assert.strictEqual(view.hazards.length, f.hazard ? 1 : 0);
    assert.strictEqual(view.checks.length, Number(f.fire) + Number(f.equipment));
    assert.strictEqual(policy.enabled('spec'), f.equipment);
    assert.strictEqual(JSON.stringify(d), before);
    if (f.inspect) {
      const code = f.fire ? 'fire' : 'forklift';
      const prev = d.scans[code];
      d.scans[code] = Object.assign({}, prev);
      delete d.scans[code].biz;
      assert.strictEqual(modules[f.fire ? 'B01' : 'B02'].scanValid(d, code), false);
      d.scans[code] = prev;
    }
    const off = actions(store.createModules([]), store.findPoint, code => ({ code }));
    Object.keys(off).forEach(name => assert.strictEqual(off[name](d, 'fire').code, 'MODULE_DISABLED'));
    assert.strictEqual(JSON.stringify(d), before);
  }
};
