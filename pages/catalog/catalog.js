const store = require('../../utils/store.js');
const ui = require('../../utils/ui.js');
const parkModuleConfig = require('../../utils/park-module-config.js');

/* 检查项目目录页（0.4.7.39，2026-12-21 用户「独立页列项目名 + 点进指派页」）
   背景：域管理员首页点 B01/B02 原为展开面板拨业务项列表；按用户要求改为独立页。
   归属：消防器材点检归 B01，仓储/相关方/配电/宿舍餐饮归 B02；
   2026-12-28 用户裁定「启动 B03」：特种设备检查及其检查内容整体转入 B03 设备管理，B03 页只列特种设备检查。
   本页只列业务项名称，不展示检查明细；点名称进对应指派页（cat=entryKey）。
   说明：B02 四类与 B03 特种设备云端点位尚未导入，进取派页会显示「该类别点位台账尚未导入」，属数据前置，与本页展示无关。
   2026-12-21 更正：按用户要求去掉 B01/B02 tab 切换，改为一页一模块——
   B01 页只显示消防器材点检，B02 页只显示四类安全检查，B03 页只显示特种设备检查；由首页入口参数 module 决定。 */
const MODULES = {
  B01: { id: 'B01', name: 'B01 消防点检', foot: '消防器材点检' },
  B02: { id: 'B02', name: 'B02 安全检查', foot: '仓储装卸 / 相关方 / 配电 / 宿舍餐饮' },
  B03: { id: 'B03', name: 'B03 设备管理', foot: '特种设备检查' }
};

Page({
  data: {
    items: [],
    catName: '',
    footText: '',
    toastText: ''
  },
  onLoad: function (q) {
    if (!ui.enter('catalog')) return;
    const manager = store.load().role === store.ROLE.ADMIN;
    if (!manager) return;
    const wanted = (q && q.module) ? String(q.module).toUpperCase() : 'B01';
    const moduleId = MODULES[wanted] ? wanted : 'B01';
    this.moduleId = moduleId;
    this.render();
  },
  onShow: function () { ui.setPage(this); },
  render: function () {
    const config = parkModuleConfig.getParkConfig(store.CURRENT_PARK_ID);
    const moduleId = this.moduleId || 'B01';
    const mod = MODULES[moduleId];
    const items = parkModuleConfig.moduleItems(config, moduleId)
      .filter(function (it) { return it.enabled !== false; })
      .map(function (it) {
        return { id: it.id, name: it.name, entryKey: it.entryKey || '', status: it.status || '' };
      });
    this.setData({ items: items, catName: mod.name, footText: mod.foot });
  },
  goItem: function (e) {
    const entryKey = String(e.currentTarget.dataset.entry || '');
    const name = String(e.currentTarget.dataset.name || '');
    if (!entryKey) {
      ui.toast(this, name + ' 暂未配置入口');
      return;
    }
    wx.navigateTo({ url: '/pages/assign/assign?cat=' + entryKey });
  }
});
