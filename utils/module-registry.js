'use strict';

// Local composition only. Cloud authorization still applies to every write.
module.exports = function registry(api) {
  /* 2026-12-28：特种设备类检查能力归 B03，B02 仅保留其余非消防检查能力 */
  const SPECIAL_BIZ = ['forklift', 'lift', 'vessel'];
  function inspection(match) {
    function belongs(biz) {
      if (!biz || biz === 'fire') return match('fire');
      return !!biz && Object.prototype.hasOwnProperty.call(api.templates, biz) && match(biz);
    }
    function byPoint(fn) {
      return function (data, code, ...args) {
        const result = api.findPoint(data, code);
        if (result && !belongs(result.point.biz)) {
          return api.deny('MODULE_MISMATCH', '点位不属于当前检查模块');
        }
        return fn(data, code, ...args);
      };
    }
    function template(fn) {
      return function (biz) {
        if (!belongs(biz)) throw new RangeError('检查模板与模块不匹配');
        return fn(biz || 'fire');
      };
    }
    return {
      scan: byPoint(api.scan), submitCheck: byPoint(api.submitCheck),
      checklist: template(api.checklist), itemIds: template(api.itemIds),
      needPhoto: template(api.needPhoto), scanValid(data, code) {
        const entry = api.findPoint(data, code);
        return !!entry && belongs(entry.point.biz) && api.scanValid(data, code);
      }
    };
  }
  const catalog = {
    B01: () => inspection(biz => biz === 'fire'),
    B02: () => inspection(biz => biz !== 'fire' && SPECIAL_BIZ.indexOf(biz) < 0),
    /* B03 承接特种设备检查（叉车/电梯/压力容器）的点检能力，同时保留点位查询能力 */
    B03: () => Object.assign(inspection(biz => SPECIAL_BIZ.indexOf(biz) >= 0), {
      findPoint: api.findPoint, lastInfo: api.lastInfo, isOverdue: api.isOverdue
    }),
    B04: () => ({
      scan: (data, code) => api.scan(data, code, true), reportHazard: api.reportHazard, reportGuest: api.reportGuest,
      findHazard: api.findHazard, verifyPass: api.verifyPass,
      verifyBack: api.verifyBack, reReport: api.reReport
    })
  };
  return function createModules(ids = Object.keys(catalog)) {
    if (!Array.isArray(ids)) throw new TypeError('需要模块编号数组');
    const modules = {};
    ids.forEach(id => {
      if (typeof id !== 'string' || !Object.prototype.hasOwnProperty.call(catalog, id)) {
        throw new RangeError('未知模块编号');
      }
      modules[id] = Object.freeze(catalog[id]());
    });
    return Object.freeze(modules);
  };
};