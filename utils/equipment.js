'use strict';

module.exports = function create(services) {
  const { now, CYCLE_DAYS, isObj } = services;

  function findPoint(d, code) {
    for (let i = 0; i < d.areas.length; i++) {
      const a = d.areas[i];
      for (let j = 0; j < a.points.length; j++) {
        /* scanCode 别名（2026-12-02）：无实体码的专项点位（如培训月检 TR-M-001）免扫直达 */
        if (a.points[j].c === code || a.points[j].scanCode === code) return { area: a, point: a.points[j] };
      }
    }
    return null;
  }
  function isOverdue(p, base) {
    if (p.disabled || p.done || !p.owner || !p.last) return false;
    const t = new Date(p.last.replace(/-/g, '/') + ' 00:00:00').getTime();
    if (isNaN(t)) return false;
    return (base - t) > CYCLE_DAYS * 86400000;
  }
  function lastInfo(p) {
    const none = { text: '无记录', days: -1, overdue: false };
    if (!isObj(p) || !p.last) return none;
    const t = new Date(String(p.last).replace(/-/g, '/') + ' 00:00:00').getTime();
    if (isNaN(t)) return none;
    const days = Math.floor((now() - t) / 86400000);
    const tail = days <= 0 ? '（今天）' : (days === 1 ? '（昨天）' : '（距今 ' + days + ' 天）');
    return { text: p.last + tail, days: days, overdue: isOverdue(p, now()) };
  }
  return { findPoint, isOverdue, lastInfo };
};
