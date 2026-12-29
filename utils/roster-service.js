'use strict';

/* roster-service.js —— 人员名单模块服务层（2026-12-16，积木 B05）
 *
 * 负责人自助增减人员的调用封装，三个能力：
 *   list()              读云端权威名册（RoleMatrix）
 *   add({name,role,title})     新增一人
 *   update({name,...})  改职务名 / 能力角色 / 停用
 *
 * 设计约束（与 guest-service 同构）：
 *   - SELF_MANAGE 关闭 → 一律返回 skipped，页面回落只读名册（store.ACCOUNTS）；
 *   - 只负责调用与入参校验，不写本地业务数据、不改角色、不碰权限内核；
 *   - 真正的授权（操作者必须是负责人/域管理员）在云函数侧再校验一遍，
 *     前端判断只用于展示，不能替代服务端授权；
 *   - 云函数未部署 / 网络失败 → 安全失败，不阻塞页面。
 * 与 module 三件套、store 规则层零耦合，属可插拔积木。
 */
const CONFIG = require('./roster-config.js');

function on() { return !!(CONFIG && CONFIG.SELF_MANAGE); }

/* 调云函数的统一封装 */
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

/* 合法角色白名单：只接受能力角色字典里的档位 */
function legalRole(role) {
  return CONFIG.CAPABILITY.some(function (c) { return c.role === role; });
}

/* 手机号只校验格式（不验真、不参与匹配，与登记链路口径一致） */
function legalPhone(phone) {
  if (!phone) return true; // 选填
  return /^1\d{10}$/.test(String(phone).trim());
}

/* 读名册：开关关 → skipped（页面用本地 ACCOUNTS） */
function list() {
  if (!on()) return Promise.resolve({ skipped: true, ok: false, people: null });
  return call('list').then(function (r) {
    if (r && r.ok) return { ok: true, people: r.people || [] };
    return { ok: false, people: null, error: (r && r.error) || '名册读取失败' };
  });
}

function self() {
  if (!on()) return Promise.resolve({ skipped: true, ok: false });
  return call('self').then(function (r) {
    return r && r.ok ? { ok: true, person: r.person || null } : { ok: false, error: (r && r.error) || '无法读取本人授权' };
  });
}

function moduleConfig() {
  if (!on()) return Promise.resolve({ skipped: true, ok: false });
  return call('moduleConfig');
}

function setModule(moduleId, enabled, configVersion) {
  if (!on()) return Promise.resolve({ skipped: true, ok: false });
  return call('setModule', { moduleId: String(moduleId || ''), enabled: !!enabled, configVersion: Number(configVersion || 0) });
}

function setBusinessItem(moduleId, itemId, enabled, configVersion) {
  if (!on()) return Promise.resolve({ skipped: true, ok: false });
  return call('setBusinessItem', { moduleId: String(moduleId || ''), itemId: String(itemId || ''), enabled: !!enabled, configVersion: Number(configVersion || 0) });
}

/* 新增一人：校验姓名 + 角色 + 职务名；手机号与可见模块为选填 */
function add(p) {
  if (!on()) return Promise.resolve({ skipped: true, ok: false });
  const name = String((p && p.name) || '').trim();
  const role = String((p && p.role) || '');
  const title = String((p && p.title) || '').trim();
  const phone = String((p && p.phone) || '').trim();
  if (!name) return Promise.resolve({ ok: false, error: '姓名不能为空' });
  if (!legalRole(role)) return Promise.resolve({ ok: false, error: '角色不在可选范围' });
  if (!title) return Promise.resolve({ ok: false, error: '职务名称不能为空' });
  if (!legalPhone(phone)) return Promise.resolve({ ok: false, error: '手机号格式不正确' });
  const visibleModules = CONFIG.normalizeModules ? CONFIG.normalizeModules(p && p.visibleModules) : [];
  return call('add', { name: name, role: role, title: title, phone: phone, visibleModules: visibleModules });
}

/* 改职务名 / 角色 / 停用。active:false 表示停用（不删除、保留历史） */
function update(p) {
  if (!on()) return Promise.resolve({ skipped: true, ok: false });
  const name = String((p && p.name) || '').trim();
  if (!name) return Promise.resolve({ ok: false, error: '缺少姓名' });
  const data = { name: name };
  if (p.role !== undefined) {
    const role = String(p.role);
    if (!legalRole(role)) return Promise.resolve({ ok: false, error: '角色不在可选范围' });
    data.role = role;
  }
  if (p.title !== undefined) data.title = String(p.title).trim();
  if (p.phone !== undefined) {
    const phone = String(p.phone || '').trim();
    if (!legalPhone(phone)) return Promise.resolve({ ok: false, error: '手机号格式不正确' });
    data.phone = phone;
  }
  if (p.visibleModules !== undefined) {
    data.visibleModules = CONFIG.normalizeModules ? CONFIG.normalizeModules(p.visibleModules) : [];
  }
  if (p.active !== undefined) data.active = !!p.active;
  return call('update', data);
}

/* 导出可见模块字典供页面渲染勾选
   2026-12-17：可见模块字典已从 roster-config 抽离（B01–B04 自拟清单退场）。
   目标态由 utils/module-elements.js 的 GB/T 33000 十大要素（M01–M10）提供，
   一期地基落地前此处返回空数组 —— 负责人页人员表单入口当前不可达
   （rosterManageOn = SELF_MANAGE = false），运行时无任何行为变化。 */
function modules() {
  var list = null;
  try {
    list = require('./module-elements.js');
  } catch (e) {
    list = null;
  }
  if (!list || !Array.isArray(list.ELEMENTS)) return [];
  return list.ELEMENTS.map(function (m) {
    return { id: m.id, label: m.name };
  });
}

module.exports = { on: on, list: list, self: self, moduleConfig: moduleConfig, setModule: setModule,
  setBusinessItem: setBusinessItem, add: add, update: update, legalRole: legalRole, legalPhone: legalPhone, modules: modules };
