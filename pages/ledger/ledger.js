// 点检记录（0.4.7.9 新增，2026-12-08 用户裁定「统计卡点进」；2026-12-22 按模拟 v16 落地单点出图）
//
// 分工：指派页回答「哪个片区还欠多少」，统计页回答「整体完成率与闭环率」，
// 本页回答「每一笔到底是谁、几点、哪几项、照片在不在」——只查证，不汇总、不派工。
//
// 口径说明（写死在此处，页面不得另算）：
//   ① 隐患归并：点检记录与隐患单之间没有外键，只能按「同一点位编码 + 同一自然日」归并。
//      因此列表里的「隐患 N 单」是当日该点位的隐患单数，不等于「本笔点检产生了几单」。
//   ② 汇总四格全部现算，不落库：实检笔数、覆盖点位、隐患单数、照片张数。
//      应检 / 漏检仍只在指派页显示，本页不重复一套口径，避免两页对不上。
//   ③ 依模拟 v16：四档查询范围（今日 / 近 7 天 / 本月 / 隐患）→ 横向三框（类别 → 人员 → 点位）
//      → 选到点位后同一行同出点检状态与现场照片；每页 6 笔，点击才读原图与明细。
//      类别由 checks[].code 经 store.findPoint 关联点位 biz 只读得出，选项与笔数全部从当前范围的
//      原始记录实时派生；不改 checks 结构、不生成 picThumb、不碰上传链路。
//
// 权限：域管理员与园区负责人均可进入；园区负责人只读（不给改派、退回、销项入口）。

const store = require('../../utils/store.js');
const ui = require('../../utils/ui.js');

const RANGE = [
  { k: 'today', t: '今日' },
  { k: '7d', t: '近 7 天' },
  { k: 'month', t: '本月' },
  { k: 'hz', t: '隐患' },
];

// 「隐患」档按本月范围 + 仅有隐患记录，是快捷档，不是独立时间口径
const RANGE_LABEL = { today: '今日', '7d': '近 7 天', month: '本月', hz: '本月 · 隐患' };
const PAGE_SIZE = 6;
const BIZ_CONFIG = Object.keys(store.TEMPLATE_NAMES || {}).map(function (k) {
  return { key: k, label: store.TEMPLATE_NAMES[k] };
});

const HZ_STATUS = { wait: '待验收', back: '已退回', closed: '已闭环' };

function p2(n) { return (n < 10 ? '0' : '') + n; }
function dstr(dt) { return dt.getFullYear() + '-' + p2(dt.getMonth() + 1) + '-' + p2(dt.getDate()); }

