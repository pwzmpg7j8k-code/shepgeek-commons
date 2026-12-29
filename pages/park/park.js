const store = require('../../utils/store.js');
const ui = require('../../utils/ui.js');
const parkModuleConfig = require('../../utils/park-module-config.js');
const moduleCatalog = require('../../utils/module-catalog.js');
const rosterConfig = require('../../utils/roster-config.js');
const rosterService = require('../../utils/roster-service.js');
const tool = require('../../utils/point-tool.js');   // BIZ_NAMES：点检项目中文名（2026-12-17）

/* 园区综合 · 园区负责人主页（0.4.5）
   用户 2026-12-04 13:25 裁定：这一屏就是「园区负责人」对应的屏。
   14:38 用户裁定：企业概况放最前，其余按 H5 方案 A 补齐。
   本版（0.4.5）在 0.4.4 六块基础上补齐四项，均取真实数据：
     ① 六大模块加子功能弹层（文案照 H5，状态是建设进度，不随业务变）
     ② 企业概况补成六项工商信息（store.CORP 静态事实）
     ③ 消防设施器材清单（按点位台账 cat 字段现算，不照抄图纸识别的 14 类）
     ④ 区域责任信息栏（责任人取点位归属人，空的显「待指派」）
     ⑤ 隐患页补「超期与红线预警」「闭环口径」两块
   三条口径不变：
   ① 只读：不派工、不销项，派工在域管理员侧，点检在网格员侧；
   ② 数字派生：能算的一律现算，算不出的显式写「暂无」，不拿示例值顶；
   ③ 底部四键按原版：总览 / 隐患 / 月报 / 人员。 */

/* 六大业务模块：顺序、状态照 H5 方案 A（企业管理未开放，其余五块亮显）。
   状态是「建设到哪一步」，属规划口径，不随业务数据变，故写常量。
   items 与 note 取自 H5 模块弹层，不改写、不美化。 */
const MODULES = [
  {
    n: '企业管理', st: '管理', cls: 'm1',
    items: ['入驻企业档案', '企业负责人信息', '企业安全责任人', '安全管理人员', '企业安全资料', '企业安全检查记录'],
    note: '0.4.x 以单园区演示数据为主，园区—企业—承包商组织关系待建；建议先建企业档案与安全责任人，再接检查记录。方案 A 未开放。',
  },
  {
    n: '园区管理', st: '部分具备', cls: 'm2',
    items: ['空间基准与建筑（每栋一个对象卡）', '租户与责任网格（缺，优先补）', '风险分区与四色图（补坐标）', '消防设施与应急资源（需编码并表）', '重点部位与巡查点位（升级）', '图纸与档案（需版本化）', '一张图（升级为核心）'],
    note: '现状 6 项为资料层，缺对象层与关联层。三项硬约束：设施点位与物资台账必须同一数据源；每个对象必须有责任部门与责任人；风险点须绑坐标。',
  },
  {
    n: '应急管理', st: '部分具备', cls: 'm3',
    items: ['应急预案（V2.0：综合＋7 专项＋现场处置＋岗位卡 8 张）', '应急通讯录（附表 D-1）', '应急物资台账（附表 D-2）', '消防设施信息（附表 D-3 图纸索引）', '应急演练记录（附表 D-4，待录入）', '应急培训记录（附表 D-5，待录入）', '应急事件上报（预案第 6 章）', '预案修订评审记录（附表 D-6）'],
    note: '资料齐全但记录表为空，演练／培训／修订三类无录入入口，故本页不出完备率数字。指挥部：总指挥秦磊、副总指挥崔波、应急办主任徐哲。',
  },
  {
    n: '安全巡查', st: '已具备', cls: 'm4',
    items: ['日常巡查任务', '巡查路线及检查点', '检查项目及标准', '现场拍照、定位、记录', '巡查完成情况'],
    note: '已具备扫码点检、A 级必拍、点位台账、区域→点位→详情三级任务；缺口：检查项归属需配置化、照片云端存储、真实定位与防代扫。',
  },
  {
    n: '隐患排查与整改', st: '已具备', cls: 'm5',
    items: ['隐患上报', '隐患等级', '整改责任企业', '整改期限', '整改照片', '复查验收', '超期预警'],
    note: '已具备 A/B 分级、上报→待整改→退回→重报→验收闭环、A 级非本人验收、超期统计；缺口：责任企业、整改期限与整改前后照片对比单据化。',
  },
  {
    n: '统计分析', st: '部分具备', cls: 'm6',
    items: ['巡查完成率', '隐患整改率', '企业安全排名', '风险分布', '隐患趋势', '安全管理月报'],
    note: '已有完成率／闭环率／超期派生逻辑；区域仍存 should/done/over 统计字段，与「证据实存、统计派生」冲突，待改为查询时计算；日检与月检须分开出表。',
  },
];

