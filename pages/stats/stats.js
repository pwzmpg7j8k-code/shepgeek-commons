const store = require('../../utils/store.js');
const stats = require('../../utils/stats.js');
const ui = require('../../utils/ui.js');
const cloudsync = require('../../utils/cloud-sync.js');

Page({
  data: {
    mod: store.policy.flags,
    navItems: [], statusH: 20,
    rate: 0, close: 0, overdue: 0, wait: 0,
    areas: [], lv: {}, st: {}, aOpen: [], trend: [], max: 0,
    deadline: '', toastText: '',
  },
  onShow: function () {
    ui.setPage(this);
    const d = store.load();
    if (!store.isAdminRole(d.role)) {
      wx.reLaunch({ url: '/pages/message/message' });
      return;
    }
    this.setData({ statusH: 20, navItems: ui.nav('stats'), deadline: store.monthEnd() });
    this.render();
    /* 0.4.7.11：看板与指派栏必须同口径——切回时拉一轮云端增量再渲染，
       否则网格员刚点检完，指派栏减了漏检、看板还停在旧数 */
    const that = this;
    cloudsync.pullAll().then(function (r) {
      if (!r || r.skipped || r.net) return;
      that.render();
    }).catch(function () { /* 拉取失败保留本机快照 */ });
  },
  render: function () {
    const d = ui.moduleView();
    const o = stats.overview(d);
    this.setData({
      rate: o.rate, close: o.close, overdue: o.overdue, wait: o.wait,
      areas: o.areas, lv: o.lv, st: o.st, aOpen: o.aOpen,
      trend: o.trend, max: o.max,
    });
  },
  back: function () {
    wx.navigateBack({
      fail: function () { wx.reLaunch({ url: '/pages/index/index' }); },
    });
  },
  /* 点检台账（0.4.7.9）：统计看比率，台账看每一笔；入口由用户 2026-12-08 裁定「统计卡点进」 */
  goLedger: function () {
    wx.navigateTo({ url: '/pages/ledger/ledger' });
  },
  goNav: ui.goNav,
});
