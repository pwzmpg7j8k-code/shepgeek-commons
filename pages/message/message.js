const store = require('../../utils/store.js');
const ui = require('../../utils/ui.js');
const cloudsync = require('../../utils/cloud-sync.js');

function barCls(miss) {
  return miss >= 8 ? 'bad' : (miss > 0 ? 'warn' : '');
}

/* 本页承担原来「任务下发 + 我的任务」两页的内容：通知在上，我的区域与点位在下。
   进点检页的唯一入口是现场扫码，列表只作查看与核对。 */
function rowsOf(d, key) {
  const a = store.myAreas(d, d.currentUser).filter(function (x) { return x.key === key; })[0];
  if (!a) return [];
  return a.points.map(function (p) {
    return { n: p.n, c: p.c, done: p.done, own: p.owner || '待指派' };
  });
}

Page({
  data: {
    mod: store.policy.flags,
    navItems: [], user: '', roleText: '', isWorker: false,
    msgs: [], unread: 0, areas: [], openKey: '', rows: [], toastText: '',
  },
  onShow: function () {
    ui.setPage(this);
    this.render();
    /* 0.4.7.11：切回消息页先拉一轮云端增量（30 秒内重复进入由 cloud-sync 节流挡掉），
       指派/改派/催办这类 A 类消息不必等冷启动才可见 */
    const that = this;
    cloudsync.pullAll().then(function (r) {
      if (!r || r.skipped || r.net) return;
      that.render();
    }).catch(function () { /* 拉取失败保留本机快照 */ });
  },
  render: function () {
    const d = ui.moduleView();
    const isWorker = d.role === store.ROLE.WORKER;
    const msgs = store.myMessages(d, d.currentUser).map(function (m) {
      return {
        id: m.id, title: m.title, body: m.body, time: m.time,
        hz: m.hz || '',
        unread: m.unread, accepted: !!m.accepted,
        tag: m.accepted ? '已查看' : (m.unread ? '未读' : '已读'),
      };
    });
    let n = 0;
    msgs.forEach(function (m) { if (m.unread) n++; });

    let areas = [];
    if (isWorker) {
      areas = store.myAreas(d, d.currentUser).map(function (a) {
        const miss = a.should - a.done;
        return {
          key: a.key,
          pct: a.should ? Math.round(a.done * 100 / a.should) : 100,
          barCls: barCls(miss),
          nums: '应检 ' + a.should + ' · 已检 ' + a.done + ' · 漏检 ' + miss,
        };
      });
    }
    let openKey = this.data.openKey;
    const hit = areas.filter(function (a) { return a.key === openKey; })[0];
    if (!hit) openKey = '';

    this.setData({
      navItems: ui.nav('message'), user: d.currentUser,
      roleText: store.displayTitle(d, d.role, d.currentUser),
      isWorker: isWorker, msgs: msgs, unread: n,
      areas: areas, openKey: openKey,
      rows: openKey ? rowsOf(d, openKey) : [],
    });
  },
  /* 只能查看发给自己的任务：数据层按收件人校验，界面不提供切换登录人 */
  accept: function (e) {
    const id = e.currentTarget.dataset.id;
    const r = store.acceptTask(store.load(), id);
    if (r.error) { this.render(); ui.toast(this, r.error); return; }
    const d = ui.moduleView();
    const mine = store.myAreas(d, d.currentUser);
    this.setData({ openKey: mine.length ? mine[0].key : '' });
    this.render();
    ui.toast(this, mine.length ? '已查看，下面是你的区域与点位' : '已查看');
  },
  openArea: function (e) {
    const key = e.currentTarget.dataset.key;
    this.setData({ openKey: this.data.openKey === key ? '' : key });
    this.render();
  },
  /* 点位列表只作核对：进点检页必须现场扫码，列表点击不给入口 */
  tipScan: function () {
    ui.toast(this, '请到现场扫该点位二维码，扫码后直接进入点检页');
  },
  /* 退回整改通知：进验收页，由上报人自己填整改说明重报 */
  openHazard: function (e) {
    const id = e.currentTarget.dataset.id;
    wx.navigateTo({ url: '/pages/verify/verify?id=' + id });
  },
  goNav: ui.goNav,
});
