'use strict';
const assert = require('assert');
const sandbox = require('./module-sandbox');
const ids = ['B01', 'B02', 'B03', 'B04'];

module.exports = function testJourneys() {
  for (let mask = 0; mask < 16; mask++) {
    const selected = ids.filter((_, i) => mask & (1 << i));
    const { store, data, page, events } = sandbox(selected);
    const fire = !!(mask & 1), safety = !!(mask & 2), equipment = !!(mask & 4), hazard = !!(mask & 8);
    assert.ok(store.selfTest().every(x => x.pass));
    const people = store.PEOPLE;
    const area = data.areas.find(a => a.points.length > 1 && !a.disabled);
    const first = area.points[0];
    const second = area.points[1];
    first.biz = 'fire';
    second.biz = 'forklift';
    first.owner = second.owner = '';
    data.role = 'admin';
    const res = store.assignWhole(data, area.key, people[0], 'fire');
    assert.strictEqual(!res.error, fire || hazard);
    assert.strictEqual(second.owner, '');
    assert.strictEqual(first.owner, fire || hazard ? people[0] : '');
    /* 2026-12-28：forklift 归 B03 设备管理，指派与点检准入随 equipment */
    assert.strictEqual(!store.assignSingle(data, area.key, second.c, people[0]).error, equipment || hazard);
    data.role = 'leader';
    assert.strictEqual(store.assignWhole(data, area.key, people[1]).code, 'ROLE_NOT_ALLOWED');
    data.currentUser = people[0];
    data.role = 'worker';
    for (const [pt, enabled] of [[first, fire], [second, equipment]]) {
      const r = store.scan(data, pt.c);
      assert.strictEqual(!r.error, enabled || hazard);
      if (r.error) continue;
      assert.strictEqual(typeof store.lastInfo(pt).text, 'string');
      assert.strictEqual(data.scans[pt.c].hazardOnly, !enabled);
      if (!enabled) assert.strictEqual(store.submitCheck(data, pt.c, []).code, 'MODULE_DISABLED');
    }
    // 验证实际页面绑定值，避免只检查接口存在或 onLoad 不抛错。
    const home = page('index', 'admin');
    const grid = home.data.grid9.map(x => x.key);
    assert.strictEqual(grid.includes('b01'), true);
    assert.strictEqual(grid.includes('b02'), true);
    assert.strictEqual(grid.includes('member'), !!(mask & 4));
    assert.strictEqual(grid.includes('b04'), true);
    assert.strictEqual(home.data.enabledCount, 4);
    const businessItem = 'warehouse_handling';
    home.goModuleItem({ currentTarget: { dataset: { module: 'B02', item: businessItem } } });
    if (safety) assert.strictEqual(events.some(event => event.url === '/pages/tpl/tpl?cat=store'), false, 'unavailable module config blocks navigation');
    const nav = home.data.navItems.map(x => x.key);
    // 0.4.7.39：指派键已从底部导航移除（改由首页 B01/B02 检查项目独立页进入），
    // 「我的记录」补入原位置；mine 不受模块开关影响，恒在。
    assert.strictEqual(nav.includes('mine'), true);
    assert.strictEqual(nav.includes('assign'), false);
    assert.strictEqual(nav.includes('verify'), hazard);
    assert.strictEqual(nav.includes('tasks'), fire || safety);
    const park = page('park', 'leader', { tab: 'hz' }).data;
    assert.strictEqual(park.tab, hazard ? 'hz' : 'park');
    const leaderNav = park.navItems.map(x => x.key);
    assert.strictEqual(leaderNav.includes('park'), true);
    assert.strictEqual(leaderNav.includes('verify'), hazard);
    assert.strictEqual(leaderNav.includes('flow'), fire || safety || hazard);
    assert.strictEqual(leaderNav.includes('assign'), false);
    assert.strictEqual(leaderNav.includes('tasks'), false);
    const leaderHome = page('park', 'leader');
    leaderHome.openMod({ currentTarget: { dataset: { i: 0 } } });
    assert.strictEqual(leaderHome.data.tab, 'enterprise');
    assert.strictEqual(park.modules.some(x => x.cls === 'm4'), fire || safety);
    assert.strictEqual(park.modules.some(x => x.cls === 'm5'), hazard);
    assert.strictEqual(page('assign', 'leader').data.areas.length, 0);
    assert.strictEqual(page('points', 'worker').data.rows.length, 0);
    for (const [point, enabled] of [[first, fire], [second, equipment]]) {
      const check = page('check', 'worker', { code: point.c });
      assert.strictEqual(!!check.data.point, enabled || hazard);
      assert.strictEqual(!!check.data.canInspect, enabled);
      assert.strictEqual(check.data.items.length > 0, enabled);
      check.openReport();
      assert.strictEqual(check.data.hzMask, hazard);
      if (!enabled) {
        const count = data.checks.length;
        check.submit();
        assert.strictEqual(data.checks.length, count);
      }
    }
    const report = page('report', 'worker', { code: first.c });
    assert.strictEqual(!!report.data.pointName, hazard);
    const device = page('points', 'admin');
    // 点位页已改为云端点位库（2026-12-17 取消本地暂存，录入即入云）：验证 B03 门禁正确 + 云端点位库能力就绪。
    assert.strictEqual(device.data.entered === true, !!(mask & 4));
    assert.strictEqual(typeof device.parseBatch === 'function' && typeof device.importBatch === 'function' && typeof device.loadCloudPoints === 'function' && Array.isArray(device.data.points), true);
    assert.strictEqual(Array.isArray(device.data.drafts), false, '本地暂存drafts已取消');
    const profile = page('profile', 'worker').data;
    assert.strictEqual(profile.mod.scan, fire || safety || hazard);
    assert.strictEqual(profile.navItems.map(x => x.key).join(','), 'message,profile');
    for (const path of require('../app.json').pages) {
      const key = path.split('/')[1];
      const role = key === 'park' ? 'leader' :
        ['tasks', 'check', 'message', 'profile', 'mine'].includes(key) ? 'worker' : 'admin';
      page(key, role);
    }
  }
};
