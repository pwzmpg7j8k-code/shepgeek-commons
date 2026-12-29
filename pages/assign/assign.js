const store = require('../../utils/store.js');
const ui = require('../../utils/ui.js');
const cloudsync = require('../../utils/cloud-sync.js');
const rosterConfig = require('../../utils/roster-config.js');
const rosterService = require('../../utils/roster-service.js');

const CAT_NAME = { fire: '消防器材', training: '安全培训 · 月检' };

Page({
  data: {
    mod: store.policy.flags,
    navItems: [], areas: [], toastText: '', cat: 'fire', catName: '消防器材',
    /* 0.4.7.22：园区简称取权威源（store.PARKS），页面不硬写园区名 */
    parkShort: (store.currentPark() || {}).short || '',
    unsupported: false,
    mask: '', maskTitle: '', people: [], pickRows: [],
    pickArea: '', pickCode: '', keyword: '',
    assignPeople: [],   // 当前指派候选名单（姓名数组）；默认本地 PEOPLE，云端开关开则拉云端执行岗
    inactiveNames: [],  // 已停用人员姓名：移动端不显示其姓名，云端历史记录保留
  },
  onLoad: function (q) {
    const cat = (q && q.cat) ? String(q.cat) : '';
    this.setData({
      cat: cat,
      catName: cat ? (CAT_NAME[cat] || '未支持类别') : '可指派点位',
      unsupported: !!cat && (!CAT_NAME[cat] || !store.policy.assignable({ biz: cat })),
    });
  },
  onShow: function () {
    if (!ui.enter('assign')) return;
    ui.setPage(this);
    // 候选名单：默认本地；云端开关开则拉权威名册（负责人新增的执行岗才进得来）
    this.setData({ assignPeople: store.PEOPLE.slice() });
    this.loadAssignPeople();
    this.render();
    /* 0.4.7.11 补同步触发点：先渲染本机快照，再拉一轮云端增量，拉完补渲染。
       原实现只在冷启动拉取，网格员现场点检后，本页「已检/漏检」会一直停在
       上次冷启动的时点，表现为「点检了但指派栏还挂着漏检」。 */
    this.pullThenRender();
  },
  /* 接线层（ASSIGN_FROM_CLOUD 开关开）：从云端名册取 worker 档 + 在册者作为候选。
     开关关 / 云函数未部署 / 拉取失败 → 保留本地 PEOPLE，现场零影响。 */
  loadAssignPeople: function () {
    if (!rosterConfig.ASSIGN_FROM_CLOUD || !rosterService.on()) return;
    const that = this;
    rosterService.list().then(function (r) {
      if (!r.ok || !r.people) return;
      const names = r.people.filter(function (p) {
        return p.role === 'worker' && p.active !== false;
      }).map(function (p) { return p.name; });
      const inactive = r.people.filter(function (p) {
        return p.active === false;
      }).map(function (p) { return p.name; });
      that.setData({ inactiveNames: inactive });
      if (names.length) that.setData({ assignPeople: names });
      that.render();
    }).catch(function () { /* 失败保留本地名单 */ });
  },
  pullThenRender: function () {
    const that = this;
    cloudsync.pullAll().then(function (r) {
      // 30 秒内已拉过（FRESH）或沙箱/演示（SANDBOX）时无需重渲染
      if (r && (r.skipped === 'FRESH' || r.skipped === 'SANDBOX')) return;
      that.render();
    }).catch(function () { /* 拉取失败保留本机快照，不打断页面 */ });
  },
  render: function () {
    const d = store.load();
    const cat = this.data.cat;
    const inactive = this.data.inactiveNames || [];
    const areas = store.policy.areaView(d.areas, store.recalc,
      p => store.policy.assignable(p, cat)).sort(function (a, b) {
      return (b.should - b.done) - (a.should - a.done);
    }).map(function (a) {
      const wait = store.waitCount(a);
      const hasChecks = a.points.some(p => store.policy.canCheck(p));
      const mixed = hasChecks && a.points.some(p => !store.policy.canCheck(p));
      const miss = a.should - a.done;
      const pct = a.should ? Math.round(a.done * 100 / a.should) : 100;
      let barCls = '';
      if (miss >= 8) barCls = 'bad';
      else if (miss > 0) barCls = 'warn';
      let label = '', labelCls = '';
      if (a.disabled) { label = '已停用'; labelCls = 'off'; }
      else if (!a.owner || inactive.indexOf(a.owner) >= 0) { label = '整片指派'; labelCls = 'whole'; }
      else { label = a.owner; labelCls = 'namebtn'; }
      return {
        key: a.key, label: label, labelCls: labelCls,
        clickable: !a.disabled,
        pct: pct, barCls: barCls,
        showProgress: hasChecks && !mixed,
        numText: !hasChecks || mixed ? ('共 ' + a.should + ' 处 · 待指派 ' + wait) : '应检 ' + a.should + ' · 已检 ' + a.done + ' · 漏检 ' + miss
          + (a.over ? ' · 超期 ' + a.over : '')
          + (wait ? ' · 待指派 ' + wait : ''),
        pushedText: miss ? (a.pushed ? '已催' : '催办') : '已完',
        pushedCls: miss ? (a.pushed ? 'green' : 'orange') : 'gray',
        canPick: !a.disabled && a.points.length > 0,
      };
    });
    this.setData({ navItems: ui.nav('assign'), areas: areas });
  },
  onAssignTap: function (e) {
    const key = e.currentTarget.dataset.key;
    const d = store.load();
    const a = store.findArea(d, key);
    if (!a || a.disabled) return;
    const title = a.owner ? ('整片改派 · ' + key) : ('整片指派 · ' + key);
    this.setData({
      mask: 'people', maskTitle: title, pickArea: key, pickCode: '',
      people: this.data.assignPeople.map(function (n, i) { return { i: i, n: n }; }),
    });
  },
  choosePerson: function (e) {
    const i = Number(e.currentTarget.dataset.i);
    const people = this.data.assignPeople;
    const name = people[i];
    const isSingle = !!this.data.pickCode;
    const d = store.load();
    const r = isSingle
      ? store.assignSingle(d, this.data.pickArea, this.data.pickCode, name, people)
      : store.assignWhole(d, this.data.pickArea, name, this.data.cat, people);
    this.closeMask();
    this.render();
    ui.toast(this, r.error || (isSingle ? '已改派给 ' + name : '已整片指派给 ' + name));
    /* 0.4.7.16 修复：指派/改派成功后立即推送云端（区域与改派消息），
       不再等下次冷启动 runAll，否则网格员端收不到通知、扫码仍显示旧责任人 */
    if (!r.error) {
      cloudsync.flushSome(['areas', 'messages']).catch(function () { /* 离线：留在本机待下次重推 */ });
    }
  },
  noop: function () {},
  onPickTap: function (e) {
    const key = e.currentTarget.dataset.key;
    const d = store.load();
    const a = store.findArea(d, key);
    this.setData({ mask: 'pick', maskTitle: '单点改派 · ' + key, pickArea: key, pickCode: '', keyword: '' });
    this.fillPick(a, '');
  },
  fillPick: function (a, kw) {
    if (!a) { this.setData({ pickRows: [] }); return; }
    const inactive = this.data.inactiveNames || [];
    const rows = a.points.filter(p => store.policy.assignable(p, this.data.cat)).filter(function (p) {
      return !kw || p.n.indexOf(kw) >= 0 || p.c.indexOf(kw) >= 0;
    }).map(function (p) {
      const hidden = !p.owner || inactive.indexOf(p.owner) >= 0;
      return {
        n: p.n, c: p.c, own: hidden ? '待指派' : p.owner, un: hidden, off: !!p.disabled,
      };
    });
    this.setData({ pickRows: rows });
  },
  onSearch: function (e) {
    const kw = e.detail.value;
    const a = store.findArea(store.load(), this.data.pickArea);
    this.setData({ keyword: kw });
    if (a) this.fillPick(a, kw);
  },
  onRowTap: function (e) {
    const code = e.currentTarget.dataset.code;
    const off = e.currentTarget.dataset.off;
    if (off) { ui.toast(this, '该点位已停用，不可改派'); return; }
    this.setData({
      mask: 'people', maskTitle: '改派 · ' + code, pickCode: code,
      people: this.data.assignPeople.map(function (n, i) { return { i: i, n: n }; }),
    });
  },
  onRemind: function (e) {
    const key = e.currentTarget.dataset.key;
    const r = store.remind(store.load(), key);
    this.render();
    ui.toast(this, r.error || (key + ' 催办状态已更新'));
  },
  closeMask: function () { this.setData({ mask: '', maskTitle: '', pickCode: '', keyword: '' }); },
  goNav: ui.goNav,
});
