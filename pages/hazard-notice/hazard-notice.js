const store = require('../../utils/store.js');
const ui = require('../../utils/ui.js');

/* 隐患整改通知书页（2026-12-23，B04）。
   本期口径：仅页面录入与展示，不持久化（不写 store/storage/云端）；
   仅域管理员可下达与登记签收，园区负责人与网格员只读；不动 hazards 结构与验收状态机。 */
function fmtNow() {
  const dt = new Date();
  const p = function (n) { return (n < 10 ? '0' : '') + n; };
  return dt.getFullYear() + '-' + p(dt.getMonth() + 1) + '-' + p(dt.getDate()) + ' ' + p(dt.getHours()) + ':' + p(dt.getMinutes());
}

Page({
  data: {
    mode: 'form',
    records: [],
    hzOptions: [], hzIndex: 0, hzLabels: [],
    form: { hzId: '', hzText: '', owner: '', deadline: '', demand: '', signer: '' },
    isAdmin: false, role: '', user: '', seq: 0,
    navItems: [], toastText: '',
  },
  onShow: function () {
    /* 沿用积木链路的 flags 准入，不改动受保护的 module 三件套 */
    if (!store.policy.flags.hazard) {
      wx.showToast({ title: '当前账号暂无此功能', icon: 'none' });
      wx.reLaunch({ url: '/pages/index/index' });
      return;
    }
    ui.setPage(this);
    this.render();
  },
  render: function () {
    const d = ui.moduleView();
    const me = d.currentUser || '';
    const isAdmin = store.isAdminRole(d.role);
    const hazards = (d.hazards || []).map(function (h) {
      return {
        id: h.id,
        label: h.id + ' · ' + (h.level || '') + ' 级 · ' + (h.point || '') + ' · ' + (h.desc || ''),
        owner: h.owner || '',
        desc: h.desc || '',
      };
    });
    const labels = ['请选择关联隐患单据'].concat(hazards.map(function (h) { return h.label; }));
    const form = Object.assign({}, this.data.form, { signer: this.data.form.signer || me });
    this.setData({
      isAdmin: isAdmin, role: d.role, user: me,
      hzOptions: hazards, hzLabels: labels,
      hzIndex: Math.max(0, this.data.hzIndex),
      form: form,
      navItems: ui.nav('verify'),
    });
  },
  pickHz: function (e) {
    const idx = Number((e.detail || {}).value || 0) - 1;
    const hz = this.data.hzOptions[idx];
    if (!hz) { this.setData({ hzIndex: 0 }); return; }
    const form = Object.assign({}, this.data.form, {
      hzId: hz.id, hzText: hz.label, owner: hz.owner || this.data.form.owner,
    });
    this.setData({ hzIndex: idx + 1, form: form });
  },
  inputField: function (e) {
    const k = (e.currentTarget.dataset || {}).k;
    if (!k) return;
    const form = Object.assign({}, this.data.form);
    form[k] = String((e.detail || {}).value || '');
    this.setData({ form: form });
  },
  submitNotice: function () {
    if (!this.data.isAdmin) { ui.toast(this, '仅域管理员可下达隐患整改通知书'); return; }
    const f = this.data.form;
    if (!f.hzId) { ui.toast(this, '请先选择关联隐患单据'); return; }
    if (!String(f.owner || '').trim()) { ui.toast(this, '请填写受送达责任人'); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(f.deadline || '').trim())) {
      ui.toast(this, '请填写整改期限（格式 YYYY-MM-DD）'); return;
    }
    if (!String(f.demand || '').trim()) { ui.toast(this, '请填写整改要求与依据'); return; }
    const seq = (this.data.seq || 0) + 1;
    const day = fmtNow().slice(0, 10).replace(/-/g, '');
    const rec = {
      no: 'HZTZ-' + day + '-' + (seq < 10 ? '0' : '') + seq,
      hzId: f.hzId, hzText: f.hzText,
      owner: String(f.owner).trim(), deadline: String(f.deadline).trim(),
      demand: String(f.demand).trim(), signer: String(f.signer || this.data.user).trim(),
      issuedAt: fmtNow(), status: 'wait', signBy: '', signAt: '',
    };
    const records = [rec].concat(this.data.records || []);
    this.setData({
      records: records, seq: seq, mode: 'list',
      form: { hzId: '', hzText: '', owner: '', deadline: '', demand: '', signer: this.data.user },
      hzIndex: 0,
    });
    ui.toast(this, '通知书 ' + rec.no + ' 已下达（本期不持久化）');
  },
  signNotice: function (e) {
    if (!this.data.isAdmin) { ui.toast(this, '仅域管理员可登记签收'); return; }
    const no = String((e.currentTarget.dataset || {}).no || '');
    const records = (this.data.records || []).map(function (r) {
      if (r.no !== no || r.status === 'signed') return r;
      return Object.assign({}, r, { status: 'signed', signBy: r.owner, signAt: fmtNow() });
    });
    this.setData({ records: records });
    ui.toast(this, '已登记签收留痕');
  },
  showForm: function () {
    if (!this.data.isAdmin) { ui.toast(this, '仅域管理员可下达隐患整改通知书'); return; }
    this.setData({ mode: 'form' });
  },
  showList: function () { this.setData({ mode: 'list' }); },
  goNav: ui.goNav,
});
