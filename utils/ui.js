const store = require('./store.js');
const rosterConfig = require('./roster-config.js');

/* A 方案导航过滤：底部导航 key → 归属业务模块。
   仅当 FILTER_BY_MODULE 开关开且当前人配了可见模块时生效；否则恒等返回。
   admin 的 nav 已被 policy.nav 按模块开关过滤过一次，这里再按"人"的可见模块收窄。 */
const NAV_MODULE = {
  index: 'B01', assign: 'B01', tasks: 'B01',
  verify: 'B04', flow: 'B04',
  hz: 'B04', rp: 'B04',
  points: 'B03', member: 'B03',
  check: 'B01', ledger: 'B01', tpl: 'B02',
};
function filterByVisible(items) {
  if (!rosterConfig.FILTER_BY_MODULE) return items;
  const d = store.load();
  const vis = d && d.identity && d.identity.visibleModules;
  if (!Array.isArray(vis)) return items;
  if (!vis.length) return items.filter(function (x) { return !NAV_MODULE[x.key]; });
  return items.filter(function (x) {
    const mod = NAV_MODULE[x.key];
    return !mod || vis.indexOf(mod) >= 0;
  });
}

// 域管理员底部导航：首页 / 我的记录 / 任务 / 验收 / 闭环（ico 对应 app.wxss 里生成的 SVG 图标）
// 0.4.7.39：「指派」从底部栏移除（改由首页 B01/B02 检查项目独立页进入）；「我的记录」补入原位置。
const NAV = [
  { key: 'index', text: '首页', url: '/pages/index/index', ico: 'home' },
  { key: 'mine', text: '我的记录', url: '/pages/mine/mine', ico: 'mine' },
  { key: 'tasks', text: '任务', url: '/pages/tasks/tasks', ico: 'tasks' },
  { key: 'verify', text: '验收', url: '/pages/verify/verify', ico: 'verify' },
  { key: 'flow', text: '闭环', url: '/pages/flow/flow', ico: 'flow' },
];

/* 园区负责人底部导航（0.4.4）：总览 / 隐患 / 月报 / 人员。
   四键全部落在 pages/park 一页里，用 ?tab= 切页内分区——园区负责人是「只看结果」的一档，
   不该有派工、改派、销项入口，所以不给它挂域管理员那五键。
   「隐患」进的是只读总览；A 级待终审的单子从总览卡片点进去，落验收页走终审。 */
const LEADER_NAV = [
  { key: 'park', text: '首页', url: '/pages/park/park', ico: 'home' },
  { key: 'verify', text: '验收', url: '/pages/verify/verify', ico: 'verify' },
  { key: 'flow', text: '闭环', url: '/pages/flow/flow', ico: 'flow' },
];

// 网格员底部导航：消息（通知 + 我的区域 + 点位）/ 我的（个人与本人记录）。
// 打开小程序仍落在扫码视图（tasks 页），扫完直接进点检页；
// 「消息」「我的」两键在扫码页、点检页、消息页、我的页都显示。
const WORKER_NAV = [
  { key: 'message', text: '消息', url: '/pages/message/message', ico: 'message' },
  { key: 'profile', text: '我的', url: '/pages/profile/profile', ico: 'mine' },
];

// 网格员：仅两项真导航页各自高亮；扫码页与点检页不属于任何键，不高亮但导航仍显示
const WORKER_ALIAS = {
  message: 'message', profile: 'profile',
};

// 域管理员：非底部导航页映射到最近的导航项，保证高亮不丢
const ALIAS = { message: 'tasks', check: 'tasks', points: 'index', index: 'index', mine: 'mine', stats: 'index', ledger: 'index' };

// 仅域管理员可进入的页面（V1.0 §2.2、§15.4：园区管理员不显示巡检扫码入口）
// 验收页（verify）对网格员开放：退回整改后要由上报人自己填整改说明重报，
// 闭环页（flow）作为演示控制台对两类账号开放，否则切到网格员后无法切回。
const ADMIN_ONLY = ['/pages/index/index', '/pages/assign/assign'];

function moduleView(data) {
  return store.policy.view(data || store.load(), store.recalc);
}

