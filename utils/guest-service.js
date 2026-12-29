'use strict';

/* guest-service.js —— 访客增强能力服务（2026-12-16，积木式）
 *
 * 两个互相独立的能力，均受 guest-config 对应开关控制：
 *   ① resolvePhone(detail) —— 微信「获取手机号」授权回调 → 解密真实手机号。
 *   ② lastCheck(code)      —— 只读查该点位最近一次点检的时间/检查人/照片。
 *
 * 设计约束：
 *   - 开关关闭 → 立即返回 skipped，页面回落原流程（手填手机号 / 不显示该块）；
 *   - 只负责调用与解码，不写任何本地业务数据、不改角色、不碰权限内核；
 *   - 云函数未部署 / 网络失败 → 一律安全失败，不阻塞页面。
 * 与 module 三件套、store 规则层零耦合，属可插拔积木。
 */
const CONFIG = require('./guest-config.js');

function on(key) { return !!(CONFIG && CONFIG[key]); }

/* 调云函数的统一封装：无云能力/异常一律安全返回，不抛错到页面 */
function call(action, extra) {
  return new Promise(function (resolve) {
    if (typeof wx === 'undefined' || !wx.cloud || !wx.cloud.callFunction) {
      return resolve({ ok: false, error: 'NO_CLOUD' });
    }
    const data = Object.assign({ action: action }, extra || {});
    wx.cloud.callFunction({ name: CONFIG.CLOUD_FN, data: data })
      .then(function (r) { resolve((r && r.result) || { ok: false, error: 'BAD_RESULT' }); })
      .catch(function (e) {
        resolve({ ok: false, error: 'NET', msg: (e && e.errMsg) || String(e) });
      });
  });
}

/* ① 微信一键授权手机号：入参是 getPhoneNumber 按钮回调的 e.detail
   新版微信返回 code，云函数用 code 换取真实手机号（不再用加密数据本地解密）。 */
function resolvePhone(detail) {
  if (!on('PHONE_AUTH')) return Promise.resolve({ skipped: true, ok: false });
  const d = detail || {};
  if (d.errno && d.errno !== 0) return Promise.resolve({ ok: false, error: '用户未授权手机号' });
  const code = d.code ? String(d.code) : '';
  if (!code) return Promise.resolve({ ok: false, error: '未获取到手机号授权码，请手动填写' });
  return call('getPhone', { code: code }).then(function (r) {
    if (r && r.ok && r.phone) return { ok: true, phone: String(r.phone) };
    return { ok: false, error: (r && r.error) || '手机号解析失败，请手动填写' };
  });
}

/* ② 最近一次点检只读查询：返回 { time, user, pic } 或 null。
   开关关闭 / 无点位码 → skipped，页面据此隐藏该展示块。 */
function lastCheck(code) {
  if (!on('LAST_CHECK')) return Promise.resolve({ skipped: true, ok: false, info: null });
  if (!code) return Promise.resolve({ skipped: true, ok: false, info: null });
  return call('lastCheck', { code: String(code) }).then(function (r) {
    if (r && r.ok) return { ok: true, info: r.info || null };
    return { ok: false, info: null };
  });
}

module.exports = { on: on, resolvePhone: resolvePhone, lastCheck: lastCheck };
