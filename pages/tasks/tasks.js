const store = require('../../utils/store.js');
const ui = require('../../utils/ui.js');
const cloudsync = require('../../utils/cloud-sync.js');
/* 2026-12-17 任务2：扫码接云端查询（本地未命中时兜底查云端） */
const cloudPoint = require('../../utils/cloud-point.js');

/* 网格员扫码视图：2026-12-19 起恢复为无码进入的登录首屏（原从「我的」页「扫码点检」按钮进入）；
   扫码成功直接进该点位的点检页，不经过区域 → 列表 → 详情。
   域管理员：本页仍是全区域进度只读视图（管理员不执行点检）。 */
Page({
  data: {
    mod: store.policy.flags,
    navItems: [], user: '', role: '', readOnly: false, cards: [],
    scanHint: '',
    todayDone: 0, recent: [], toastText: '',
  },
  onShow: function () {
    const role = store.load().role;
    if (role !== store.ROLE.WORKER && role !== store.ROLE.ADMIN) {
      wx.reLaunch({ url: '/pages/index/index' });
      return;
    }
    ui.setPage(this);
    this.render();
    /* 0.4.7.11：切回任务页先拉一轮云端增量（30 秒内重复进入由 cloud-sync 节流挡掉），
       否则刚收到的指派/改派要到下次冷启动才出现 */
    const that = this;
    cloudsync.pullAll().then(function (r) {
      if (!r || r.skipped || r.net) return;
      that.render();
    }).catch(function () { /* 拉取失败保留本机快照 */ });
  },
  render: function () {
    const d = ui.moduleView();
    const isAdmin = store.isAdminRole(d.role);

    let cards = [];
    if (isAdmin) {
      cards = d.areas.filter(function (a) { return !a.disabled; }).map(function (a) {
        const miss = a.should - a.done;
        return {
          key: a.key, pct: a.should ? Math.round(a.done * 100 / a.should) : 100,
          barCls: miss >= 8 ? 'bad' : (miss > 0 ? 'warn' : ''),
          nums: '应检 ' + a.should + ' · 已检 ' + a.done + ' · 漏检 ' + miss
            + ' · 责任人 ' + (a.owner || '待指派'),
        };
      });
    }

    let todayDone = 0;
    let recent = [];
    if (d.role === store.ROLE.WORKER) {
      const mine = d.checks.filter(function (c) { return c.user === d.currentUser; });
      const today = store.ymdDash();
      todayDone = mine.filter(function (c) { return c.day === today; }).length;
      recent = mine.slice(0, 3).map(function (c) {
        return { n: c.point, c: c.code, t: c.day + ' ' + c.time };
      });
    }

    this.setData({
      navItems: ui.nav('tasks'), user: d.currentUser, role: d.role,
      readOnly: isAdmin, cards: cards,
      todayDone: todayDone, recent: recent,
    });
  },

  /* 扫码是进入点检页的唯一入口：禁止补录，失败不载入任何点位、不提供手工输入 */
  scanGo: function () {
    if (!store.policy.flags.scan) return;
    if (this.data.readOnly) { ui.toast(this, '域管理员无扫码巡检入口'); return; }
    const that = this;
    wx.scanCode({
      onlyFromCamera: true,
      success: function (res) {
        const c = ((res && res.result) || '').trim();
        if (!c) {
          that.setData({ scanHint: '二维码内容为空，请对准码后重试' });
          ui.toast(that, '未识别到有效编码');
          return;
        }
        const d = store.load();
        if (!store.findPoint(d, c)) {
          /* 2026-12-17 任务2：本地未命中才查云端（本地优先，原有分支一律不变） */
          /* 等待期间必须给可见反馈，否则现场表现为「没反应」 */
          that.setData({ scanHint: '正在查询云端点位…' });
          cloudPoint.queryPointByCode(c).then(function (res) {
            if (!res.ok) {
              /* 开关关闭（DISABLED）时完全退回改动前行为：本地未命中即提示未登记 */
              const msg = res.error === 'DISABLED' ? '这个码没有登记过点位：' + c : res.message;
              that.setData({ scanHint: msg });
              ui.toast(that, '二维码无效：' + c);
              return;
            }
            if (!res.enabled || !res.canCheck) {
              that.setData({ scanHint: '该点位已停用，禁止点检' });
              ui.toast(that, '二维码无效：' + c);
              return;
            }
            const pt = cloudPoint.toLocalPoint(res.point);
            if (!pt) {
              that.setData({ scanHint: '云端点位信息不完整，请联系管理员核对' });
              ui.toast(that, '二维码无效：' + c);
              return;
            }
            /* 挂到运行时内存（不落盘）：点检页直接复用，无需二次查云端 */
            store.setRuntimePoint(c, pt, (res.point && res.point.areaKey) || '');
            that.setData({ scanHint: '' });
            wx.navigateTo({ url: '/pages/check/check?code=' + c });
          });
          return;
        }
        that.setData({ scanHint: '' });
        wx.navigateTo({ url: '/pages/check/check?code=' + c });
      },
      fail: function (err) {
        const msg = (err && err.errMsg) || '';
        that.setData({
          scanHint: msg.indexOf('cancel') >= 0
            ? '已取消扫码，没有进入点检页。请到点位前重新扫码'
            : '摄像头不可用，没有进入点检页。请检查权限后重试',
        });
        ui.toast(that, '扫码未完成');
      },
    });
  },
  goNav: ui.goNav,
});
