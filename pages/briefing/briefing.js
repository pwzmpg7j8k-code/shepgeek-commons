/* 安全交底单签署页（2026-12-02 落地，方案 A 双入口之一）
   范围（用户 22:14–22:18 裁定）：六类交底（电工 DG／叉车 CC／临时施工 SG／承租户 CZ／宿舍 SS／装卸工 ZG），
   现场手机签订、多人同场依次手写签名、生成培训单号 PJ-类型码-日期-流水、云端存档、园区汇总下载。
   入口：九宫格「安全培训」格（不做底部导航新页）。签署机制复用 notice 页签名板模式；
   数据层 utils/store.js briefingStart/AddSigner/Sign/Submit/Void，签署明细证据类实存。 */
const store = require('../../utils/store.js');

/* 准入守卫（分叉 B，2026-12-19）：页内直接判角色，不注册 module-policy。
   在册四角色放行，未登记访客（guest / role 空）拦下并引导回登记。 */
function guardRole(d) {
  var role = (d && d.role) || store.ROLE.GUEST;
  if (role !== store.ROLE.GUEST) return true;
  wx.showToast({ title: '请先完成身份登记', icon: 'none' });
  setTimeout(function () {
    wx.navigateBack({
      fail: function () {
        wx.redirectTo({ url: '/pages/index/index' });
      }
    });
  }, 800);
  return false;
}

