const store = require('../../utils/store.js');
const ui = require('../../utils/ui.js');
const cloudsync = require('../../utils/cloud-sync.js');
const camera = require('../../utils/camera.js');

/* 常用退回原因快捷标签（S1，2026-11-30 确认）：点一下填入，再点一下清除 */
const QUICK_TAGS = ['照片不清晰', '项漏勾', '描述不足', '需复测'];

function fmtTs(ts) {
  if (!ts) return '';
  const dt = new Date(ts);
  const p = function (n) { return (n < 10 ? '0' : '') + n; };
  return dt.getFullYear() + '-' + p(dt.getMonth() + 1) + '-' + p(dt.getDate()) + ' ' + p(dt.getHours()) + ':' + p(dt.getMinutes());
}

Page({
  data: {
    mod: store.policy.flags,
    navItems: [], list: [], wait: 0, done: 0, rate: 0, over: 0,
    showClosed: false, role: '', user: '', isAdmin: false, isLeader: false, toastText: '',
    /* S1：页内表单状态（替代系统弹窗）。form.id 为空表示没有展开中的表单 */
    form: { id: '', mode: '', note: '', photo: '' },
    quickTags: QUICK_TAGS,
    /* 2026-12-23 点检查看照片模式：人员在前、月/周在后横向并列；年度汇总归后台统计，
       本页不设年档；单条展开明细与三格照片。筛选只作用于 list，顶部四格统计仍全量现算。 */
    period: 'month',
    periods: [{ k: 'month', t: '月' }, { k: 'week', t: '周' }],
    person: '', personIndex: 0, personOptions: [],
    openId: '', visibleCount: 0,
  },
  onLoad: function (q) { if (q && q.id) this.hzFocus = String(q.id); },
  onShow: function () {
    if (!ui.enter('verify')) return;
    ui.setPage(this); this.render(); },
  render: function () {
    const d = ui.moduleView();
    const isAdmin = store.isAdminRole(d.role);
    const isLeader = store.isLeaderRole(d.role);
    const isManager = store.isManagerRole(d.role);
    const me = d.currentUser;

    // 园区负责人与域管理员都看全部单据；网格员只看与自己有关的单据
    const scope = isAdmin
      ? d.hazards
      : d.hazards.filter(function (h) { return h.user === me || h.owner === me; });

    const list = scope.map(function (h) {
      const selfBlock = h.level === 'A' && (h.user === me || h.owner === me);
      const noPhotoBlock = h.level === 'A' && !h.rephoto;
      // A 级两段签字：域管理员初审 wait→first，园区负责人终审 first→closed
      const canFirst = h.level === 'A' && h.status === 'wait' && d.role === store.ROLE.ADMIN
        && !selfBlock && !noPhotoBlock;
      const canFinal = h.level === 'A' && h.status === 'first' && isLeader
        && !selfBlock && !noPhotoBlock;
      // B 级仍由域管理员一步销项，园区负责人不介入
      const canPass = h.level !== 'A' && h.status === 'wait' && isManager;
      const canBack = (h.status === 'wait' || h.status === 'first')
        && (isManager || (isLeader && h.level === 'A'));
      const tagText = h.status === 'first'
        ? '待终审'
        : (h.status === 'wait'
          ? (isAdmin && h.level === 'A' ? '待初审' : '待验收')
          : (h.status === 'back' ? '退回整改' : '已闭环'));
      const blockText = h.status === 'first'
        ? (isLeader
            ? '该单据已完成初审，等你终审归档'
            : '已初审，等待园区负责人秦磊终审；本账号无终审权限')
        : (h.status === 'wait' && isLeader && h.level === 'A'
            ? 'A 级单须先由域管理员初审，本账号只做终审'
            : (h.status === 'wait' && selfBlock
              ? 'A 级隐患不得由本人或该点位责任人销项'
              : (h.status === 'wait' && isAdmin && noPhotoBlock
                ? 'A 级整改重报需附整改后照片：请先退回整改，整改人拍照重报后再销项'
                : '')));
      return {
        id: h.id, code: h.code, desc: h.desc, level: h.level, status: h.status,
        reason: h.reason || '', point: h.point || '', reporter: h.user, owner: h.owner,
        reportAt: h.reportAt || 0, reportText: h.reportAt ? fmtTs(h.reportAt) : '',
        tagText: tagText,
        levelText: h.level === 'A' ? 'A 级 · 初审＋终审' : 'B 级 · 可自改自复',
        /* 0.4.3：访客通道上报的单子，等级是初判，需管理员核实 */
        pending: !!h.levelPending, phone: h.reporterPhone || '',
        // S2：退回原因 ↔ 整改说明
        backReason: h.backReason || '',
        repairNote: h.repairNote || '',
        // 0.4.3-r12：初审留痕与终审留痕分行展示
        firstBy: h.firstBy || '',
        firstAtText: h.firstAt ? fmtTs(h.firstAt) : '',
        verifiedBy: h.verifiedBy || '',
        verifiedAtText: h.status === 'closed' ? fmtTs(h.verifiedAt) : '',
        canFirst: canFirst, canFinal: canFinal, canPass: canPass,
        canBack: canBack,
        canRe: h.status === 'back' && h.user === me,
        blockText: blockText,
        /* B04 三格隐患照片（2026-12-23 用户「执行」授权，模拟 v19 落地）：
           只读映射 d.hazards 已有三字段的 fileID / 临时路径，不改上传链路与 hazards 结构；
           空值或加载失败以灰卡明示「未记录 / 原图不可读」，不计入照片张数。 */
        pics: [
          { key: 'photo', label: '隐患现场照', src: h.photo || '', err: false },
          { key: 'fixPhoto', label: '整改情况照', src: h.fixPhoto || '', err: false },
          { key: 'rephoto', label: '整改后重拍照', src: h.rephoto || '', err: false },
        ],
      };
    });
    // 排序：待初审置顶，待终审次之，退回整改再次，已闭环沉底；同状态按时间倒序
    const rank = { wait: 0, first: 1, back: 2, closed: 3 };
    list.sort(function (a, b) {
      if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
      return (b.reportAt || 0) - (a.reportAt || 0);
    });

    /* 点检查看照片模式：人员（上报人或点位责任人任一命中）+ 月/周筛选明细（年归后台统计）。
       顶部四格统计、showClosed 均按全量 scope 现算，不受筛选影响。 */
    const people = [];
    scope.forEach(function (h) {
      [h.user, h.owner].forEach(function (n) {
        if (n && people.indexOf(n) < 0) people.push(n);
      });
    });
    people.sort();
    const personOptions = ['全部人员'].concat(people);
    const period = this.data.period === 'week' ? 'week' : 'month';
    const person = this.data.person || '';
    const todayStr = store.ymdDash();
    const mon = todayStr.slice(0, 7);
    const wk = new Date(todayStr + 'T00:00:00');
    wk.setDate(wk.getDate() - 6);
    const pad = function (n) { return (n < 10 ? '0' : '') + n; };
    const weekStart = wk.getFullYear() + '-' + pad(wk.getMonth() + 1) + '-' + pad(wk.getDate());
    const visible = list.filter(function (item) {
      if (person && item.reporter !== person && item.owner !== person) return false;
      const day = item.reportText ? item.reportText.slice(0, 10) : '';
      if (!day) return true;  /* 无上报时刻的单据不因时间筛选被隐藏 */
      if (period === 'week') return day >= weekStart && day <= todayStr;
      return day.slice(0, 7) === mon;
    });
    const curOpen = this.data.openId || '';
    const openId = visible.some(function (x) { return x.id === curOpen; }) ? curOpen : '';

    const closed = scope.some(function (h) { return h.status === 'closed'; });
    const myWait = scope.filter(function (h) {
      return h.status === 'wait' || h.status === 'first' || h.status === 'back';
    }).length;
    this.setData({
      navItems: ui.nav('verify'), list: visible,
      personOptions: personOptions,
      personIndex: Math.max(0, personOptions.indexOf(person || '全部人员')),
      openId: openId, visibleCount: visible.length,
      wait: isAdmin ? store.hazardWait(d) : myWait,
      done: d.checks.length, rate: store.doneRate(d),
      over: store.overdueCount(d),
      showClosed: closed && myWait === 0,
      role: d.role, user: me, isAdmin: isAdmin, isLeader: isLeader,
    });
  },
  /* S4：闭环卡留痕与链路由 wxml 展示，数据在上面 render 已带出 */

  /* 点检查看照片模式：年/月/周与人员筛选、单条手风琴展开 */
  setPeriod: function (e) {
    const k = String((e.currentTarget.dataset || {}).k || 'month') === 'week' ? 'week' : 'month';
    this.setData({ period: k, openId: '' });
    this.render();
  },
  setPerson: function (e) {
    const idx = Number((e.detail || {}).value || 0);
    const name = this.data.personOptions[idx] || '';
    this.setData({ person: name === '全部人员' ? '' : name, openId: '' });
    this.render();
  },
  toggleItem: function (e) {
    const id = String((e.currentTarget.dataset || {}).id || '');
    this.setData({ openId: this.data.openId === id ? '' : id });
  },

  /* ---------- S1：页内表单（替代 wx.showModal 弹窗） ---------- */
  back: function (e) {
    // 打开「退回整改」页内表单：输入框 + 常用原因快捷标签（同时展开该单）
    const id = String(e.currentTarget.dataset.id);
    this.setData({ openId: id, form: { id: id, mode: 'back', note: '', photo: '' } });
  },
  reReport: function (e) {
    // 打开「整改后重新上报」页内表单：说明输入框 +（A 级）整改照片必拍（同时展开该单）
    const id = String(e.currentTarget.dataset.id);
    this.setData({ openId: id, form: { id: id, mode: 're', note: '', photo: '' } });
  },
  quickReason: function (e) {
    const t = String(e.currentTarget.dataset.t || '');
    this.setData({ 'form.note': this.data.form.note === t ? '' : t });
  },
  formInput: function (e) { this.setData({ 'form.note': e.detail.value }); },
  formPhoto: function () {
    const that = this;
    /* 0.4.7.10：原来这里连 fail 回调都没有，权限问题完全静默。现统一走 camera，
       保留原行为（允许相册）以免改动业务规则；是否收紧为只准现场拍，待用户裁定。 */
    camera.takePhoto({
      allowAlbum: true,
      onOk: function (p) { that.setData({ 'form.photo': p }); },
      onFail: function (kind, raw, tip) {
        if (kind === 'other' && raw) { ui.toast(that, tip + '：' + camera.shortMsg(raw)); return; }
        ui.toast(that, tip);
      },
    });
  },
  submitForm: function () {
    const f = this.data.form;
    if (!f.id) return;
    const that = this;
    /* 0.4.7.4 P0 修复：重报照片先上云存 fileID（失败降级临时路径，不阻塞提交） */
    const doSubmit = function (pic) {
      const d = store.load();
      let r;
      if (f.mode === 'back') {
        r = store.verifyBack(d, f.id, f.note);
      } else {
        r = store.reReport(d, f.id, f.note, pic);
      }
      that.setData({ form: { id: '', mode: '', note: '', photo: '' } });
      that.render();
      ui.toast(that, r.error
        || (f.mode === 'back' ? '已退回整改，等待网格员重新上报' : '整改后重新上报，回到待验收'));
    };
    if (f.mode !== 'back' && f.photo) {
      cloudsync.uploadPhoto(f.photo, f.id).then(function (up) {
        if (up.ok) doSubmit(up.fileID);
        else {
          /* 0.4.7.7 修复：上传失败降级为临时路径时页面提醒（原仅 console.warn） */
          console.warn('照片上传失败，降级存临时路径：', up.error);
          wx.showModal({
            title: '照片上传失败',
            content: '整改照片暂未能上传云端，将暂时保存本机临时照片。请尽快在网络恢复后重新上报补传，否则照片可能失效影响取证。',
            showCancel: false,
          });
          doSubmit(f.photo);
        }
      });
    } else {
      doSubmit('');
    }
  },
  cancelForm: function () {
    this.setData({ form: { id: '', mode: '', note: '', photo: '' } });
  },

  pass: function (e) {
    const r = store.verifyPass(store.load(), e.currentTarget.dataset.id);
    this.render();
    ui.toast(this, r.error
      || (r.stage === 'first' ? '初审通过，已转园区负责人终审' : '终审通过，隐患已归档闭环'));
  },
  /* 三格照片：缩略图加载失败只把该格标为不可读，不隐藏卡片、不影响状态机 */
  onPicErr: function (e) {
    const d = e.currentTarget.dataset || {};
    const p = {};
    p['list[' + d.idx + '].pics[' + d.pidx + '].err'] = true;
    this.setData(p);
  },
  /* 点击才放大原图：cloud:// fileID 先换临时链接再预览；本地临时路径直接预览 */
  openPic: function (e) {
    const that = this;
    const d = e.currentTarget.dataset || {};
    const item = this.data.list[Number(d.idx)];
    const pic = item && item.pics && item.pics[Number(d.pidx)];
    if (!pic || !pic.src || pic.err) { ui.toast(this, '本笔未记录该照片'); return; }
    const src = pic.src;
    const preview = function (url) {
      wx.previewImage({
        urls: [url], current: url,
        fail: function () { ui.toast(that, '照片原图暂不可读，云端留存以同步记录为准'); }
      });
    };
    if (String(src).indexOf('cloud://') === 0 && wx.cloud && wx.cloud.getTempFileURL) {
      wx.cloud.getTempFileURL({
        fileList: [src],
        success: function (r) {
          const f = r && r.fileList && r.fileList[0];
          if (f && f.tempFileURL) preview(f.tempFileURL);
          else ui.toast(that, '照片原图暂不可读，云端留存以同步记录为准');
        },
        fail: function () { ui.toast(that, '照片原图暂不可读，云端留存以同步记录为准'); }
      });
    } else {
      preview(src);
    }
  },
  /* 顶部「隐患通知」按键：进入隐患整改通知书页（B04 准入） */
  goHazardNotice: function () {
    wx.navigateTo({ url: '/pages/hazard-notice/hazard-notice' });
  },
  goNav: ui.goNav,
});
