const store = require('./utils/store.js');

/* 云开发环境 ID（Environment ID）。留空时整段初始化自动跳过，不影响本地存储模式。
   开通云开发后把形如 'park-patrol-dev-9gxxxxxx' 的值填进下面引号即可，不需要改别处。 */
const CLOUD_ENV = 'park-patrol-dev-d9f7nsc39e998f0e';

App({
  globalData: {
    appName: '园区巡查',
    version: store.VERSION,
    baseVersion: store.BASE_VERSION,
    entryCode: '',   // 扫小程序码进来时待打开的点位编码，由首页转交
    /* 0.4.5：开发者本会话只被送往「层级选择」一次。
       否则从层级选择页返回首页（选「开发者」档或退出演示后 role 仍是 DEV）会被再次弹回去，出不来。 */
    devJumped: false,
    regAsked: false, // 首用引导本会话只弹一次（方式二，2026-12-03 裁定）
    /* 身份状态（0.4.2 新增）：loading 核验中 / ok 云端已核验 / offline 用本机上次核验 / guest 未登记 */
    idState: 'loading',
    idReady: false,
  },
  /* 身份同步（0.4.2，2026-12-04 用户裁定「让小程序真正认人」）
     ① 先用本机上次核验的画像落地一次，避免首屏出现空身份闪烁；
     ② 再向 whoami 云函数核验，成功则以云端为准（角色由服务端判定，客户端改不了）；
     ③ 云端明确说「没登记」或「不在册」→ 降为访客；
     ④ 网络失败或云函数异常 → 保留本机画像继续用（用户裁定：离线沿用上次核验）。 */
  syncIdentity: function (cb) {
    const that = this;
    let prof = null;
    try { prof = wx.getStorageSync('myProfile') || null; } catch (e) { prof = null; }

    function finish(state, payload) {
      const dd = store.applyIdentity(store.load(), payload);
      that.globalData.idState = state;
      that.globalData.idReady = true;
      if (typeof that.globalData.onIdReady === 'function') {
        const f = that.globalData.onIdReady;
        that.globalData.onIdReady = null;
        try { f(state); } catch (e) { /* 页面已销毁则忽略 */ }
      }
      /* 网格员扫码进来的：身份落地后才把他送到点检页（页面栈此时已建好才跳） */
      if (dd.role === store.ROLE.WORKER && that.globalData.entryCode) {
        const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
        if (pages.length) {
          const code = that.globalData.entryCode;
          that.globalData.entryCode = '';
          wx.reLaunch({ url: '/pages/check/check?code=' + code });
        }
      }
      if (typeof cb === 'function') cb(state);
    }

    if (prof && prof.openid && prof.name && (prof.role || store.roleOf(prof.name))) {
      /* 0.4.7.16：离线首屏优先用上次 whoami 缓存里的 role，不再拿本地 ACCOUNTS 覆盖云端角色。
         否则刘伟云端已改 admin，本机仍先按 ACCOUNTS 的 dev 落身份，首页立刻跳演示层级页。 */
      const LEGAL = [store.ROLE.ADMIN, store.ROLE.LEADER, store.ROLE.WORKER, store.ROLE.DEV];
      const cachedRole = LEGAL.indexOf(prof.role) >= 0 ? prof.role : store.roleOf(prof.name);
      finish('offline', {
        name: prof.name,
        role: cachedRole,
        title: prof.title || '',
        verified: false,
        source: 'cache',
        at: prof.atText || prof.at || '',
        visibleModules: Array.isArray(prof.visibleModules) ? prof.visibleModules : [],
      });
    } else {
      finish('guest', null);
    }

    if (!wx.cloud || !wx.cloud.callFunction) return;

    wx.cloud.callFunction({
      name: 'whoami',
      success: function (r) {
        const x = (r && r.result) || {};
        if (x.ok === false && x.error) return;          // 查询异常 → 保持本机画像
        if (!x.registered || !x.role) {                  // 未登记，或登记过但已不在册
          try { wx.removeStorageSync('myProfile'); } catch (e) { /* 忽略 */ }
          finish('guest', null);
          return;
        }
        const profile = {
          name: x.name, phone: x.phone, phoneMasked: x.phoneMasked || '',
          role: x.role, title: x.title, openid: x.openid,
          at: x.at || new Date().toISOString(),
          atText: String(x.regAt || x.at || '').slice(0, 16).replace('T', ' '),
          visibleModules: Array.isArray(x.visibleModules) ? x.visibleModules : [],
        };
        try { wx.setStorageSync('myProfile', profile); } catch (e) { /* 忽略 */ }
        finish('ok', {
          name: x.name, role: x.role, title: x.title,
          verified: true, source: 'cloud', at: profile.atText, visibleModules: profile.visibleModules,
        });
      },
    });
  },
  /* whoami 返回岗位状态与模块授权；页面无需再次遍历名册。 */
  /* whoami returns role, status and module scope so pages do not fetch the roster again. */
  captureEntry: function (opts) {
    const q = (opts && opts.query) || {};
    let code = String(q.code || '').trim();
    if (!code && q.q) {
      try {
        const m = decodeURIComponent(q.q).match(/[?&]code=([^&#]+)/);
        if (m) code = decodeURIComponent(m[1]);
      } catch (e) { code = ''; }
    }
    if (!code) return;
    const d = store.load();
    /* 0.4.2：此处不再按角色拦截。冷启动时身份尚未核验完（默认访客），若在此按角色判断，
       网格员扫码进入的那一次会被丢掉。改为只校验点位存在，跳不跳由页面在身份落地后决定。 */
    if (!store.findPoint(d, code)) return;
    this.globalData.entryCode = code;
  },
  onLaunch: function (opts) {
    // 云开发初始化：仅当 CLOUD_ENV 已填且有 wx.cloud 能力时执行
    if (CLOUD_ENV && wx.cloud) {
      try {
        wx.cloud.init({ env: CLOUD_ENV, traceUser: true });
      } catch (e) {
        console.warn('[cloud] 初始化失败：', e);
      }
    }
    store.load();
    this.syncIdentity();          // 0.4.2：启动即核验身份（异步，不阻塞启动）
    /* 0.4.7.3 阶段②：启动即同步一轮（先拉后推，异步不阻塞；沙箱/演示状态自动跳过）。
       页面零改动：本阶段不做「待同步/待确认」界面提示，待用户确认模拟稿后再做。 */
    try {
      const cloudsync = require('./utils/cloud-sync.js');
      cloudsync.runAll().catch(function (e) { console.warn('[sync] runAll 异常：', e); });
      wx.onNetworkStatusChange(function (res) {
        if (res.isConnected) cloudsync.runAll().catch(function () { /* 断网重试，静默 */ });
      });
    } catch (e) { console.warn('[sync] 初始化失败：', e); }
    this.captureEntry(opts);
    /* 隐私授权（0.4.7.10 修正）
       原实现监听 wx.onNeedPrivacyAuthorization 并 resolve({event:'agree'})，
       但基础库 2.33.0 起要求 agree 必须带 buttonId，且该 buttonId 必须是页面上真实存在的
       <button open-type="agreePrivacyAuthorization">。缺 buttonId 时微信不认这次同意，
       后续 chooseMedia 一律失败——真机上表现为「相机打不开」。
       现改为不监听该事件：微信会在调用隐私接口时自动弹出官方隐私弹窗，
       用户同意一次即长期有效，比自绘弹窗可靠。前提是后台已配置《用户隐私保护指引》。 */
  },
  onShow: function (opts) {
    this.captureEntry(opts);
    // 方式二首用引导（2026-12-03 用户裁定）：未登记用户弹窗引导去登记页，
    // 每次启动只提示一次；登记一次永久生效（本机 myProfile ＋ 云端 OpenidRegistry）。
    // 0.4.2 起判断依据改为数据层的身份状态（guest），不再只看本机 myProfile。
    const that = this;
    if (store.isGuest(store.load()) && !this.globalData.regAsked) {
      this.globalData.regAsked = true;
      setTimeout(function () {
        wx.showModal({
          title: '首次使用',
          content: '请先完成身份登记（姓名＋手机号，约一分钟）。登记后管理员才能为您指派巡检区域。',
          confirmText: '去登记',
          cancelText: '暂不',
          success: function (res) {
            if (res.confirm) {
              wx.navigateTo({ url: '/pages/register/register' });
            }
          },
        });
      }, 600);
    }
  },
});
