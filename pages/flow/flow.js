const store = require('../../utils/store.js');
const ui = require('../../utils/ui.js');

const NODES = [
  '① 域管理员指派', '② 网格员接收', '③ 微信扫码', '④ 逐项点检',
  '⑤ 提交 / 上报隐患', '⑥ 退回整改 / 重报', '⑦ 验收闭环',
];

Page({
  data: {
    mod: store.policy.flags,
    navItems: [], nodes: [], doneRate: 0, closeRate: 0, over: 0,
    checks: 0, hazards: 0, logs: [], version: '', baseVersion: '',
    st: [], passCount: 0, stTotal: 0, allPass: false,
    toastText: '',
  },
  onShow: function () {
    if (!ui.enter('flow')) return;
    ui.setPage(this);
    this.render();
  },
  render: function (ds) {
    /* 0.4.7.12 P0：演示过程只在内存里，绝不落盘（见 store.demoRun 注释）。
       要展示演示结果，由调用方把返回的沙箱对象传进来；普通 onShow 不传参，照常读库。 */
    const d = ui.moduleView(ds);
    const closed = d.hazards.some(function (h) { return h.status === 'closed'; });
    const nodes = NODES.map(function (t, i) {
      let cls;
      if (i === 5) cls = d.hazards.some(function (h) { return h.reportAt; }) ? 'done' : (d.flowStep === 5 ? 'on' : '');
      else if (i === 6) cls = closed ? 'done' : '';
      else cls = d.flowStep > i ? 'done' : (d.flowStep === i ? 'on' : '');
      if (i === 4 && !store.policy.flags.hazard) t = '⑤ 提交点检';
      if (i === 4 && !store.policy.flags.inspect) t = '④ 上报隐患';
      if (i > 4 && !store.policy.flags.inspect) t = (i === 5 ? '⑤' : '⑥') + t.slice(1);
      return { t: t, cls: cls };
    });
    const st = store.selfTest();
    const passCount = st.filter(function (x) { return x.pass; }).length;

    this.setData({
      navItems: ui.nav('flow'), nodes: nodes.filter((_, i) => i < 3 || i === 4 || (i === 3 ? store.policy.flags.inspect : store.policy.flags.hazard)),
      doneRate: store.doneRate(d), closeRate: store.closeRate(d),
      over: store.overdueCount(d),
      checks: d.checks.length, hazards: d.hazards.length,
      logs: d.logs.slice(0, 40),
      version: d.version, baseVersion: d.baseVersion,
      st: st, passCount: passCount, stTotal: st.length, allPass: passCount === st.length,
    });
  },
  goNav: ui.goNav,
});
