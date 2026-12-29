const store = require('../../utils/store.js');
const parkModuleConfig = require('../../utils/park-module-config.js');
const moduleCatalog = require('../../utils/module-catalog.js');
const ui = require('../../utils/ui.js');
const cloudsync = require('../../utils/cloud-sync.js');
const rosterService = require('../../utils/roster-service.js');

/* 消防一张图地址（2026-12-04 上云，主包不再含 225K 原图）。
   与 pages/park/park.js 的 MAP_URL 同一份地址，两处改动须同步。 */
const MAP_URL = 'https://park-patrol-dev-d9f7nsc39e998f0e.storage.tcloudbase.com/park/map/caidian_fire_map_0.jpg';

// 颜色语义规则（2026-11-30 起）：红色只用于 A 级风险与超期预警（角标层级，见下方 badge 逻辑），
// 类别/功能图标一律中性色或品牌绿——红底「消防器材」改为品牌绿，统计入口的红色也改为中性蓝。
const GR = 'linear-gradient(135deg,#2ecb7a,#0f9f5a)';
const GR_GRAY = 'linear-gradient(135deg,#b9c2d0,#98a3b3)';

// 业务入口：open=false 表示该类别的点位台账尚未导入，点击只提示「待开放」，
// 不再统一跳转到消防器材指派页造成假入口。
// 0.4.6：tpl 指向「模板预览」页的五类——检查项模板已入库、点位尚未导入，
// 点进去只读看清单，角标由「待开放」改为「模板」；没有 tpl 的才是真空壳（应急预案）。
const GRID9 = [
  { key: 'b01', ch: '消', text: 'B01 消防点检', cyc: '检查', color: GR, url: '/pages/assign/assign?cat=fire', open: true, moduleId: 'B01' },
  { key: 'b02', ch: '安', text: 'B02 安全检查', cyc: '5 项', color: GR, url: '', open: true, moduleId: 'B02' },
  /* 2026-12-28 启动 B03：特种设备检查及检查内容转入本模块，由待建设转为启用态 */
  { key: 'b03', ch: '设', text: 'B03 设备管理', cyc: '台账', color: GR, url: '', open: true, moduleId: 'B03' },
  { key: 'b04', ch: '隐', text: 'B04 隐患管理', cyc: '闭环', color: GR, url: '/pages/verify/verify', open: true, moduleId: 'B04' },
  { key: 'hazop', ch: '危', text: '危险作业', cyc: '现场', color: GR, url: '/pages/hazop/hazop', open: true },
  { key: 'train', ch: '训', text: '安全培训', cyc: '现场', color: GR, url: '/pages/briefing/briefing', open: true },
  { key: 'plan', ch: '预', text: '应急预案', cyc: '', color: GR_GRAY, url: '', open: false },
  { key: 'report', ch: '报', text: '巡检日报', cyc: '', color: GR, url: '/pages/flow/flow', open: true },
  { key: 'member', ch: '点', text: '点位台账', cyc: '', color: GR, url: '/pages/points/points', open: true },
];

const GRID5 = [
  { key: 'task', ch: '任', text: '我的任务', color: '#2f7de1', url: '/pages/tasks/tasks' },
  { key: 'msg',  ch: '知', text: '消息通知', color: '#8b5cf6', url: '/pages/message/message' },
  { key: 'rec',  ch: '录', text: '我的记录', color: '#f59e0b', url: '/pages/mine/mine' },
  { key: 'mgr',  ch: '管', text: '管理功能', color: '#2f7de1', url: '/pages/assign/assign' },
  { key: 'stat', ch: '计', text: '查询统计', color: '#2f7de1', url: '/pages/stats/stats' },
];