Page({
  data: {
    mod: store.policy.flags,
    state: 'pick',            // pick 选交底单 / doc 条款与签署 / done 结果
    role: '', user: '',
    briefs: [],
    rec: null, tpl: null,
    // 添加签订人表单
    nName: '', nPhone: '', nOrg: '',
    signedCount: 0,
    showPad: false, padWho: '', padRole: '', padReady: false,
    records: [],              // 管理员汇总（近 20 单）
  },

  onLoad: function () {
    const d = store.load();
    if (!guardRole(d)) return;
    this.setData({
      role: d.role, user: d.currentUser,
      briefs: store.briefingList(),
      records: this.adminRecords(d),
    });
  },
  onShow: function () {
    const d = store.load();
    if (!guardRole(d)) return;
    this.setData({ role: d.role, user: d.currentUser, records: this.adminRecords(d) });
  },

  /* 管理员汇总：只展示派生视图，签订率等统计查询时算，不落库 */
  adminRecords: function (d) {
    if (!store.isAdminRole(d.role)) return [];
    return (d.briefings || []).slice(0, 20).map(function (r) {
      return {
        id: r.id, no: r.no, name: r.briefName, status: r.status,
        n: (r.signers || []).filter(function (x) { return x.signed; }).length,
        day: (r.startedAt || '').slice(0, 10),
      };
    });
  },

  /* ---------- pick：选交底单 ---------- */
  pickCat: function (e) {
    const code = e.currentTarget.dataset.code;
    const r = store.briefingStart(code);
    if (r.error) { wx.showToast({ title: r.error, icon: 'none' }); return; }
    this.setData({
      state: 'doc', rec: r.rec, tpl: r.tpl,
      nName: '', nPhone: '', nOrg: '', signedCount: 0,
    });
  },

  /* ---------- 培训月检入口（方案 A 双入口之二）：免扫直达，与消防点检同路径 ---------- */
  goTrainingCheck: function () {
    if (this.data.role !== store.ROLE.WORKER) {
      wx.showToast({ title: '点检由网格员执行，请使用网格员账号', icon: 'none' });
      return;
    }
    wx.navigateTo({ url: '/pages/check/check?code=TR-M-001' });
  },

  /* ---------- doc：添加签订人 ---------- */
  nNameInput: function (e) { this.setData({ nName: e.detail.value }); },
  nPhoneInput: function (e) { this.setData({ nPhone: e.detail.value }); },
  nOrgInput: function (e) { this.setData({ nOrg: e.detail.value }); },
  addSigner: function () {
    const r = store.briefingAddSigner(this.data.rec.id, this.data.nName, this.data.nPhone, this.data.nOrg);
    if (r.error) { wx.showToast({ title: r.error, icon: 'none' }); return; }
    this.setData({ rec: r.rec, nName: '', nPhone: '', nOrg: '' });
  },

  /* ---------- 签名弹层（复用 notice 页 canvas 手写模式） ---------- */
  openPad: function (e) {
    this.setData({
      showPad: true,
      padWho: e.currentTarget.dataset.name || this.data.rec.informer.name,
      padRole: e.currentTarget.dataset.role || '',
      padReady: false,
    });
    this.initPad();
  },
  padCtx: null, padDrawn: false,
  initPad: function () {
    const self = this;
    this.padDrawn = false;
    this.setData({ padReady: false });
    setTimeout(function () {
      self.padCtx = wx.createCanvasContext('signpad', self);
      self.padCtx.setLineWidth(3);
      self.padCtx.setStrokeStyle('#111111');
      self.padCtx.setLineCap('round');
      self.padCtx.setLineJoin('round');
    }, 120);
  },
  padStart: function (e) {
    if (!this.padCtx) this.initPad();
    this.padDrawn = true;
    this.setData({ padReady: true });
    const t = e.touches[0];
    this.padCtx.beginPath();
    this.padCtx.moveTo(t.x, t.y);
  },
  padMove: function (e) {
    const t = e.touches[0];
    this.padCtx.lineTo(t.x, t.y);
    this.padCtx.stroke();
    this.padCtx.draw(true);
  },
  padClear: function () { this.initPad(); },
  padCancel: function () { this.setData({ showPad: false }); },  // 未确认不留痕
  padOk: function () {
    if (!this.padDrawn) { wx.showToast({ title: '请先在板上签名', icon: 'none' }); return; }
    const r = store.briefingSign(this.data.rec.id, this.data.padWho, this.data.padRole);
    if (r.error) {
      wx.showToast({ title: r.error, icon: 'none' });
      this.setData({ showPad: false });
      return;
    }
    const signedCount = (r.rec.signers || []).filter(function (x) { return x.signed; }).length;
    this.setData({ showPad: false, rec: r.rec, signedCount: signedCount });
  },

  /* ---------- 提交 ---------- */
  submit: function () {
    const r = store.briefingSubmit(this.data.rec.id);
    if (r.error) { wx.showToast({ title: r.error, icon: 'none' }); return; }
    this.setData({ state: 'done', rec: r.rec });
  },

  /* ---------- 作废重签 ---------- */
  voidRec: function () {
    const self = this;
    wx.showModal({
      title: '作废重签',
      editable: true,
      placeholderText: '请填写作废原因（必填）',
      success: function (res) {
        if (!res.confirm) return;
        const r = store.briefingVoid(self.data.rec.id, res.content);
        if (r.error) { wx.showToast({ title: r.error, icon: 'none' }); return; }
        wx.showToast({ title: '已作废，可重新发起', icon: 'none' });
        self.setData({ state: 'pick', rec: null, tpl: null });
      },
    });
  },

  back: function () {
    const d = store.load();
    this.setData({ state: 'pick', rec: null, tpl: null, records: this.adminRecords(d) });
  },

  /* ---------- 管理员导出本月签订汇总（CSV 文件分享；工具不支持时回退复制） ---------- */
  exportCsv: function () {
    const rows = [['培训单号', '交底名称', '签订人数', '状态', '发起日期']];
    store.briefingRecords().forEach(function (r) {
      rows.push([r.no, r.briefName, (r.signers || []).filter(function (x) { return x.signed; }).length,
        r.status === 'done' ? '已签订' : r.status === 'void' ? '已作废' : '草稿',
        (r.startedAt || '').slice(0, 10)]);
    });
    const csv = '\ufeff' + rows.map(function (r) { return r.join(','); }).join('\n');
    const fs = wx.getFileSystemManager();
    const path = wx.env.USER_DATA_PATH + '/briefing_' + Date.now() + '.csv';
    try {
      fs.writeFileSync(path, csv, 'utf8');
      wx.shareFileMessage({
        filePath: path,
        fail: function () {
          wx.setClipboardData({ data: csv, fail: function () {} });
          wx.showToast({ title: '环境不支持发文件，CSV 已复制到剪贴板', icon: 'none' });
        },
      });
    } catch (e) {
      wx.setClipboardData({ data: csv, fail: function () {} });
      wx.showToast({ title: '导出降级：内容已复制到剪贴板', icon: 'none' });
    }
  },
});
