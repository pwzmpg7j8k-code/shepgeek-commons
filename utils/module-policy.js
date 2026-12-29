'use strict';

// 只描述本地业务可用性。不能据此授权云端操作或改变账号身份。
const names = { B01: '消防点检', B02: '安全检查', B03: '设备管理', B04: '隐患管理' };
function create(modules) {
  const fire = !!modules.B01;
  const safety = !!modules.B02;
  const equipment = !!modules.B03;
  const hazard = !!modules.B04;
  const inspect = fire || safety;
  const scan = inspect || hazard;
  const flags = Object.freeze({ fire, safety, equipment, hazard, inspect, scan });
  const grid = {
    fire, store: safety, key: safety, elec: safety, dorm: safety, spec: equipment,
    verify: hazard, report: inspect, member: equipment, task: inspect
  };
  const routes = { assign: scan, verify: hazard, report: hazard, points: equipment,
    tpl: safety || equipment, check: scan || equipment, ledger: inspect, flow: inspect || hazard };
  function enabled(key) {
    return !Object.prototype.hasOwnProperty.call(grid, key) || grid[key];
  }
  function route(key) {
    return !Object.prototype.hasOwnProperty.call(routes, key) || routes[key];
  }
  function nav(key) {
    if (key === 'hz') return hazard;
    if (key === 'tasks') return inspect;
    if (key === 'rp') return inspect || hazard;
    return route(key);
  }
  /* 2026-12-28：特种设备类点位（叉车/电梯/压力容器）随 B03 准入，不再随 B02 */
  const SPECIAL_BIZ = ['forklift', 'lift', 'vessel'];
  function canCheck(point) {
    const biz = (point && point.biz) || 'fire';
    if (biz === 'fire') return fire;
    if (SPECIAL_BIZ.indexOf(biz) >= 0) return equipment;
    return safety;
  }
  // 隐患扫码也需要已指派点位，不能以关闭设备台账为由撤销归属。
  function assignable(point, cat) {
    return (canCheck(point) || hazard) && (!cat || (point.biz || 'fire') === cat);
  }
  function status(role) {
    return Object.keys(names).filter(id => role === 'admin' || !!modules[id])
      .map(id => ({ id, name: names[id], enabled: !!modules[id] }));
  }
  function areaView(areas, recalc, allowed = canCheck) {
    return areas.map(a => {
      const copy = Object.assign({}, a, { points: a.points.filter(p => allowed(p)) });
      recalc(copy);
      return copy;
    }).filter(a => a.points.length);
  }
  // 只供渲染，切勿把按模块过滤的视图传给 save 或云同步。
  function view(d, recalc) {
    const areas = areaView(d.areas, recalc);
    const codes = new Set();
    areas.forEach(a => a.points.forEach(p => {
      codes.add(p.c);
      if (p.scanCode) codes.add(p.scanCode);
    }));
    return Object.assign({}, d, {
      areas,
      checks: fire && safety && equipment ? d.checks : d.checks.filter(c => codes.has(c.code)),
      hazards: hazard ? d.hazards : [],
      messages: d.messages.filter(m => m.hz ? hazard : scan)
    });
  }
  return Object.freeze({ flags, enabled, route, nav, canCheck, assignable, status, areaView, view });
}
module.exports = create;
