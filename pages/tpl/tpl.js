const store = require('../../utils/store.js');
const ui = require('../../utils/ui.js');

/* 模板预览（0.4.6 新增，2026-12-04 用户批准）
   背景：12 类业务 / 14 个类别码的检查项模板已入库（云端 InspectionItem 与代码常量同源，逐条一致），
         但仓储装卸、相关方管理、配电箱柜、宿舍餐饮、特种设备五类的点位台账尚未导入，
         首页入口一直显示「待开放」，从界面上看不出模板到底在不在。
   做法：这五类改为只读预览——列出真实检查项、分组、等级，不提供勾选，不能点检。
         点位台账导入并出码后，首页入口换成真正的点检入口，本页可留作现场对照字典。
   2026-12-25：消防按 402/403/406 三套子模板分别展示，避免三类设备共用消火栓清单。
   2026-12-28：特种设备检查（spec）归属由 B02 转入 B03 设备管理，检查项清单与类别码不变。
   注：数据读代码内常量，与云端同源；云端读取待点位台账一并上线时再切（避免两处口径先分叉）。 */
const CATS = [
  { key: 'fire',  name: '消防设施', cyc: '月检', stds: ['402', '403', '406'] },
  { key: 'store', name: '仓储装卸', cyc: '日检', subs: ['warehouse'] },
  { key: 'key',   name: '相关方管理', cyc: '周检', subs: ['tenant', 'contractor'] },
  { key: 'elec',  name: '配电箱柜', cyc: '月检', subs: ['electric_room', 'electric_cab'] },
  { key: 'spec',  name: '特种设备', cyc: '年检', subs: ['lift', 'vessel'] },
  { key: 'dorm',  name: '宿舍餐饮', cyc: '季检', subs: ['dorm', 'dining'] },
];

const TPL = store.TEMPLATES || {};
const NAMES = store.TEMPLATE_NAMES || {};
const FIRE_STD_NAMES = { '402': '消火栓', '403': '灭火器', '406': '水炮控制面板' };

/* 取一套模板：消防按 std 取子模板，其它 biz 沿用 TEMPLATES，保证与点检页同源。 */
function itemsOf(biz, std) {
  if (std) return store.itemsFor(biz, std);
  return TPL[biz] || [];
}

let ALL_CNT = 0;
Object.keys(TPL).forEach(function (k) {
  if (k === 'fire') {
    ['402', '403', '406'].forEach(function (std) { ALL_CNT += itemsOf('fire', std).length; });
  } else {
    ALL_CNT += (TPL[k] || []).length;
  }
});

/* 一套模板 → 卡片：按 g（检查组）聚拢，同时算出 A/B 项数，便于现场一眼看等级构成 */
function cardOf(biz, std) {
  const arr = itemsOf(biz, std);
  const gs = [];
  let a = 0;
  let b = 0;
  arr.forEach(function (x) {
    if (x.lv === 'A') a += 1;
    else if (x.lv === 'B') b += 1;
    let g = null;
    for (let i = 0; i < gs.length; i += 1) {
      if (gs[i].g === x.g) { g = gs[i]; break; }
    }
    if (!g) { g = { g: x.g, items: [] }; gs.push(g); }
    g.items.push({ id: x.id, lv: x.lv, t: x.t });
  });
  return {
    key: std ? biz + '-' + std : biz,
    biz: biz,
    name: std ? (FIRE_STD_NAMES[std] || std) : (NAMES[biz] || biz),
    total: arr.length,
    aCnt: a,
    bCnt: b,
    gCnt: gs.length,
    groups: gs,
  };
}

Page({
  data: {
    navItems: [], statusH: 20,
    version: '', baseVersion: '',
    cats: [], cat: '', catName: '', cyc: '',
    subs: [], catTotal: 0, allTotal: ALL_CNT,
    toastText: '',
  },
  onLoad: function (q) {
    if (!ui.enter('tpl')) return;
    const list = CATS.map(function (x) {
      let n = 0;
      if (x.stds) x.stds.forEach(function (std) { n += itemsOf('fire', std).length; });
      else x.subs.forEach(function (b) { n += itemsOf(b).length; });
      return { key: x.key, name: x.name, cnt: n };
    });
    this.setData({
      cats: list,
      version: store.VERSION,
      baseVersion: store.BASE_VERSION,
    });
    this.pick((q && q.cat) ? String(q.cat) : 'key');
  },
  onShow: function () { ui.setPage(this); },
  pick: function (key) {
    let c = null;
    for (let i = 0; i < CATS.length; i += 1) {
      if (CATS[i].key === key) { c = CATS[i]; break; }
    }
    if (!c) c = CATS[0];
    const subs = c.stds
      ? c.stds.map(function (std) { return cardOf('fire', std); })
      : c.subs.map(function (b) { return cardOf(b); });
    let n = 0;
    subs.forEach(function (s) { n += s.total; });
    this.setData({
      cat: c.key, catName: c.name, cyc: c.cyc,
      subs: subs, catTotal: n,
    });
    wx.setNavigationBarTitle({ title: c.name + ' · 模板预览' });
  },
  pickCat: function (e) {
    this.pick(String(e.currentTarget.dataset.k || ''));
  },
  back: function () {
    const pages = getCurrentPages();
    if (pages && pages.length > 1) wx.navigateBack({ delta: 1 });
    else wx.reLaunch({ url: '/pages/index/index' });
  },
});
