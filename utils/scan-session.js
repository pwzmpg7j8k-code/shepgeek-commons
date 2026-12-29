'use strict';

module.exports = function create(services) {
  const { ROLE, SCAN_TTL, deny, now, isObj, save, log, findPoint } = services;

  function scan(d, code, hazardOnly = false) {
    if (d.role === ROLE.GUEST) {
      return deny('NOT_REGISTERED', '身份未登记，不能扫码点检。请先在「我的 → 身份登记」完成登记');
    }
    if (d.role !== ROLE.WORKER) {
      return deny('ROLE_NOT_ALLOWED', '域管理员不执行扫码巡检，请使用网格员账号');
    }
    const r = findPoint(d, code);
    if (!r) return deny('POINT_NOT_FOUND', '二维码未登记：' + code);
    if (r.area.disabled) return deny('AREA_DISABLED', '该点位所属区域已停用，禁止点检');
    if (r.point.disabled) return deny('POINT_DISABLED', '该点位已停用，禁止点检');
    if (!r.point.owner) return deny('NOT_ASSIGNED', '责任人校验失败：该点位尚未指派');
    if (r.point.owner !== d.currentUser) {
      return deny('OWNER_MISMATCH', '责任人校验失败，该点位指派给 ' + r.point.owner);
    }
    if (d.flowStep < 3) d.flowStep = 3;
    // 扫码会话：只有扫码通过才建立。提交与上报都要回到这里取证，
    // 光有编码字符串不算「到过现场」。
    if (!isObj(d.scans)) d.scans = {};
    d.scans[code] = { at: now(), by: d.currentUser, role: d.role, biz: r.point.biz || 'fire', hazardOnly };
    log(d, '扫码识别 ' + code + '，责任人与角色校验通过（会话 30 分钟内有效）');
    save(d);
    return { point: r.point, area: r.area.key };
  }

  // 扫码会话是否有效：同一点位、同一操作人、30 分钟内
  function scanValid(d, code, forHazard = false) {
    const s = isObj(d.scans) ? d.scans[code] : null;
    if (!s) return false;
    if (s.by !== d.currentUser || s.role !== d.role) return false;
    const entry = findPoint(d, code);
    if (!entry || s.biz !== (entry.point.biz || 'fire')) return false;
    if (s.hazardOnly && !forHazard) return false;
    const age = now() - s.at;
    return age >= 0 && age <= SCAN_TTL;
  }
  return { scan, scanValid };
};