Page({
  data: {
    mod: store.policy.flags,
    navItems: [], statusH: 20, version: '', baseVersion: '',
    grid9: [], grid5: [], adminAux: [], adminModules: [], moduleConfig: null, visibleModuleIds: [], activeAdminModuleId: '', user: '', roleText: '',
    assigned: 0, total: 0, un: 0, wait: 0, ratio: '',
    barTitle: '', deadline: '', toastText: '',
    /* 身份条（0.4.2）：idState = loading | ok | offline | guest */
    idState: 'loading', idName: '', idRole: '未登记',
    /* 企业概况默认折叠、消防一张图放大弹层默认关闭（与模拟稿一致） */
    aboutOpen: false, mapZoom: false,
    /* 0.4.7.27（2026-12-17 用户「主页展开」）：消防一张图默认折叠，点标题展开。
       底图＋图例占掉大半屏，首屏应先给身份条、任务与入口；一张图属"需要时再看"的参考。 */
    mapOpen: false,
    /* 0.4.7.22：企业概况与园区名取权威源，不在 wxml 里硬写 */
    corp: {}, parkShort: '',
    /* 消防一张图（2026-12-04 上云）：不再打进主包，走云存储 CDN；加载失败给兜底 */
    mapUrl: MAP_URL, mapErr: false,
  },
  onLoad: function () {
    let sh = 20;
    try { sh = wx.getSystemInfoSync().statusBarHeight || 20; } catch (e) { sh = 20; }
    this.setData({
      statusH: sh, version: store.VERSION, baseVersion: store.BASE_VERSION,
      deadline: store.monthEnd(),
    });
  },
  onShow: function () {
    ui.setPage(this);
    const d = store.load();
    /* 0.4.2：身份是异步核验的，若首屏先到、身份后到，核验完成时让本页重算一次
       （否则网格员冷启动会停在首页、访客会把「未登记」看成本次会话的最终状态）。 */
    const appPre = getApp();
    if (appPre && appPre.globalData && !appPre.globalData.idReady) {
      const that0 = this;
      appPre.globalData.onIdReady = function () { that0.onShow(); };
    }
    /* 园区负责人（0.4.4）：首页是域管理员那套派工台，负责人不进这里，直落园区综合 */
    if (d.role === store.ROLE.LEADER) {
      wx.reLaunch({ url: '/pages/park/park' });
      return;
    }
    /* 网格员不需要首页：扫了小程序码就直接进该点位的点检页，否则进消息页 */
    if (d.role === store.ROLE.WORKER) {
      const app = getApp();
      const entry = (app && app.globalData && app.globalData.entryCode) || '';
      if (entry && store.policy.flags.scan) {
        app.globalData.entryCode = '';
        wx.reLaunch({ url: '/pages/check/check?code=' + entry });
        return;
      }
      /* 2026-12-19：网格员无码进入先落点检扫码页（原落消息页）；扫码码进入仍直达 check 页 */
      wx.reLaunch({ url: '/pages/tasks/tasks' });
      return;
    }
    /* 0.4.3（用户 2026-12-04 裁定）：访客扫码只给登录页——可以登记，也可以不登记只上报这处隐患；
       不允许停在首页东点西点，更不允许点检。 */
    if (store.isGuest(d)) {
      const appG = getApp();
      const entryG = (appG && appG.globalData && appG.globalData.entryCode) || '';
      if (entryG) {
        appG.globalData.entryCode = '';
        wx.reLaunch({ url: '/pages/register/register?code=' + entryG });
        return;
      }
    }

    /* 首次使用引导（方式二，2026-12-03 用户裁定）：未登记用户弹窗引导至身份登记页。
       本次会话只弹一次；取消后下次冷启动仍未登记会再次提醒，登记一次永久生效。 */
    const appx = getApp();
    let prof = null;
    try { prof = wx.getStorageSync('myProfile') || null; } catch (e) { prof = null; }
    if ((!prof || !prof.openid) && !(appx && appx.globalData && appx.globalData.regPrompted)) {
      if (appx && appx.globalData) appx.globalData.regPrompted = true;
      wx.showModal({
        title: '首次使用',
        content: '请先完成身份登记（姓名＋手机号），登记后由管理员为您指派巡检区域。',
        confirmText: '去登记',
        cancelText: '稍后',
        success: function (r) {
          if (r.confirm) wx.navigateTo({ url: '/pages/register/register' });
        },
      });
    }

    this.renderHome();
    this.loadModuleConfig();
    /* 0.4.7.11 补同步触发点：首屏先出本机快照，再拉一轮云端增量并补渲染，
       否则首页「未分配 / 超期未检 / 待处理」角标会一直停在上次冷启动的时点。 */
    this.pullThenRefresh();
  },

  /* 0.4.7.11：首页主渲染抽成方法，onShow 首屏与「拉完增量」后共用同一段口径。
     原先整段内联在 onShow 里，拉完无法直接重入（onShow 含角色路由，重入会再跳一次）。
     弹窗引导留在 onShow，保证一次会话只弹一次。 */
  renderHome: function () {
    const d = ui.moduleView();
    const manager = d.role === store.ROLE.ADMIN;
    const policy = store.policy;
    const sum = store.unassigned(d);
    /* 身份条（0.4.2）：数据层身份为准；未登记即为访客，入口动作统一拦截 */
    const appx = getApp();
    const idS = (appx && appx.globalData && appx.globalData.idState) || 'loading';
    const guest = store.isGuest(d);
    const idState = guest ? 'guest' : (idS === 'loading' ? 'loading' : idS);
    const wait = store.hazardWait(d);
    /* 角标分级规则：红色角标只用于「超期未检」「A 级隐患待复核」两类高风险信号；
       「未分配」是管理欠账不是风险，一律灰色；「待处理」（B 级或已整改回队列）也是常规事务，灰色。 */
    const fireData = Object.assign({}, d, {
      areas: policy.areaView(d.areas, store.recalc, p => !p.biz || p.biz === 'fire')
    });
    const fireSum = store.unassigned(fireData);
    const over = store.overdueCount(fireData);
    const aWait = d.hazards.filter(function (h) { return h.level === 'A' && h.status === 'wait'; }).length;
    const today = store.todayStat(d);
    const cfg = this.data.moduleConfig || parkModuleConfig.getParkConfig(store.CURRENT_PARK_ID);
    const granted = this.data.moduleConfig ? this.data.visibleModuleIds : ((d.identity && Array.isArray(d.identity.visibleModules)) ? d.identity.visibleModules : []);
    const adminModules = Object.keys(moduleCatalog.modules).filter(id => !manager || granted.indexOf(id) >= 0).map(function (id) {
      const def = moduleCatalog.modules[id];
      return { id: id, name: def.name, enabled: parkModuleConfig.moduleEnabled(cfg, id), items: parkModuleConfig.moduleItems(cfg, id) };
    });
    const g9 = GRID9.filter(x => x.moduleId || policy.enabled(x.key)).map(function (x) {
      let badge = '', bred = false;
      if (x.key === 'b01') { if (over) { badge = over + ' 处超期未检'; bred = true; } else if (fireSum.un) badge = fireSum.un + ' 未分配'; }
      if (x.key === 'b04') { if (aWait) { badge = aWait + ' A级待复核'; bred = true; } else if (wait) badge = wait + ' 待处理'; }
      const configuredItems = x.moduleId && cfg ? parkModuleConfig.configuredItems(cfg, x.moduleId) : [];
      if (x.key === 'b02' || x.key === 'b03') badge = configuredItems.length + ' 项';
      if (x.key === 'plan') badge = '待开放';
      if (!x.open && x.key !== 'b03' && x.key !== 'plan') { badge = x.tpl ? '模板' : '待开放'; bred = false; }
      const configured = x.moduleId ? parkModuleConfig.moduleEnabled(cfg, x.moduleId) : true;
      const moduleMeta = x.moduleId ? adminModules.filter(m => m.id === x.moduleId)[0] : null;
      return {
        key:x.key, ch:x.ch, text:x.text, cyc:x.cyc, color:x.color, url:x.url,
        badge:badge, bred:bred, open:x.open, tpl:x.tpl || '', moduleId:x.moduleId || '',
        configured:configured, dis:guest, authorized:!manager || granted.indexOf(x.moduleId) >= 0,
        businessCount:moduleMeta ? moduleMeta.items.length : 0
      };
    });

    this.setData({
      navItems: ui.nav('index'),
      grid9: g9, grid5: GRID5.filter(x => policy.enabled(x.key) && (x.key !== 'mgr' || manager)),
      adminModules: adminModules,
      activeAdminModuleId: this.data.activeAdminModuleId && adminModules.some(x => x.id === this.data.activeAdminModuleId) ? this.data.activeAdminModuleId : '',
      adminAux: g9.filter(x => !x.moduleId),
      moduleConfigError: manager && !this.data.moduleConfig,
      manager, enabledCount: parkModuleConfig.enabledModules(cfg).length,
      version: store.VERSION, baseVersion: store.BASE_VERSION,
      user: d.currentUser,
      roleText: store.displayTitle(d, d.role, d.currentUser),
      idState: idState,
      idName: (d.identity && d.identity.name) || d.currentUser || '',
      idRole: store.displayTitle(d, d.role, d.currentUser),
      ratio: sum.assigned + '/' + sum.total,
      assigned: sum.assigned, total: sum.total, un: sum.un, wait: wait,
      todayLeft: today.left, todayDone: today.done, todayTotal: today.total,
      barTitle: sum.un ? '本月责任分配还没完成' : '本月责任分配已完成',
      deadline: store.monthEnd(),
      /* 0.4.7.22：企业概况与园区名改为取权威源（store.CORP / store.PARKS），页面不再硬写园区名 */
      corp: store.CORP || {},
      parkShort: (store.currentPark() || {}).short || '',
    });
  },

  /* 拉完增量再渲染一次；FRESH（30 秒内已拉）/ SANDBOX（演示模式）/ 有网络失败 时不动页面 */
  pullThenRefresh: function () {
    const that = this;
    cloudsync.pullAll().then(function (r) {
      if (!r || r.skipped || r.net) return;
      that.renderHome();
    }).catch(function () { /* 拉取失败保留本机快照，不打断页面 */ });
  },
  loadModuleConfig: function () {
    const that = this;
    rosterService.moduleConfig().then(function (r) {
      if (!r || !r.ok || !r.config) {
        that.setData({ moduleConfig: null, visibleModuleIds: [] });
        that.renderHome();
        return;
      }
      that.setData({ moduleConfig: r.config, visibleModuleIds: r.visibleModules || [] });
      that.renderHome();
    }).catch(function () { that.setData({ moduleConfig: null, visibleModuleIds: [] }); that.renderHome(); });
  },
  go: function (e) {
    const url = e.currentTarget.dataset.url;
    const open = e.currentTarget.dataset.open;
    const tpl = e.currentTarget.dataset.tpl || '';
    const text = e.currentTarget.dataset.text || '该功能';
    /* 0.4.2：未登记不得进入任何业务功能（用户裁定：只可浏览，不能点检不能管理） */
    if (store.isGuest(store.load())) {
      this.askRegister();
      return;
    }
    /* 0.4.6：模板已入库但点位未导入的五类——进只读预览，不再只弹「待开放」 */
    const key = e.currentTarget.dataset.key;
    const moduleId = e.currentTarget.dataset.module || '';
    const cfg = this.data.moduleConfig || parkModuleConfig.getParkConfig(store.CURRENT_PARK_ID);
    if (moduleId && store.load().role === store.ROLE.ADMIN && !this.data.moduleConfig) { ui.toast(this, '模块配置暂不可用，请联网重试'); return; }
    if (moduleId && !parkModuleConfig.moduleEnabled(cfg, moduleId)) {
      if (store.load().role === store.ROLE.ADMIN && key && key.slice(0, 1) === 'b') { ui.toast(this, '该模块未在本园区授权'); return; }
      ui.toast(this, '该模块尚未在本园区启用');
      return;
    }
    if (key.slice(0, 1) === 'b' && key.length === 3) {
      /* 0.4.7.39：域管理员点 B01/B02 进「检查项目」独立页（只列项目名，点进指派页）；
         0.4.7.46 修复：B04 对域管理员直接进验收页——此前先落 openAdminModule 展开面板，
         授权名单为空时静默返回，真机表现为「按下去打不开」。
         2026-12-28 启动 B03：B03 与 B02 同口径，管理员进 catalog?module=B03，其余角色弹业务项。 */
      if (store.load().role === store.ROLE.ADMIN && (key === 'b01' || key === 'b02' || key === 'b03')) {
        wx.navigateTo({ url: '/pages/catalog/catalog?module=' + (key === 'b01' ? 'B01' : (key === 'b02' ? 'B02' : 'B03')) });
        return;
      }
      if (key === 'b04') { wx.navigateTo({ url: '/pages/verify/verify' }); return; }
      if (store.load().role === store.ROLE.ADMIN) { this.openAdminModule({ currentTarget: { dataset: { module: moduleId } } }); return; }
      if (key === 'b01') { wx.navigateTo({ url: '/pages/assign/assign?cat=fire' }); return; }
      if (key === 'b02' || key === 'b03') {
        const config = this.data.moduleConfig || parkModuleConfig.getParkConfig(store.CURRENT_PARK_ID);
        const items = parkModuleConfig.configuredItems(config, key.toUpperCase()).filter(item => item.entryKey);
        if (!items.length) { ui.toast(this, '本园区尚未启用' + (key === 'b02' ? '安全检查' : '设备管理') + '业务项'); return; }
        wx.showActionSheet({
          itemList: items.map(x => x.name),
          success: res => {
            const item = items[res.tapIndex];
            if (item) wx.navigateTo({ url: '/pages/tpl/tpl?cat=' + item.entryKey });
          }
        });
        return;
      }
    }
    if (!store.policy.enabled(key)) return;
    if (key === 'mgr') {
      if (store.load().role !== store.ROLE.ADMIN) return;
      wx.navigateTo({ url });
      return;
    }
    if (!open && tpl) {
      wx.navigateTo({ url: '/pages/tpl/tpl?cat=' + tpl });
      return;
    }
    if (!open || !url) {
      ui.toast(this, '「' + text + '」点位台账尚未导入，功能待开放');
      return;
    }
    wx.navigateTo({ url: url });
  },
  openAdminModule: function (e) {
    const moduleId = String(e.currentTarget.dataset.module || '');
    const module = this.data.adminModules.filter(x => x.id === moduleId)[0];
    if (!module) return;
    if (!module.enabled) { ui.toast(this, '该模块未在本园区授权'); return; }
    this.setData({ activeAdminModuleId: this.data.activeAdminModuleId === moduleId ? '' : moduleId });
  },
  goModuleItem: function (e) {
    const moduleId = e.currentTarget.dataset.module;
    const itemId = e.currentTarget.dataset.item;
    const config = this.data.moduleConfig || parkModuleConfig.getParkConfig(store.CURRENT_PARK_ID);
    if (store.load().role === store.ROLE.ADMIN && !this.data.moduleConfig) { ui.toast(this, '模块配置暂不可用，请联网重试'); return; }
    const item = parkModuleConfig.moduleItems(config, moduleId).filter(x => x.id === itemId)[0];
    if (!item) { ui.toast(this, '该业务项暂未配置'); return; }
    if (item.entryKey === 'fire') { wx.navigateTo({ url: '/pages/assign/assign?cat=fire' }); return; }
    if (item.entryKey === 'verify') { wx.navigateTo({ url: '/pages/verify/verify' }); return; }
    if (item.entryKey) { wx.navigateTo({ url: '/pages/tpl/tpl?cat=' + item.entryKey }); return; }
    ui.toast(this, item.status === 'planned' ? '该业务项待建设' : '该业务项暂未配置入口');
  },
  /* 身份条点击：未登记→登记页；离线→重试核验；已核验→可重新登记 */
  goIdentity: function () {
    const app = getApp();
    const st = (app && app.globalData && app.globalData.idState) || '';
    if (st === 'offline') {
      const that = this;
      ui.toast(this, '正在重新核验身份…');
      if (app && app.syncIdentity) app.syncIdentity(function () { that.onShow(); });
      return;
    }
    wx.navigateTo({ url: '/pages/register/register' });
  },
  askRegister: function () {
    wx.showModal({
      title: '请先完成身份登记',
      content: '本小程序仅限园区在册人员使用。登记姓名与手机号（约一分钟）后，由管理员指派区域，即可点检与验收。',
      confirmText: '去登记',
      cancelText: '稍后',
      success: function (r) {
        if (r.confirm) wx.navigateTo({ url: '/pages/register/register' });
      },
    });
  },
  /* 企业概况折叠开关 */
  toggleAbout: function () {
    this.setData({ aboutOpen: !this.data.aboutOpen });
  },
  /* 消防一张图折叠开关（0.4.7.27 用户「主页展开」） */
  toggleMap: function () {
    this.setData({ mapOpen: !this.data.mapOpen });
  },
  /* 消防一张图放大/关闭 */
  openMap: function () {
    this.setData({ mapZoom: true });
  },
  /* 一张图加载失败：换成可点的兜底条；再点一次即重试 */
  onMapErr: function () {
    this.setData({ mapErr: !this.data.mapErr, mapZoom: false });
  },
  closeMap: function () {
    this.setData({ mapZoom: false });
  },
  noop: function () {},
  /* 身份区「点检记录」入口：用 navigateTo 保留首页在页面栈，
     ledger.js 的 back 走 wx.navigateBack 才能回到首页（goNav 的 redirectTo 会兜底到 stats）。 */
  goLedgerEntry: function () {
    wx.navigateTo({ url: '/pages/ledger/ledger' });
  },
  goNav: ui.goNav,
});
