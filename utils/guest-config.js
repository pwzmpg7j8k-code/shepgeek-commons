'use strict';

/* guest-config.js —— 访客增强能力开关（2026-12-16，积木式）
 *
 * 两个能力各自独立开关，默认 false = 维持现状（手填手机号、不显示最近点检）。
 * 开通步骤：① 小程序完成微信认证并开通「获取手机号」能力；② 单独部署 guest 云函数；
 *           ③ 把对应开关改为 true。三步都做完后能力才生效，缺任一步页面自动回落原流程。
 *
 * 本文件是积木的「接线板」，改动不触及模块三件套（module-config / module-registry /
 * module-policy），也不触及权限内核（ROLE / isXxxRole / PEOPLE / scan）。
 */
module.exports = Object.freeze({
  /* 微信一键授权手机号：需认证能力 + 部署 guest 云函数 */
  PHONE_AUTH: false,
  /* 访客扫码看最近一次点检（时间/人/照片）：需部署 guest 云函数 */
  LAST_CHECK: false,
  /* 云函数名集中配置，便于改名；只读、独立于 sync/register/whoami */
  CLOUD_FN: 'guest',
});
