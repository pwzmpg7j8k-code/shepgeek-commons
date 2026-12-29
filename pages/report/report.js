// 隐患上报（访客通道，0.4.3 新增）
// 用户 2026-12-04 裁定：未登记的人扫点位码进来，不可以点检，但可以上报隐患。
// 这里的字段刻意比网格员的单子少：不选原因标签、不判断 A/B，只让选「紧急／一般」，
// 最终等级由域管理员核实后定（落库标 levelPending）。
const store = require('../../utils/store.js');
const ui = require('../../utils/ui.js');
const camera = require('../../utils/camera.js');
const cloudsync = require('../../utils/cloud-sync.js');
/* 访客增强能力（积木，默认关闭）：getPhoneNumber 一键授权手机号 + 最近一次点检只读展示 */
const guest = require('../../utils/guest-service.js');
const guestConfig = require('../../utils/guest-config.js');

Page({
  data: {
    code: '', pointName: '', areaName: '', place: '', lastText: '',
    desc: '', lvl: '', photoPath: '', phone: '',
    err: '', busy: false, done: false, ticket: '', level: '',
    /* 积木开关位：关着时两个增强块都不渲染，页面与改造前完全一致 */
    phoneAuthOn: false, lastCheckOn: false, lastCheck: null,
  },
  onLoad: function (q) {
    if (!ui.enter('report')) return;
    const code = q && q.code ? String(q.code).trim() : '';
    const d = store.load();
    const r = code ? store.findPoint(d, code) : null;
    if (!r) {
      this.setData({ err: '点位未识别，请回到点位前重新扫二维码' });
      return;
    }
    let phone = '';
    try {
      const p = wx.getStorageSync('myProfile');
      if (p && p.phone) phone = p.phone;
    } catch (e) { phone = ''; }
    const li = store.lastInfo(r.point);
    const phoneAuthOn = guestConfig.PHONE_AUTH; // 手机号授权块独立受自己的开关控制
    const lastCheckOn = guestConfig.LAST_CHECK && store.policy.flags.inspect; // 跨模块：消防/安全开着才显示
    this.setData({
      code: code,
      pointName: r.point.n,
      areaName: r.area.key,
      place: r.point.place || '',
      lastText: li.text,
      phone: phone,
      phoneAuthOn: phoneAuthOn, lastCheckOn: lastCheckOn,
    });
    /* 积木：只读查最近一次点检。开关关或云函数未部署时安全返回，不影响本页其余流程。 */
    if (lastCheckOn) {
      guest.lastCheck(code).then((res) => {
        if (res && res.info) this.setData({ lastCheck: res.info });
      });
    }
  },
  /* 积木：微信一键授权手机号，成功后自动带入联系方式输入框；授权失败维持手填。 */
  onGetPhone: function (e) {
    const that = this;
    guest.resolvePhone(e && e.detail).then(function (r) {
      if (r.ok && r.phone) { that.setData({ phone: r.phone }); ui.toast(that, '手机号已自动填入'); }
      else if (!r.skipped) { ui.toast(that, r.error || '授权未完成，请手动填写'); }
    });
  },
  onDesc: function (e) { this.setData({ desc: e.detail.value }); },
  onPhone: function (e) { this.setData({ phone: e.detail.value }); },
  pickLevel: function (e) {
    this.setData({ lvl: String(e.currentTarget.dataset.k) });
  },
  takePhoto: function () {
    const that = this;
    camera.takePhoto({
      onOk: function (p) { that.setData({ photoPath: p }); },
      onFail: function (kind, raw, tip) {
        if (kind === 'other' && raw) { ui.toast(that, tip + '：' + camera.shortMsg(raw)); return; }
        ui.toast(that, tip);
      },
    });
  },
  submit: function () {
    if (this.data.busy) return;
    const that = this;

    /* 0.4.7.4 P0 修复：提交前先照片上云存 fileID（与点检页同一降级策略：失败不阻塞） */
    const doSubmit = function (pic) {
      const d = store.load();
      const r = store.reportGuest(d, that.data.code, {
        desc: that.data.desc,
        urgent: that.data.lvl === 'A',
        photoPath: pic,
        phone: that.data.phone,
      });
      if (r.error) { ui.toast(that, r.error); return; }
      that.setData({ busy: false, done: true, ticket: r.id, level: r.level });
    };
    this.setData({ busy: true });
    if (this.data.photoPath) {
      cloudsync.uploadPhoto(this.data.photoPath, this.data.code).then(function (up) {
        if (up.ok) doSubmit(up.fileID);
        else {
          /* 0.4.7.7 修复：上传失败降级为临时路径时页面提醒（原仅 console.warn） */
          console.warn('照片上传失败，降级存临时路径：', up.error);
          wx.showModal({
            title: '照片上传失败',
            content: '现场照片暂未能上传云端，记录将暂时保存本机临时照片。请尽快在网络恢复后重新上报补传，否则照片可能失效影响取证。',
            showCancel: false,
          });
          doSubmit(that.data.photoPath);
        }
      });
    } else {
      doSubmit('');
    }
  },
  noop: function () {},
  again: function () {
    this.setData({ desc: '', lvl: '', photoPath: '', done: false, ticket: '', level: '' });
  },
  back: function () {
    wx.navigateBack({ delta: 1, fail: function () { wx.reLaunch({ url: '/pages/index/index' }); } });
  },
});
