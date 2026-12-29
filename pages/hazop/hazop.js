/* 危险作业页（2026-11-30 落地，首页宫格「危险作业」入口）
   依据《相关方特殊作业 简化模式修订建议》：备案单（4+2 字段）→ 组织安全告知（挂详情页底部，P4）
   → 现场照片/巡查（走既有点检与隐患流程）。告知书签署在 pages/notice，由详情页带备案号进入。 */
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
    view: 'list',             // list 备案单列表 / new 新增备案 / detail 备案单详情
    filings: [],              // 列表：附每单告知书份数
    filing: null, catName: '', notices: [],   // 详情
    cats: [], catNames: [], catIndex: -1,   // 新增表单：八类选择（cats=编号后台记录，catNames=汉字下拉显示）
    levels: ['特级', '一级', '二级', '三级'],
    levelIndex: -1, needLevel: false,
    form: { unit: '', ticket: '', place: '', startAt: '', endAt: '', leader: '' },
    crewSlots: [
      { name: '', job: '', certTail: '' },
      { name: '', job: '', certTail: '' },
      { name: '', job: '', certTail: '' },
      { name: '', job: '', certTail: '' },
    ],
    statusName: { active: '进行中', done: '已归档' },
  },

  onLoad: function () { if (!guardRole(store.load())) return; this.refresh(); },
  onShow: function () { if (!guardRole(store.load())) return; this.refresh(); },

  refresh: function () {
    const d = store.load();
    const notices = d.notices || [];
    const filings = store.noticeFilings().map(function (f) {
      return Object.assign({}, f, {
        catName: (store.NOTICE_TEMPLATES.filter(function (t) { return t.id === f.cat; })[0] || {}).name || f.cat,
        noticeCount: notices.filter(function (n) { return n.filingNo === f.filingNo && n.status === 'submitted'; }).length,
      });
    });
    this.setData({
      filings: filings,
      cats: store.NOTICE_TEMPLATES.filter(function (t) { return t.enabled; }).map(function (t) { return t.id; }),
      catNames: store.NOTICE_TEMPLATES.filter(function (t) { return t.enabled; }).map(function (t) { return t.name; }),
    });
  },

  /* ---------- 列表 → 详情 ---------- */
  openDetail: function (e) {
    const no = e.currentTarget.dataset.no;
    const f = this.data.filings.filter(function (x) { return x.filingNo === no; })[0];
    if (!f) return;
    const d = store.load();
    this.setData({
      view: 'detail', filing: f, catName: f.catName,
      notices: (d.notices || []).filter(function (n) { return n.filingNo === no; }).map(function (n) {
        return { noticeNo: n.noticeNo || '（草稿）', status: n.status === 'submitted' ? '已提交' : n.status === 'void' ? '已作废' : '草稿',
          dur: n.durationSec ? Math.floor(n.durationSec / 60) + '分' + (n.durationSec % 60) + '秒' : '—', fast: n.fastFlag };
      }),
    });
  },

  /* ---------- 新增备案单（4+2） ---------- */
  openNew: function () { this.setData({ view: 'new', catIndex: -1, levelIndex: -1, needLevel: false, form: { unit: '', ticket: '', place: '', startAt: '', endAt: '', leader: '' }, crewSlots: [{ name: '', job: '', certTail: '' }, { name: '', job: '', certTail: '' }, { name: '', job: '', certTail: '' }, { name: '', job: '', certTail: '' }] }); },
  pickCat: function (e) {
    const i = Number(e.detail.value);
    this.setData({ catIndex: i, needLevel: !!store.NOTICE_CAT_LEVEL[this.data.cats[i]] });
  },
  pickLevel: function (e) { this.setData({ levelIndex: Number(e.detail.value) }); },
  formInput: function (e) {
    const k = e.currentTarget.dataset.k;
    const form = Object.assign({}, this.data.form);
    form[k] = e.detail.value;
    this.setData({ form: form });
  },
  crewInput: function (e) {
    const i = Number(e.currentTarget.dataset.i);
    const k = e.currentTarget.dataset.k;
    const crewSlots = this.data.crewSlots.map(function (c, j) {
      return j === i ? Object.assign({}, c, (function () { const o = {}; o[k] = e.detail.value; return o; })()) : c;
    });
    this.setData({ crewSlots: crewSlots });
  },
  submitNew: function () {
    const d = this.data;
    const cat = d.catIndex >= 0 ? d.cats[d.catIndex] : '';
    const r = store.addFiling({
      cat: cat, unit: d.form.unit, ticket: d.form.ticket, place: d.form.place,
      startAt: d.form.startAt, endAt: d.form.endAt,
      level: d.levelIndex >= 0 ? d.levels[d.levelIndex] : '',
      leader: d.form.leader,
      crew: d.crewSlots,
    });
    if (r.error) { wx.showToast({ title: r.error, icon: 'none' }); return; }
    wx.showToast({ title: '备案成功：' + r.filing.filingNo, icon: 'none' });
    this.refresh();
    this.openDetail({ currentTarget: { dataset: { no: r.filing.filingNo } } });
  },

  /* ---------- P4：详情页底部「组织安全告知」 ---------- */
  goNotice: function () {
    if (!this.data.filing) return;
    wx.navigateTo({ url: '/pages/notice/notice?filingNo=' + this.data.filing.filingNo });
  },
  back: function () { this.setData({ view: 'list', filing: null }); this.refresh(); },
});
