const store = require('../../utils/store.js');
const cloudPoint = require('../../utils/cloud-point.js');
const ui = require('../../utils/ui.js');

/* 网格员「我的」页：本人账号、今日与区域进度、本人点检记录与经手隐患单。
   域管理员没有本页入口（管理员用首页宫格的「我的记录」），误入则送回首页。 */
const HZ_TAG = {
  wait: { t: '待验收', cls: 'warn' },
  back: { t: '退回整改', cls: 'red' },
  closed: { t: '已闭环', cls: 'closed' },
};

function barCls(miss) {
  return miss >= 8 ? 'bad' : (miss > 0 ? 'warn' : '');
}

Page({
  data: {
    mod: store.policy.flags,
    navItems: [], user: '', roleText: '',
    todayDone: 0, shouldTotal: 0, doneTotal: 0,
    areas: [], myChecks: [], myHazards: [], toastText: '', scanHint: '',
  },
  onShow: function () {
    ui.setPage(this);
    const d = store.load();
    if (d.role !== store.ROLE.WORKER) {
      wx.reLaunch({ url: '/pages/index/index' });
      return;
    }
    this.render();
  },
  render: function () {
    const d = ui.moduleView();
    const mine = d.checks.filter(function (c) { return c.user === d.currentUser; });
    const today = store.ymdDash();
    const areas = store.myAreas(d, d.currentUser).map(function (a) {
      const miss = a.should - a.done;
      return {
        key: a.key,
        pct: a.should ? Math.round(a.done * 100 / a.should) : 100,
        barCls: barCls(miss),
        nums: '应检 ' + a.should + ' · 已检 ' + a.done + ' · 漏检 ' + miss,
      };
    });
    // 负责点位/累计已检按 myAreas 原始数值累计（areas 里已拼成文案）
    let st = 0, dn = 0;
    store.myAreas(d, d.currentUser).forEach(function (a) { st += a.should; dn += a.done; });
    const myHazards = d.hazards.filter(function (h) { return h.user === d.currentUser; }).map(function (h) {
      const tag = HZ_TAG[h.status] || { t: h.status, cls: 'closed' };
      return { id: h.id, point: h.point, level: h.level, desc: h.desc, status: tag.t, cls: tag.cls };
    });
    this.setData({
      navItems: ui.nav('profile'), user: d.currentUser, roleText: store.displayTitle(d, d.role, d.currentUser),
      todayDone: mine.filter(function (c) { return c.day === today; }).length,
      pendingCount: Math.max(0, st - dn),
      shouldTotal: st, doneTotal: dn,
      areas: areas,
      myChecks: mine.slice(0, 8).map(function (c) {
        return { n: c.point, c: c.code, t: c.day + ' ' + c.time };
      }),
      myHazards: myHazards,
    });
  },
  goScan: function () {
    if (!store.policy.flags.scan) return;
    const that = this;
    wx.scanCode({ onlyFromCamera: true, success: function (res) {
      const code = ((res && res.result) || '').trim();
      if (!code) { that.setData({ scanHint: '二维码内容为空，请扫描点位二维码' }); return; }
      const d = store.load();
      if (!store.findPoint(d, code)) {
        that.setData({ scanHint: '正在查询云端点位…' });
        cloudPoint.queryPointByCode(code).then(function (result) {
          if (!result || !result.ok) { that.setData({ scanHint: (result && result.message) || '未找到有效点位' }); return; }
          if (!result.enabled || !result.canCheck) { that.setData({ scanHint: '该点位已停用，暂不能检查' }); return; }
          const point = cloudPoint.toLocalPoint(result.point);
          if (!point) { that.setData({ scanHint: '点位信息不完整，请联系管理员核对' }); return; }
          store.setRuntimePoint(code, point, (result.point && result.point.areaKey) || '');
          that.setData({ scanHint: '' });
          wx.navigateTo({ url: '/pages/check/check?code=' + encodeURIComponent(code) });
        }).catch(function () { that.setData({ scanHint: '云端点位查询失败，请检查网络后重试' }); });
        return;
      }
      that.setData({ scanHint: '' });
      wx.navigateTo({ url: '/pages/check/check?code=' + encodeURIComponent(code) });
    }, fail: function (err) {
      const msg = (err && err.errMsg) || '';
      that.setData({ scanHint: msg.indexOf('cancel') >= 0 ? '已取消扫码' : '扫码未完成，请检查相机权限后重试' });
    } });
  },
  goNav: ui.goNav,
});