/* 器材分类的显示顺序与量词。数量一律从点位台账现数，这里只定排序和单位。
   2026-12-04 用户裁定本园区无锅炉，锅炉一类已从台账移除，此处不再列。
   台账里没有的类别不显示；有但没列在这里的追加到末尾，不会漏。 */
const FAC_ORDER = ['消火栓', '灭火器', '培训'];
const FAC_UNIT = { '消火栓': '处', '灭火器': '具', '培训': '处' };
const FAC_CLS = { '消火栓': 'red', '灭火器': 'warn', '培训': 'plan' };

/* 消防一张图（2026-12-04 上云）：225K 原图不再进主包，改走云存储 CDN。
   断网或加载失败时页面给兜底，不让白屏（见 onMapErr / mapErr）。 */
const MAP_URL = 'https://park-patrol-dev-d9f7nsc39e998f0e.storage.tcloudbase.com/park/map/caidian_fire_map_0.jpg';

Page({
  data: {
    mod: store.policy.flags,
    tab: 'park',
    navItems: [],
    clock: '', roleText: '',
    aboutOpen: true,
    dashboardOpen: false,
    moduleConfig: null, moduleConfigInitialized: false, domainModules: [],
    corp: {}, campus: [], parkShort: '',
    modules: MODULES.filter(m => {
      if (m.cls === 'm4') return store.policy.flags.inspect;
      if (m.cls === 'm5') return store.policy.flags.hazard;
      return true;
    }),
    kpi: { todayRate: 0, todayDone: 0, points: 0, rate: 0, hzOpen: 0, hzA: 0, first: 0, over: 0 },
    mix: { i1: 0, i2: 0, i3: 0, i4: 0, total: 0, from: '' },
    donut: '',
    pct: { i1: 0, i2: 0, i3: 0, i4: 0 },
    mapUrl: MAP_URL,
    mapErr: false,
    todo: [],
    facList: [],
    facTotal: 0,
    areas: [],
    warnList: [],
    rule: {},
    hzList: [],
    rp: { month: '', should: 0, done: 0, rate: 0, hz: 0, hzClosed: 0, over: 0, byArea: [] },
    people: [],
    /* 人员名单模块（B05）：自助增减入口受 roster-config 开关控制，默认关=维持现状只读 */
    rosterManageOn: false,
    rosterFormOn: false, formEditing: false, formName: '', formTitle: '', formPhone: '',
    formRoleIdx: 2, formRoles: [], formRoleLabels: [], formActive: true, formNameLocked: false,
    /* 2026-12-17：可见模块勾选已取消（与业务模块重复），formModules / formModuleIds 一并移除 */
    /* 通用弹层：mod 显子功能、todo 显键值明细 */
    sheetOn: false, sheetT: '', sheetS: '', sheetItems: [], sheetKv: [], sheetNote: '', sheetBtn: '知道了',
    toastText: '',
  },
  onLoad: function (q) {
    const t = (q && q.tab) || 'park';
    this.setData({ tab: ['park', 'enterprise', 'hz', 'rp', 'pp'].indexOf(t) >= 0 && store.policy.nav(t) ? t : 'park' });
  },
  onShow: function () {
    const role = store.load().role;
    /* 现场测试期：园区负责人与域管理员均可进入园区页配置模块授权 */
    if (role !== store.ROLE.LEADER && role !== store.ROLE.ADMIN) {
      wx.reLaunch({ url: '/pages/index/index' });
      return;
    }
    ui.setPage(this);
    this.render();
    this.loadModuleConfig();
  },
  render: function () {
    const raw = store.load();
    const d = ui.moduleView(raw);
    const me = d.currentUser;
    const now = new Date();
    const pad = function (n) { return n < 10 ? '0' + n : '' + n; };
    const WK = ['日', '一', '二', '三', '四', '五', '六'];

    /* ---- 试点态势：四个数都现算 ---- */
    const un = store.unassigned(d);
    const points = un.un + un.assigned;
    const today = store.todayStat(d);
    const active = d.areas.filter(function (a) { return !a.disabled; });
    const hzOpen = d.hazards.filter(function (h) { return h.status !== 'closed'; }).length;
    const hzA = d.hazards.filter(function (h) { return h.level === 'A' && h.status !== 'closed'; }).length;
    const first = d.hazards.filter(function (h) { return h.level === 'A' && h.status === 'first'; }).length;
    const over = store.overdueCount(d);
    const rate = store.doneRate(d);
    const kpi = {
      todayRate: today.total ? Math.round(today.done * 100 / today.total) : 0,
      todayDone: today.done, points: points,
      rate: rate, hzOpen: hzOpen, hzA: hzA, first: first, over: over,
    };

    /* ---- 风险四色：公司风险清单 15 条的真实分布（A1/B6/C4/D4），非示例值 ---- */
    const mix = store.riskMix();
    const p1 = Math.round(mix.i1 * 100 / mix.total);
    const p2 = Math.round(mix.i2 * 100 / mix.total);
    const p3 = Math.round(mix.i3 * 100 / mix.total);
    const pct = { i1: p1, i2: p2, i3: p3, i4: 100 - p1 - p2 - p3 };
    /* 环形图用 conic-gradient 拼色块，占比从 0 累加，避免四舍五入留缝 */
    const a1 = pct.i1, a2 = a1 + pct.i2, a3 = a2 + pct.i3;
    const donut = 'conic-gradient(#d9303e 0% ' + a1 + '%, #ef8a24 ' + a1 + '% ' + a2 +
      '%, #f0b429 ' + a2 + '% ' + a3 + '%, #33b5c8 ' + a3 + '% 100%)';

    /* ---- 区域完成率（低的排前）＋ 区域责任信息栏共用一份 ----
       2026-12-17 用户裁定：区域责任信息栏改为**按点检项目（biz）分组**，只显示项目级汇总，
       不下钻到点位。areas（按库）仍保留——待办的「月检进度」与月报「分区域」用。
       bizAreas 由点位级现算：责任人取点位归属人并按点位数排序（方案 A：胶囊列出、每人带点位数）。 */
    const areas = active.map(function (a) {
      const p = a.should ? Math.round(a.done * 100 / a.should) : 0;
      return {
        key: a.key, owner: a.owner || '', hasOwner: !!a.owner,
        done: a.done, should: a.should, pct: p, over: a.over || 0,
        points: (a.points || []).length,
      };
    }).sort(function (x, y) { return x.pct - y.pct; });

    /* 按点检项目聚合：每个 biz 一行，只到项目级 */
    const bizMap = {};
    active.forEach(function (ar) {
      (ar.points || []).forEach(function (p) {
        if (p.disabled) return;
        const biz = p.biz || 'fire';
        if (!bizMap[biz]) bizMap[biz] = { biz: biz, n: 0, done: 0, should: 0, owners: {} };
        const b = bizMap[biz];
        b.n += 1;
        const o = String(p.owner || '').trim();
        const key = o || '';
        b.owners[key] = (b.owners[key] || 0) + 1;
      });
    });
    const bizAreas = Object.keys(bizMap).map(function (biz) {
      const b = bizMap[biz];
      /* 应检/已检按该 biz 覆盖到的库折算：库级 should/done 无法直接拆到 biz，
         故按「该 biz 在该库的点位数占该库总点位数」比例分摊，再四舍五入。
         分母为零的库不计。口径在页内 note 说明，不与点检台账口径相加。 */
      let should = 0, done = 0, libs = 0;
      active.forEach(function (ar) {
        const pts = (ar.points || []).filter(function (p) { return !p.disabled && (p.biz || 'fire') === biz; });
        if (!pts.length) return;
        libs += 1;
        const total = (ar.points || []).filter(function (p) { return !p.disabled; }).length || 1;
        const share = pts.length / total;
        should += Math.round((ar.should || 0) * share);
        done += Math.round((ar.done || 0) * share);
      });
      const pct = should ? Math.round(done * 100 / should) : 0;
      /* 责任人胶囊：点位数多的在前；未指派单列（显示「待指派」） */
      const owners = Object.keys(b.owners).map(function (name) {
        return { name: name, n: b.owners[name], unassigned: !name };
      }).sort(function (x, y) {
        if (x.unassigned !== y.unassigned) return x.unassigned ? 1 : -1;
        return y.n - x.n;
      });
      return {
        biz: biz, name: (tool.BIZ_NAMES && tool.BIZ_NAMES[biz]) || biz,
        n: b.n, should: should, done: done, pct: pct, libs: libs, owners: owners,
      };
    }).sort(function (x, y) { return y.n - x.n; });

    /* ---- 消防设施器材清单：按点位台账 cat 现数，不按图纸识别的那 14 类 ---- */
    const fac = {};
    let facTotal = 0;
    raw.areas.forEach(function (ar) {
      (ar.points || []).forEach(function (p) {
        if (p.disabled || (p.biz && p.biz !== 'fire')) return;
        const c = p.cat || '其他';
        fac[c] = (fac[c] || 0) + 1;
        facTotal++;
      });
    });
    const facList = [];
    FAC_ORDER.forEach(function (k) {
      if (fac[k]) facList.push({ n: k, v: fac[k], u: FAC_UNIT[k] || '处', cls: FAC_CLS[k] || 'plan' });
    });
    Object.keys(fac).forEach(function (k) {
      if (FAC_ORDER.indexOf(k) < 0) facList.push({ n: k, v: fac[k], u: '处', cls: 'plan' });
    });

    /* ---- 我的待办：只放负责人真能动手的三类事，每条带明细供弹层 ---- */
    /* ---- 我的待办 → 当日情况（2026-12-17 用户裁定）
       原实现混了三种口径（本月月检进度 / A 级终审 / 超期预警），标题叫待办但内容一半是本月的。
       改为只讲当日的四条：今日点检、应检未检、当日隐患、当日超期。
       本月口径移至「月报」页，两边不再打架。
       当日数据一律现算：点检按 checks.day，隐患按 hazards.reportAt（毫秒时间戳）。 */
    const todo = [];
    const todayStr = store.ymdDash();
    /* 当日点检：去重到点位（同一点位当日多次以最后一次为准） */
    const todaySeen = {};
    const todayChecks = (d.checks || []).filter(function (c) {
      if (!c || c.day !== todayStr) return false;
      if (!c.code) return false;
      todaySeen[c.code] = c;
      return true;
    });
    const todayDoneCodes = Object.keys(todaySeen);
    const todayLeft = Math.max(0, today.total - todayDoneCodes.length);
    /* 当日点检的人员与时刻（按时间排序，最多列 3 人） */
    const todayWho = [];
    todayChecks.forEach(function (c) {
      const nm = c.user || '';
      if (!nm) return;
      const hit = todayWho.filter(function (x) { return x.name === nm; })[0];
      if (hit) { hit.times.push(c.time || ''); }
      else { todayWho.push({ name: nm, times: [c.time || ''] }); }
    });
    todayWho.forEach(function (x) {
      x.times = x.times.filter(Boolean).sort();
      x.timeTxt = x.times.length ? x.times[0].slice(11, 16) : '';
    });
    /* 当日隐患：按 reportAt 落在当日算（reportAt 为毫秒时间戳） */
    const todayHazards = (d.hazards || []).filter(function (h) {
      if (!h || !h.reportAt) return false;
      const ms = typeof h.reportAt === 'object' && h.reportAt.$numberLong
        ? Number(h.reportAt.$numberLong) : Number(h.reportAt);
      if (!ms) return false;
      const dt = new Date(ms);
      return store.ymdDash(dt) === todayStr;
    });
    const todayHzA = todayHazards.filter(function (h) { return h.level === 'A'; }).length;

    todo.push({
      t: '今日点检已完成', sub: todayDoneCodes.length
        ? ('已完成 ' + todayDoneCodes.length + ' 处' + (todayLeft ? '，尚有 ' + todayLeft + ' 处未检' : '，全部完成'))
        : '今日暂有点检记录',
      tm: '今日', cls: todayDoneCodes.length ? 'ok' : 'info', act: '',
      kv: [
        { k: '已完成', v: todayDoneCodes.length + ' 处' },
        { k: '应检未检', v: todayLeft + ' 处' },
        { k: '点检人员', v: todayWho.length ? todayWho.map(function (x) {
          return x.name + (x.timeTxt ? ' ' + x.timeTxt : '');
        }).join('、') : '暂无' },
        { k: '口径', v: '按当日记录实算，与本月完成率分开' },
      ],
    });
    todo.push({
      t: '当日隐患上报', sub: todayHazards.length
        ? ('今日上报 ' + todayHazards.length + ' 单' + (todayHzA ? '，其中 A 级 ' + todayHzA + ' 单' : ''))
        : '今日暂无隐患上报',
      tm: '今日', cls: todayHzA ? 'red' : (todayHazards.length ? 'warn' : 'ok'), act: '',
      kv: [
        { k: '当日上报', v: todayHazards.length + ' 单' },
        { k: '其中 A 级', v: todayHzA + ' 单' },
        { k: '办理角色', v: 'A 级待园区负责人终审，B 级由域管理员销项' },
        { k: '口径', v: '按隐患单上报时刻落在当日计' },
      ],
    });
    todo.push({
      t: '当日超期点位', sub: over > 0 ? ('超期 ' + over + ' 处未点检') : '无超过检查周期未点检的点位',
      tm: '今日', cls: over > 0 ? 'red' : 'ok', act: '',
      kv: [
        { k: '超期', v: over + ' 处' },
        { k: '办理角色', v: '域管理员指派 → 网格员补检' },
        { k: '留痕要求', v: '补检记录带原始时间戳' },
        { k: '数据来源', v: '点位 last 与检查周期比对' },
      ],
    });

    /* ---- 超期与红线预警（隐患页）：有就报，没有就显正常，不留空壳 ---- */
    const warnList = [];
    if (over > 0) {
      warnList.push({ t: '超期点位 · ' + over + ' 处', sub: '超过检查周期未点检，需指派后补检', tm: '预警', cls: 'warn', chip: '超期', chipCls: 'warn' });
    } else {
      warnList.push({ t: '超期点位', sub: '全部点位在检查周期内', tm: '—', cls: 'ok', chip: '正常', chipCls: 'ok' });
    }
    if (first > 0) {
      warnList.push({ t: 'A 级隐患待验收 · ' + first + ' 单', sub: '重大风险，须负责人终审', tm: '红线', cls: 'red', chip: '红线', chipCls: 'red' });
    } else {
      warnList.push({ t: 'A 级隐患待验收', sub: '当前无 A 级待验收单据', tm: '—', cls: 'ok', chip: '正常', chipCls: 'ok' });
    }
    warnList.push({ t: '完成率口径', sub: '日检与月检不可合并统计', tm: '规则', cls: 'info', chip: '口径', chipCls: '' });

    /* ---- 闭环口径：0 单上报时闭环率不写 0%，改写「暂无」，否则会被读成全失败 ---- */
    const hzAll = d.hazards.length;
    const hzDone = d.hazards.filter(function (h) { return h.status === 'closed'; }).length;
    const rule = {
      rate: rate,
      closeText: hzAll ? (Math.round(hzDone * 100 / hzAll) + '%') : '暂无',
      closeSub: hzAll ? (hzDone + ' / ' + hzAll + ' 单') : '0 单上报',
      hzAll: hzAll,
    };

    /* ---- 隐患总览（隐患页）：只读全量，待终审置顶 ---- */
    const hzList = d.hazards.slice().map(function (h) {
      const selfBlock = h.level === 'A' && (h.user === me || h.owner === me);
      return {
        id: h.id, code: h.code, point: h.point || '', area: h.area || '',
        desc: h.desc || '', level: h.level, status: h.status,
        statusText: h.status === 'first' ? '待终审' : (h.status === 'wait' ? '待初审' : (h.status === 'back' ? '退回整改' : '已闭环')),
        reporter: h.user || '', owner: h.owner || '',
        levelText: h.level === 'A' ? 'A 级 · 初审＋终审' : 'B 级 · 可自改自复',
        firstBy: h.firstBy || '', verifiedBy: h.verifiedBy || '',
        canFinal: h.level === 'A' && h.status === 'first' && !selfBlock,
      };
    }).sort(function (a, b) {
      const rank = { first: 0, wait: 1, back: 2, closed: 3 };
      return rank[a.status] - rank[b.status];
    });

    /* ---- 事件区（月报）：按当月实算，应检/已检与完成率同源 ---- */
    const mon = store.ymdDash().slice(0, 7);
    const monthChecks = d.checks.filter(function (c) { return String(c.day || '').slice(0, 7) === mon; });
    const monthHz = d.hazards.filter(function (h) {
      const at = h.reportAt ? new Date(h.reportAt).toISOString().slice(0, 7) : '';
      return at === mon;
    });
    let sh = 0, dn = 0;
    active.forEach(function (a) { sh += a.should; dn += a.done; });
    const rp = {
      month: mon, should: sh, done: dn,
      scanMonth: monthChecks.filter(function (c) { return c.ok !== false; }).length,
      rate: rate, hz: monthHz.length,
      hzClosed: monthHz.filter(function (h) { return h.status === 'closed'; }).length,
      over: over,
      byArea: areas.map(function (a) { return { key: a.key, done: a.done, should: a.should, pct: a.pct }; }),
    };

    /* ---- 我的（人员名册） ----
       2026-12-17 用户裁定：不显示各人「负责多少点位、负责哪些库」这类分工明细——
       分工明细已在总览「区域责任信息栏」按点检项目汇总，不重复。
       名册列表本身保留（「改」「停用」按钮挂在每行上，列表删了动作就没有落点）。 */
    const people = store.ACCOUNTS.map(function (a) {
      return { name: a.name, title: a.title, role: a.role };
    });

    /* ---- 企业概况：工商六项 + 园区三句，全部静态事实，取 store.CORP ---- */
    const corp = store.CORP || {};
    const prof = store.PARK_PROFILE || {};
    /* 0.4.7.22：园区简称取权威源（store.PARKS），页面不硬写园区名 */
    const parkShort = (store.currentPark() || {}).short || '';
    const moduleConfig = this.data.moduleConfig;
    const domainModules = Object.keys(moduleCatalog.modules).map(function (id) {
      const def = moduleCatalog.modules[id];
      return { id: id, name: def.name, enabled: parkModuleConfig.moduleEnabled(moduleConfig, id) };
    });
    const campus = [
      (prof.land || '') + '｜' + (prof.built || '') + '｜' + (prof.warehouse || '') + '＋多座钢结构露天货棚｜总投资近 1.5 亿元',
      corp.road || '',
    ];

    this.setData({
      navItems: ui.nav(this.data.tab),
      clock: now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) + ' 周' + WK[now.getDay()] + ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes()),
      roleText: store.displayTitle(d, d.role, me),
      corp: corp, campus: campus, parkShort: parkShort, domainModules: domainModules,
      kpi: kpi, mix: mix, pct: pct, donut: donut, todo: todo,
      facList: facList, facTotal: facTotal,
      areas: areas, bizAreas: bizAreas,
      warnList: store.policy.flags.inspect ? warnList : warnList.filter(w => w.t.startsWith('A 级')), rule: rule,
      hzList: hzList, rp: rp, people: people,
      /* 2026-12-22：名册维护仅园区负责人可见；域管理员只按名册指派，看不到增删改入口 */
      rosterManageOn: d.role === store.ROLE.LEADER && rosterService.on(),
    });
    /* 开关打开时改用云端权威名册刷新（异步，失败保留本地只读视图） */
    if (rosterService.on()) this.refreshRoster();
  },

  /* 企业概况折叠：节省首屏高度，默认展开 */
  loadModuleConfig: function () {
    const that = this;
    rosterService.moduleConfig().then(function (r) {
      if (!r || !r.ok || !r.config) { that.setData({ moduleConfig: null, moduleConfigInitialized: false }); that.render(); return; }
      that.setData({ moduleConfig: r.config, moduleConfigInitialized: r.initialized !== false });
      that.render();
    }).catch(function () { that.setData({ moduleConfig: null, moduleConfigInitialized: false }); that.render(); });
  },
  onModuleToggle: function (e) {
    const moduleId = String(e.currentTarget.dataset.module || '');
    const enabled = !!e.detail.value;
    const that = this;
    rosterService.setModule(moduleId, enabled, this.data.moduleConfig && this.data.moduleConfig.configVersion).then(function (r) {
      if (!r || !r.ok || !r.config) { ui.toast(that, (r && r.error) || '\u6a21\u5757\u6388\u6743\u4fdd\u5b58\u5931\u8d25'); that.loadModuleConfig(); return; }
      that.setData({ moduleConfig: r.config, moduleConfigInitialized: true });
      that.render();
      ui.toast(that, enabled ? '\u6a21\u5757\u5df2\u6388\u6743' : '\u6a21\u5757\u5df2\u505c\u7528');
    }).catch(function () { ui.toast(that, '\u6a21\u5757\u6388\u6743\u4fdd\u5b58\u5931\u8d25'); });
  },
  toggleAbout: function () { this.setData({ aboutOpen: !this.data.aboutOpen }); },
  toggleDashboard: function () { this.setData({ dashboardOpen: !this.data.dashboardOpen }); },
  /* 一张图加载失败：不白屏，给可读的兜底文案与重试入口 */
  onMapErr: function () { this.setData({ mapErr: true }); },
  retryMap: function () { this.setData({ mapErr: false }); },
  /* 放大看图：走预览，双指可缩放 */
  zoomMap: function () {
    if (this.data.mapErr || !this.data.mapUrl) return;
    wx.previewImage({ urls: [this.data.mapUrl], current: this.data.mapUrl });
  },

  /* 模块卡弹层：子功能清单 + 与 0.4.x 的关系，只读展示，不跳未开放页 */
  openMod: function (e) {
    const i = Number(e.currentTarget.dataset.i);
    const m = this.data.modules[i];
    if (!m) return;
    if (i === 0) {
      this.setData({ tab: 'enterprise', navItems: ui.nav('enterprise') });
      return;
    }
    this.setData({
      sheetOn: true,
      sheetT: m.n,
      sheetS: '方案 A · 状态：' + m.st,
      sheetItems: m.items,
      sheetKv: [],
      sheetNote: m.note,
    });
  },
  /* 待办弹层：状态 / 办理角色 / 留痕要求 */
  openTodo: function (e) {
    const i = Number(e.currentTarget.dataset.i);
    const t = this.data.todo[i];
    if (!t) return;
    this.setData({
      sheetOn: true, sheetT: t.t, sheetS: '待办明细',
      sheetItems: [], sheetKv: t.kv || [], sheetNote: '',
    });
  },
  closeSheet: function () { this.setData({ sheetOn: false }); },

  /* ---------- 人员名单模块（B05）：以下方法仅在 roster-config.SELF_MANAGE 打开时由 UI 触发 ---------- */
  /* 云端名册刷新：仅展示在册人员；停用人员不再手机端显示，历史记录只保存在云端。
     失败保留本地只读视图。 */
  refreshRoster: function () {
    const that = this;
    rosterService.list().then(function (r) {
      if (!r.ok || !r.people) return;
      const people = r.people.filter(function (a) { return a.active !== false; }).map(function (a) {
        return {
          name: a.name, title: a.title, role: a.role, phone: a.phone || '',
          visibleModules: a.visibleModules || [],
          points: '—', areas: '在册', active: true,
        };
      });
      that.setData({ people: people });
    });
  },
  /* 打开名册表单：无 name=新增；带 name=编辑（预填该人当前值） */
  openRosterForm: function (e) {
    const d = e && e.currentTarget && e.currentTarget.dataset ? e.currentTarget.dataset : {};
    const caps = rosterConfig.CAPABILITY;
    const roles = caps.map(function (c) { return c.role; });
    const labels = caps.map(function (c) { return c.label + '（' + c.role + '）'; });
    const people = this.data.people || [];
    let target = null;
    if (d.name) people.forEach(function (p) { if (p.name === d.name) target = p; });
    const role = target ? target.role : roles[2];
    let idx = roles.indexOf(role);
    if (idx < 0) idx = 2;
    this.setData({
      rosterFormOn: true,
      formEditing: !!target,
      formName: target ? target.name : '',
      formTitle: target ? target.title : '',
      formPhone: target ? (target.phone || '') : '',
      formRoleIdx: idx,
      formRoles: roles,
      formRoleLabels: labels,
      formActive: target ? (target.active !== false) : true,
      formNameLocked: !!target,
    });
  },
  closeRosterForm: function () { this.setData({ rosterFormOn: false }); },
  onFormName: function (e) { this.setData({ formName: e.detail.value }); },
  onFormTitle: function (e) { this.setData({ formTitle: e.detail.value }); },
  onFormPhone: function (e) { this.setData({ formPhone: e.detail.value }); },
  onFormRole: function (e) { this.setData({ formRoleIdx: Number(e.detail.value) }); },
  onFormActive: function (e) { this.setData({ formActive: !!e.detail.value }); },
  /* 保存：新增走 add，编辑走 update（姓名不可改，作为定位键） */
  saveRosterForm: function () {
    const that = this;
    const f = this.data;
    if (!f.formEditing && !/^1\d{10}$/.test(String(f.formPhone || '').trim())) {
      ui.toast(that, '新增人员须填写 11 位手机号');
      return;
    }
    const role = (f.formRoles || [])[f.formRoleIdx] || '';
    const fields = {
      name: f.formName, title: f.formTitle, phone: f.formPhone,
      role: role,
      /* 2026-12-17：界面已取消可见模块勾选（与业务模块重复），故不再提交该字段。
         留空数组语义为「不限制」，与现状（云端 11 人该字段皆为 null）一致。 */
      visibleModules: [],
    };
    const p = f.formEditing
      ? rosterService.update(Object.assign({ active: f.formActive }, fields))
      : rosterService.add(fields);
    p.then(function (r) {
      if (!r || r.skipped) return;
      if (r.ok) {
        that.setData({ rosterFormOn: false });
        ui.toast(that, f.formEditing ? '已保存' : '已新增人员');
        that.refreshRoster();
      } else {
        ui.toast(that, r.error || '操作失败');
      }
    });
  },
  /* 快捷停用：不删除 records；停用后手机端名册不再显示，历史记录只保存在云端 */
  togglePerson: function (e) {
    const d = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const that = this;
    const doUpdate = function () {
      rosterService.update({ name: d.name, active: d.active === true ? false : true }).then(function (r) {
        if (!r || r.skipped) return;
        if (r.ok) { ui.toast(that, d.active ? '已停用' : '已启用'); that.refreshRoster(); }
        else ui.toast(that, r.error || '操作失败');
      });
    };
    if (d.active === true) {
      wx.showModal({
        title: '确认停用',
        content: '停用后「' + d.name + '」将从手机端名册与指派名单中消失，历史记录只保存在云端；如需恢复请联系管理员在云端启用。',
        confirmText: '停用',
        success: function (res) { if (res.confirm) doUpdate(); },
      });
      return;
    }
    doUpdate();
  },

  switchTab: function (e) {
    const t = String(e.currentTarget.dataset.t || 'park');
    if (!store.policy.nav(t)) return;
    this.setData({ tab: t, navItems: ui.nav(t) });
  },
  goHz: function (e) {
    const id = String(e.currentTarget.dataset.id || '');
    wx.navigateTo({ url: '/pages/verify/verify' + (id ? '?id=' + id : '') });
  },
  /* 点检台账（0.4.7.9）：园区负责人只读查证，入口挂在月报区 */
  goLedger: function () { wx.navigateTo({ url: '/pages/ledger/ledger?range=month' }); },
  goNav: ui.goNav,
});
