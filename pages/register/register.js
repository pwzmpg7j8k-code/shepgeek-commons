// 身份登记页（方案 B 自动登记，2026-12-03 用户裁定）
// 字段：姓名＋联系方式（均必填，用户裁定"省得以后改"；所属单位项已裁定不加）
// 流程：确认 → 调 register 云函数（名单校验＋openid 自动入库）→ 本机存 myProfile
// 登记一次永久生效；重新登记以最后一次为准（覆盖写）
const app = getApp();
const store = require('../../utils/store.js');

function maskOid(s) {
  if (!s) return '';
  if (s.length <= 10) return s.slice(0, 4) + '****';
  return s.slice(0, 6) + '-****-****-****-' + s.slice(-4);
}

Page({
  data: {
    mod: store.policy.flags,
    name: '', phone: '',
    busy: false, done: false,
    info: null, maskedOid: '',
    /* 0.4.3：扫码进来时带上点位，页面顶部说明「你扫的是哪一处」，
       并给一条不登记的岔路——只上报隐患，不做点检。 */
    code: '', pointName: '', areaName: '',
  },
  onLoad: function (q) {
    const code = q && q.code ? String(q.code).trim() : '';
    if (code) {
      const r = store.findPoint(store.load(), code);
      if (r) {
        this.setData({ code: code, pointName: r.point.n, areaName: r.area.key });
      }
    }
    /* 已登记用户进入直接展示成功态（一次登记永久生效） */
    const p = wx.getStorageSync('myProfile');
    if (p && p.openid) {
      this.setData({ done: true, info: p, maskedOid: maskOid(p.openid) });
    }
  },
  /* 不登记直接上报：把点位码带给上报页，登记与否都不影响这条单子 */
  goReport: function () {
    const code = this.data.code;
    if (!code) { wx.showToast({ title: '请先扫码识别点位', icon: 'none' }); return; }
    wx.navigateTo({ url: '/pages/report/report?code=' + code });
  },
  onName: function (e) { this.setData({ name: e.detail.value }); },
  onPhone: function (e) { this.setData({ phone: e.detail.value }); },
  submit: function () {
    const that = this;
    const name = (this.data.name || '').trim();
    const phone = (this.data.phone || '').trim();
    if (!name) { wx.showToast({ title: '请填写姓名', icon: 'none' }); return; }
    if (!/^1\d{10}$/.test(phone)) { wx.showToast({ title: '请填写 11 位手机号', icon: 'none' }); return; }
    if (this.data.busy) return;
    if (!wx.cloud || !wx.cloud.callFunction) {
      wx.showToast({ title: '云能力不可用，请更新微信后重试', icon: 'none' });
      return;
    }
    this.setData({ busy: true });
    wx.cloud.callFunction({
      name: 'register',
      data: { name: name, phone: phone },
      success: function (r) {
        const d = (r && r.result) || {};
        if (!d.ok) {
          that.setData({ busy: false });
          wx.showModal({ title: '登记未成功', content: d.error || '请稍后再试', showCancel: false });
          return;
        }
        const profile = {
          name: name, phone: phone, openid: d.openid,
          role: store.roleOf(name),
          at: new Date().toISOString(),
          atText: that.fmtNow(),
        };
        try { wx.setStorageSync('myProfile', profile); } catch (e) { /* 存储异常不阻断成功态 */ }
        /* 0.4.2：登记成功立即落地身份，不必等下次启动才认人。
           角色先按本机名册给一个，随即由 whoami 以服务端矩阵复核覆盖。 */
        store.applyIdentity(store.load(), {
          name: name,
          role: profile.role,
          verified: true,
          source: 'cloud',
          at: profile.atText,
        });
        that.setData({ busy: false, done: true, info: profile, maskedOid: maskOid(d.openid) });
        wx.showToast({ title: '登记成功', icon: 'success' });
        if (app && app.syncIdentity) setTimeout(function () { app.syncIdentity(); }, 300);
      },
      fail: function () {
        that.setData({ busy: false });
        wx.showToast({ title: '网络异常，请稍后再试', icon: 'none' });
      },
    });
  },
  redo: function () { this.setData({ done: false }); }, // 保留已填值便于改错
  fmtNow: function () {
    const d = new Date();
    const p2 = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
  },
});