// 直达链接和正常点击共用业务开关。写入仍须经过原业务及云端鉴权。
function enter(key) {
  const role = store.load().role;
  const manager = role === store.ROLE.ADMIN;
  const allowed = store.policy.route(key) &&
    (key !== 'flow' || manager || role === store.ROLE.DEV || role === store.ROLE.LEADER) &&
    (!['points', 'assign'].includes(key) || manager) &&
    (key !== 'check' || role === store.ROLE.WORKER);
  if (!allowed) {
    wx.showToast({ title: '当前账号暂无此功能', icon: 'none' });
    wx.reLaunch({ url: '/pages/index/index' });
  }
  return allowed;
}

function nav(active) {
  const d = store.load();
  if (d.role === store.ROLE.LEADER) {
    /* 从总览点「待你终审」会跳到验收页，那里没有独立的导航键，高亮落到「隐患」上 */
    const lk = ['enterprise', 'pp', 'hz', 'rp'].indexOf(active) >= 0 ? 'park' : active;
    return LEADER_NAV.filter(x => store.policy.nav(x.key)).map(function (x) {
      return { key: x.key, text: x.text, url: x.url, ico: x.ico, on: x.key === lk };
    });
  }
  if (d.role !== store.ROLE.ADMIN) {
    const key = WORKER_ALIAS[active] || active;
    return filterByVisible(WORKER_NAV.map(function (x) {
      return { key: x.key, text: x.text, url: x.url, ico: x.ico, on: x.key === key };
    }));
  }
  const key = ALIAS[active] || active;
  return filterByVisible(NAV.filter(x => store.policy.nav(x.key)).map(function (x) {
    return { key: x.key, text: x.text, url: x.url, ico: x.ico, on: x.key === key };
  }));
}

// 导航：目标页已在页面栈中则回退，否则用 redirectTo 替换当前页，
// 既不会像 reLaunch 那样反复销毁页面栈，也不会让返回关系失效。
function goNav(e, cb) {
  const url = e.currentTarget.dataset.url;
  if (!url) { if (cb) cb(); return; }
  const d = store.load();
  /* 0.4.2：管理专属入口改为「非管理角色一律拦」，这样网格员与未登记访客都被挡住；
     原来只拦 WORKER，访客能进指派页，是个漏口。 */
  /* 0.4.4：园区负责人不属于派工侧。isAdminRole 为兼容历史判定把它也算进去了，
     这里显式挡掉「首页（派工台）」「指派」两处，避免演示时点进去看到能派的按钮。 */
  if (store.isLeaderRole(d.role) && ADMIN_ONLY.indexOf(url) >= 0) {
    toast(getPage(), '园区负责人在总览看结果，派工由域管理员执行');
    return;
  }
  if (!store.isAdminRole(d.role) && ADMIN_ONLY.indexOf(url) >= 0) {
    if (store.isGuest(d)) {
      wx.showModal({
        title: '请先完成身份登记',
        content: '该功能仅限园区在册人员使用，请先登记姓名与手机号。',
        confirmText: '去登记', cancelText: '稍后',
        success: function (r) { if (r.confirm) wx.navigateTo({ url: '/pages/register/register' }); },
      });
    } else {
      toast(getPage(), '当前账号无该功能权限');
    }
    return;
  }
  const pages = getCurrentPages();
  const cur = pages.length ? '/' + pages[pages.length - 1].route : '';
  if (url === cur) return;
  for (let i = pages.length - 2; i >= 0; i--) {
    if ('/' + pages[i].route === url) {
      wx.navigateBack({ delta: pages.length - 1 - i });
      return;
    }
  }
  wx.redirectTo({
    url: url,
    fail: function () { wx.reLaunch({ url: url }); },
  });
}

// 页面内跳转（详情、点检等），保留返回关系
function go(url) {
  wx.navigateTo({ url: url });
}

let _page = null;function setPage(p) { _page = p; }
function getPage() { return _page; }

function toast(that, text) {
  const p = that || _page;
  if (!p) return;
  p.setData({ toastText: text });
  if (p._t) clearTimeout(p._t);
  p._t = setTimeout(function () { p.setData({ toastText: '' }); }, 2200);
}

module.exports = {
  enter, moduleView, nav: nav, goNav: goNav, go: go,
  toast: toast, setPage: setPage, ADMIN_ONLY: ADMIN_ONLY, LEADER_NAV: LEADER_NAV,
};
