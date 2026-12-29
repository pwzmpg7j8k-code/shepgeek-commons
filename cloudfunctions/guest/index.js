// guest —— 访客增强能力云函数（2026-12-16，积木式独立云函数）
// 职责（两个互相独立的 action，均不在客户端判定权限）：
//   getPhone   —— 用微信 getPhoneNumber 回调的 code 换取真实手机号（官方 code 换号，服务端完成）。
//   lastCheck  —— 只读查点位最近一次点检的时间/检查人/照片，供访客扫码查看。
//
// 边界：本函数只被 guest-config 的两个开关启用；开关默认关闭时前端不调用。
//       不写任何业务数据、不改角色名册、不碰 sync/register/whoami/template/dbinit。
//       部署时机由用户决定（当前先写好代码、不部署）。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

const COLL_CHECKS = 'pp_checks';

/* ① 手机号：code 换真实手机号。
   返回 { ok:true, phone } 或 { ok:false, error }。
   微信侧要求小程序已认证并开通「获取手机号」能力，否则 openapi 调用会报错——此处安全返回。 */
async function getPhone(event) {
  const code = String((event && event.code) || '').trim();
  if (!code) return { ok: false, error: '缺少手机号授权码' };
  try {
    const res = await cloud.openapi.phonenumber.getPhoneNumber({ code: code });
    const info = (res && res.phoneInfo) || {};
    const phone = String(info.purePhoneNumber || info.phoneNumber || '').trim();
    if (!phone) return { ok: false, error: '未取到手机号' };
    return { ok: true, phone: phone };
  } catch (e) {
    return { ok: false, error: '手机号解析失败：' + ((e && e.errMsg) || e.message || '未知错误') };
  }
}

/* ② 最近一次点检：只读。按点位 code 取时间/检查人/照片，字段白名单输出，不暴露其他数据。
   pp_checks 是 A 类只增实体；按 time 倒序取第一条。无记录返回 info:null（非错误）。 */
async function lastCheck(event) {
  const code = String((event && event.code) || '').trim();
  if (!code) return { ok: false, error: '缺少点位编码' };
  try {
    const r = await db.collection(COLL_CHECKS)
      .where({ code: code })
      .orderBy('time', 'desc')
      .limit(1)
      .get();
    const row = r && r.data && r.data[0];
    if (!row) return { ok: true, info: null };
    return {
      ok: true,
      info: {
        time: String(row.time || ''),
        user: String(row.user || ''),
        pic: String(row.pic || ''),
      },
    };
  } catch (e) {
    return { ok: false, error: '查询失败：' + ((e && e.errMsg) || e.message || '未知错误') };
  }
}

exports.main = async (event) => {
  const action = String((event && event.action) || '');
  if (action === 'getPhone') return getPhone(event);
  if (action === 'lastCheck') return lastCheck(event);
  return { ok: false, error: '未知操作：' + action };
};