Page({
  data: {
    navItems: [], ranges: RANGE, range: 'month', rangeLabel: '本月',
    biz: '', bizText: '类别', user: '', userText: '人员', point: '', pointText: '点位',
    pickOpts: [],
    rows: [], rowTotal: 0, rowCount: '', limit: PAGE_SIZE, moreText: '',
    sum: { n: 0, pt: 0, hz: 0, ph: 0 },
    guideTitle: '请先选择检查类别',
    guideDesc: '按顺序选完类别、人员、点位后，只显示该点位的逐条明细与现场照片，不在一屏铺开全部记录。',
    readonly: false,
    mask: '', maskTitle: '', detail: null, toastText: '',
  },

  onLoad: function (q) {
    const o = q || {};
    const range = RANGE.some(function (x) { return x.k === o.range; }) ? String(o.range) : 'month';
    this.setData({ range: range, rangeLabel: RANGE_LABEL[range] || '本月' });
  },

  onShow: function () {
    if (!ui.enter('ledger')) return;
    ui.setPage(this);
    const d = ui.moduleView();
    // 台账仅域管理员与园区负责人可见；网格员进入挡回消息页
    if (!store.isAdminRole(d.role)) {
      wx.reLaunch({ url: '/pages/message/message' });
      return;
    }
    this.setData({ readonly: store.isLeaderRole(d.role) });
    this.render();
  },

  bizName: function (k) { return (store.TEMPLATE_NAMES || {})[k] || k; },

  // 时间窗：今日按自然日；近 7 天含今天共 7 天；本月按自然月首日；隐患档与本月同窗
  windowStart: function (range) {
    if (range === 'today') return store.ymdDash();
    if (range === '7d') return dstr(new Date(Date.now() - 6 * 86400000));
    return store.ymdDash().slice(0, 7) + '-01';
  },

  inWindow: function (day, range) {
    if (!day) return false;
    const s = String(day);
    if (range === 'month' || range === 'hz') return s.slice(0, 7) === store.ymdDash().slice(0, 7);
    return s >= this.windowStart(range);
  },

  // 隐患按「点位编码 + 自然日」归并；reportAt 是上报时刻时间戳
  hzMap: function (d) {
    const map = {};
    (d.hazards || []).forEach(function (h) {
      if (!h || !h.code) return;
      const t = Number(h.reportAt) || 0;
      const day = t ? dstr(new Date(t)) : '';
      if (!day) return;
      const k = h.code + '#' + day;
      if (!map[k]) map[k] = [];
      map[k].push(h);
    });
    return map;
  },

  // 当前时间范围内的原始记录，附加只读派生字段 biz 与归并后的隐患单
  baseRows: function (d, hz) {
    const that = this;
    const range = this.data.range;
    return (d.checks || []).filter(function (c) {
      if (!c || !that.inWindow(c.day, range)) return false;
      if (range === 'hz' && !(hz[String(c.code || '') + '#' + String(c.day || '')] || []).length) return false;
      return true;
    }).map(function (c) {
      const r = store.findPoint(d, c.code);
      const biz = (r && r.point && r.point.biz) || 'fire';
      return { c: c, biz: biz, hs: hz[String(c.code || '') + '#' + String(c.day || '')] || [] };
    });
  },

  // 按已选类别 / 人员 / 点位逐级收窄，用于四格与明细
  scopeRows: function (base) {
    const biz = this.data.biz, user = this.data.user, point = this.data.point;
    return base.filter(function (x) {
      if (biz && x.biz !== biz) return false;
      if (user && x.c.user !== user) return false;
      if (point && x.c.code !== point) return false;
      return true;
    });
  },

  // 三框选项全部从当前范围实时派生；类别按 12 类配置驱动，无记录的类别灰显「暂无」
  pickOpts: function (type, base) {
    const biz = this.data.biz, user = this.data.user, point = this.data.point;
    const cur = type === 'biz' ? biz : (type === 'user' ? user : point);
    if (type === 'biz') {
      return BIZ_CONFIG.map(function (b) {
        const a = base.filter(function (x) { return x.biz === b.key; });
        return {
          key: b.key, label: b.label, n: a.length,
          ph: a.filter(function (x) { return !!x.c.pic; }).length,
          off: a.length === 0, on: cur === b.key,
        };
      });
    }
    const arr = type === 'user'
      ? base.filter(function (x) { return x.biz === biz; })
      : base.filter(function (x) { return x.biz === biz && x.c.user === user; });
    const map = {};
    arr.forEach(function (x) {
      const k = type === 'user' ? String(x.c.user || '') : String(x.c.code || '');
      if (!k) return;
      if (!map[k]) {
        map[k] = { key: k, label: type === 'user' ? k : (x.c.point || x.c.code || k), n: 0, ph: 0 };
      }
      map[k].n += 1;
      if (x.c.pic) map[k].ph += 1;
    });
    return Object.keys(map).map(function (k) {
      const o = map[k];
      return { key: o.key, label: o.label, n: o.n, ph: o.ph, off: false, on: cur === o.key };
    });
  },

  render: function () {
    const d = ui.moduleView();
    const hz = this.hzMap(d);
    const base = this.baseRows(d, hz);
    const scope = this.scopeRows(base);

    // 四格沿用既有口径现算：隐患单数按归并后的单据累加，照片按 pic 非空计
    let hzN = 0, ph = 0;
    const pts = {};
    scope.forEach(function (x) {
      pts[String(x.c.code || '')] = 1;
      hzN += x.hs.length;
      if (x.c.pic) ph += 1;
    });

    const biz = this.data.biz, user = this.data.user, point = this.data.point;
    const bizText = biz ? this.bizName(biz) : '类别';
    let pointText = '点位';
    if (point) {
      const po = this.pickOpts('point', base).filter(function (o) { return o.key === point; })[0];
      pointText = po ? po.label : point;
    }

    // 未选点位时只出引导卡，不铺开全量明细
    let guideTitle = '请先选择检查类别';
    let guideDesc = '按顺序选完类别、人员、点位后，只显示该点位的逐条明细与现场照片，不在一屏铺开全部记录。';
    if (biz && !user) {
      guideTitle = '再选择检查人员';
      guideDesc = '已限定检查类别「' + bizText + '」，人员列表只列该类别下有记录的人。';
    } else if (biz && user) {
      guideTitle = '最后选择点位';
      guideDesc = '已限定「' + bizText + ' · ' + user + '」，点位列表只列其下有记录的点位。';
    }

    // 仅选到点位后输出该点位记录，按提交时刻倒序，每页 PAGE_SIZE 笔
    const all = point ? scope.filter(function (x) { return x.c.code === point; }).sort(function (a, b) {
      const ka = String(a.c.day || '') + ' ' + String(a.c.time || '');
      const kb = String(b.c.day || '') + ' ' + String(b.c.time || '');
      return ka < kb ? 1 : (ka > kb ? -1 : 0);
    }) : [];
    const visible = all.slice(0, this.data.limit);
    const rows = visible.map(function (x) {
      const c = x.c, hs = x.hs, h = hs[0] || {};
      const hzText = hs.length
        ? ('有隐患 · ' + (h.level || '') + '级 · ' + (HZ_STATUS[h.status] || h.status || '') +
           (hs.length > 1 ? ' 等' + hs.length + '单' : ''))
        : '合格';
      return {
        id: c.id || c.key || '', code: c.code || '',
        point: c.point || c.code || '未命名点位',
        area: c.area || '', user: c.user || '未记录', time: c.time || '', day: c.day || '',
        items: (c.items || []).length, total: c.total || (c.items || []).length,
        hzText: hzText, hzCls: hs.length ? 'hz' : 'ok',
        pic: c.pic || '', picState: c.pic ? 'ok' : 'none',
        picMark: c.pic ? '有照片' : '无照片',
      };
    });
    const rest = all.length - visible.length;

    this.setData({
      navItems: ui.nav('ledger'),
      bizText: bizText, userText: user || '人员', pointText: pointText,
      rows: rows, rowTotal: all.length,
      rowCount: all.length + ' 笔 · 隐患 ' + all.filter(function (x) { return x.hs.length; }).length + ' 单',
      moreText: rest > 0 ? ('加载更多（剩余 ' + rest + ' 笔）') : '',
      sum: { n: scope.length, pt: Object.keys(pts).length, hz: hzN, ph: ph },
      guideTitle: guideTitle, guideDesc: guideDesc,
      rangeLabel: RANGE_LABEL[this.data.range] || '本月',
    });
  },

  // 切换四档保留已选类别 / 人员 / 点位，仅重置分页；无记录时提示
  pickRange: function (e) {
    const k = String(e.currentTarget.dataset.k || 'month');
    const that = this;
    this.setData({ range: k, rangeLabel: RANGE_LABEL[k] || '本月', limit: PAGE_SIZE }, function () {
      that.render();
      if (that.data.point) {
        ui.toast(that, that.data.rowTotal === 0
          ? '该范围无此点位点检记录，已保留所选类别 / 人员 / 点位'
          : '已切换至「' + (RANGE_LABEL[k] || '') + '」，保留所选点位点检记录');
      }
    });
  },

  openPick: function (e) {
    const t = String(e.currentTarget.dataset.k || '');
    if (t === 'user' && !this.data.biz) return;
    if (t === 'point' && !this.data.user) return;
    const d = ui.moduleView();
    const base = this.baseRows(d, this.hzMap(d));
    const titles = { biz: '选择检查类别', user: '选择人员', point: '选择点位' };
    this.setData({ mask: t, maskTitle: titles[t] || '', pickOpts: this.pickOpts(t, base) });
  },

  // 重选上级自动清空下级；全部分页归位
  choosePick: function (e) {
    if (Number(e.currentTarget.dataset.n || 0) === 0) return;
    const v = String(e.currentTarget.dataset.k || '');
    const t = this.data.mask;
    const patch = { mask: '', limit: PAGE_SIZE };
    if (t === 'biz') { patch.biz = v; patch.user = ''; patch.point = ''; }
    else if (t === 'user') { patch.user = v; patch.point = ''; }
    else if (t === 'point') { patch.point = v; }
    else return;
    this.setData(patch, this.render);
  },

  loadMore: function () {
    this.setData({ limit: this.data.limit + PAGE_SIZE }, this.render);
  },

  // 行内缩略图读原图失败（临时路径过期）时行内降级为占位，不弹错
  onThumbErr: function (e) {
    const id = String(e.currentTarget.dataset.id || '');
    const rows = this.data.rows || [];
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].id === id) {
        const p = {};
        p['rows[' + i + '].picState'] = 'err';
        p['rows[' + i + '].picMark'] = '原图不可读';
        this.setData(p);
        return;
      }
    }
  },

  openRow: function (e) {
    const id = String(e.currentTarget.dataset.id || '');
    const d = ui.moduleView();
    const c = (d.checks || []).filter(function (x) { return (x.id || x.key) === id; })[0];
    if (!c) { ui.toast(this, '该记录已不在本机台账中'); return; }

    // 检查项文本按点位类别取模板；消防在 biz='fire' 内再按 std 取子模板（402/403/406）
    const r = store.findPoint(d, c.code);
    const biz = (r && r.point && r.point.biz) || 'fire';
    const std = (r && r.point && r.point.std) || '';
    const tpl = store.checklist(biz, std).reduce(function (arr, g) { return arr.concat(g.items); }, []);
    const has = {};
    (c.items || []).forEach(function (x) { has[x] = 1; });
    const items = tpl.map(function (x) {
      return { id: x.id, t: x.t, lv: x.lv || '', on: !!has[x.id] };
    });

    const hs = (this.hzMap(d)[String(c.code || '') + '#' + String(c.day || '')] || []).map(function (h) {
      return {
        id: h.id || '',
        level: h.level || '',
        status: HZ_STATUS[h.status] || h.status || '',
        desc: h.desc || '',
        reason: h.reason || '',
        photo: h.photo || '',
      };
    });

    // 单号末位字母即设备位（H-YYYYMMDD-序号-设备位）
    const m = /^H-\d{8}-\d+-([A-Z])$/.exec(String(c.id || ''));
    this.setData({
      mask: 'detail',
      maskTitle: '点检记录',
      detail: {
        id: c.id || '',
        code: c.code || '',
        point: c.point || '',
        area: c.area || '',
        user: c.user || '',
        bizName: this.bizName(biz),
        time: c.time || '',
        day: c.day || '',
        slot: m ? m[1] : '',
        total: c.total || items.length,
        checked: (c.items || []).length,
        items: items,
        pic: c.pic || '',
        picErr: false,
        hzs: hs,
      },
    });
  },

  onPicErr: function () {
    if (this.data.detail) this.setData({ 'detail.picErr': true });
  },

  goVerify: function () {
    this.closeMask();
    wx.navigateTo({ url: '/pages/verify/verify' });
  },

  closeMask: function () { this.setData({ mask: '', maskTitle: '', detail: null }); },
  noop: function () {},
  back: function () {
    wx.navigateBack({
      fail: function () { wx.reLaunch({ url: '/pages/stats/stats' }); },
    });
  },
  goNav: ui.goNav,
});
