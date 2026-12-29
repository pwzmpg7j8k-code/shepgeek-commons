'use strict';

// 旧页面共用扫码入口。隐患单独启用时仍允许扫码留证。
module.exports = function actions(modules, findPoint, deny) {
  function disabled() { return deny('MODULE_DISABLED', '该点位暂无可用业务'); }
  /* 2026-12-28：特种设备类点位（叉车/电梯/压力容器）分派到 B03 */
  const SPECIAL_BIZ = ['forklift', 'lift', 'vessel'];
  function inspection(data, code) {
    const entry = findPoint(data, code);
    if (!entry) return modules.B01 || modules.B02 || modules.B03;
    const biz = entry.point.biz;
    if (!biz || biz === 'fire') return modules.B01;
    if (SPECIAL_BIZ.indexOf(biz) >= 0) return modules.B03;
    return modules.B02;
  }
  // 共享点位归属查询不依赖 B03。业务操作只从已启用模块取得。
  const hazard = modules.B04 || {};
  return {
    scan(data, code) {
      const service = inspection(data, code) || modules.B04;
      return service ? service.scan(data, code) : disabled();
    },
    submitCheck(data, code, ...args) {
      const service = inspection(data, code);
      return service ? service.submitCheck(data, code, ...args) : disabled();
    },
    reportHazard: hazard.reportHazard || disabled,
    reportGuest: hazard.reportGuest || disabled,
    verifyPass: hazard.verifyPass || disabled,
    verifyBack: hazard.verifyBack || disabled,
    reReport: hazard.reReport || disabled
  };
};
