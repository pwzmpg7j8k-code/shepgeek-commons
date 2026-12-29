const store = require('../../utils/store.js');
const stats = require('../../utils/stats.js');
const ui = require('../../utils/ui.js');

Page({
  data: {
    mod: store.policy.flags,
    navItems: [], statusH: 20, user: '', roleText: '',
    version: '', baseVersion: '',
    sum: {}, feed: [], docs: [], empty: false, toastText: '',
  },
  onShow: function () {
    ui.setPage(this);
    const d = store.load();
    if (!store.isAdminRole(d.role)) {
      wx.reLaunch({ url: '/pages/message/message' });
      return;
    }
    this.setData({
      statusH: 20, user: d.currentUser, roleText: store.displayTitle(d, d.role, d.currentUser),
      version: store.VERSION, baseVersion: store.BASE_VERSION,
      navItems: ui.nav('mine'),
    });
    this.render();
  },
  render: function () {
    const d = store.load();
    const r = stats.myRecords(ui.moduleView(d));
    this.setData({
      sum: r.sum, feed: r.feed, docs: r.docs, empty: r.empty,
    });
  },
  back: function () {
    wx.navigateBack({
      fail: function () { wx.reLaunch({ url: '/pages/index/index' }); },
    });
  },
  goNav: ui.goNav,
});
