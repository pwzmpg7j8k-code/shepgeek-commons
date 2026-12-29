/* ================================================================
   衡智安 · 云端点位查询（任务2：扫码接云端查询）
   ---------------------------------------------------------------
   作用：小程序扫码时，本地点位台账(d.areas)查不到，向云端
        datahub.queryPointByCode 查一次（云端按身份 parkIds 限域），
        供点检页/任务页判断该码是否有效、是否可点检。

   边界（2026-12-17 定稿）：
     ① 云端点位只做「校验 + 信息补全」，不写回本地台账；
     ② 运行时挂在 store 的 RUNTIME_EXT（纯内存），刷新/冷启动即失效；
     ③ 云端返回停用 / 无园区绑定 / 异常，一律拒绝，
        不手工补录、不静默放行；
     ④ 身份与园区由云端判定，不接受客户端传 parkId。

   本模块不依赖 store，可单独在 node 下自检。
   ================================================================ */
'use strict';

const cfg = require('./cloud-point-config.js');

const CLOUD_FN = cfg.CLOUD_FN;

/* 云端错误码 → 面向用户的中文提示（口径与 scan-session 的 deny 文案一致） */
const MESSAGES = {
  NO_CODE: '二维码内容为空，请对准码后重试',
  NO_PARK_BINDING: '身份未绑定园区，无法查询云端点位。请联系平台统筹人绑定园区。',
  NOT_REGISTERED: '身份未登记，不能查询云端点位。请先在「我的 → 身份登记」完成登记',
  NO_ROLE: '未查到你的权限信息，无法查询云端点位',
  ROLE_DENIED: '当前身份无权限查询云端点位',
  PARK_DENIED: '该点位不属于你有权限的园区',
  POINT_NOT_FOUND: '二维码未登记',
  POINT_DISABLED: '该点位已停用，禁止点检',
  QUERY_FAIL: '云端查询失败，请到点位前重新扫码',
  NET_FAIL: '网络异常，云端查询失败，请到点位前重新扫码',
  NO_CLOUD: '云端不可用，请到点位前重新扫码',
  TIMEOUT: '云端响应超时，请到点位前重新扫码',
  /* 开关关闭：页面按改动前行为回落为「二维码未登记」，不对现场暴露技术原因 */
  DISABLED: '云端点位查询已关闭',
};

function messageOf(code, fallback) {
  return MESSAGES[code] || fallback || MESSAGES.QUERY_FAIL;
}

/* 云端点位 → 本地点位结构（仅内存使用，不落盘）
   云端：pointCode / deviceName / category / categoryCode / biz / zone / place / owner / cycle / areaKey / productionDate / enabled
   本地：c / n / cat / std / biz / zone / place / owner / cycle / prod / disabled / done / last */
function toLocalPoint(p) {
  if (!p || !p.pointCode) return null;
  const code = String(p.pointCode || '').trim().toUpperCase();
  if (!code) return null;
  return {
    c: code,
    n: p.deviceName || code,
    cat: p.category || p.categoryCode || '',
    std: p.categoryCode || '',
    biz: p.biz || 'fire',
    zone: p.zone || '',
    place: p.place || '',
    owner: p.owner || '',
    cycle: p.cycle || '',
    prod: p.productionDate || '',
    remark: p.remark || '',
    disabled: p.enabled === false,
    done: false,
    last: '',
    fromCloud: true,
    parkId: p.parkId || '',
  };
}

/* 调云端按编号查点位。返回 { ok, point, enabled, canCheck, error, message }。
   任何异常都收敛成 ok:false，绝不抛出、绝不静默放行。 */
function queryPointByCode(code, timeoutMs) {
  const c = String(code || '').trim().toUpperCase();
  return new Promise(function (resolve) {
    if (!c) return resolve({ ok: false, error: 'NO_CODE', message: messageOf('NO_CODE') });
    /* 接线板开关关闭：完全退回本能力上线前行为，不发起任何云调用 */
    if (!cfg.CLOUD_QUERY) return resolve({ ok: false, error: 'DISABLED', message: messageOf('DISABLED') });
    if (typeof wx === 'undefined' || !wx.cloud || !wx.cloud.callFunction) {
      return resolve({ ok: false, error: 'NO_CLOUD', message: messageOf('NO_CLOUD') });
    }
    let done = false;
    const timer = setTimeout(function () {
      if (done) return;
      done = true;
      resolve({ ok: false, error: 'TIMEOUT', message: messageOf('TIMEOUT') });
    }, timeoutMs || cfg.TIMEOUT_MS);
    wx.cloud.callFunction({
      name: CLOUD_FN,
      data: { action: 'queryPointByCode', pointCode: c },
    }).then(function (res) {
      if (done) return;
      done = true; clearTimeout(timer);
      const r = (res && res.result) || {};
      if (!r.ok) return resolve({ ok: false, error: r.error || 'QUERY_FAIL', message: messageOf(r.error) });
      resolve({
        ok: true,
        point: r.point || null,
        enabled: r.enabled !== false,
        canCheck: r.canCheck !== false,
        reason: r.reason || '',
      });
    }).catch(function () {
      if (done) return;
      done = true; clearTimeout(timer);
      resolve({ ok: false, error: 'NET_FAIL', message: messageOf('NET_FAIL') });
    });
  });
}

module.exports = {
  CLOUD_FN: CLOUD_FN,
  MESSAGES: MESSAGES,
  messageOf: messageOf,
  toLocalPoint: toLocalPoint,
  queryPointByCode: queryPointByCode,
  /* 接线板开关当前是否开启（页面与自检据此判断，可同步读取） */
  isEnabled: function () { return !!cfg.CLOUD_QUERY; },
};
