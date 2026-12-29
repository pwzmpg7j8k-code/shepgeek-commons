const store = require('../../utils/store.js');
const ui = require('../../utils/ui.js');
const cloudsync = require('../../utils/cloud-sync.js');
const camera = require('../../utils/camera.js');
/* 2026-12-17 任务2：扫码接云端查询（本地未命中时兜底查云端） */
const cloudPoint = require('../../utils/cloud-point.js');

Page({
  data: {
    mod: store.policy.flags,
    navItems: [], code: '', point: null, areaName: '', biz: 'fire',
    items: [], checkedCount: 0, total: 0,
    photo: false, photoPath: '', submitted: false,
    bar: { t: '', c: 'red' }, toastText: '',
    hzMask: false, hzLevel: '', hzDesc: '', hzPhotoRec: '', hzPhotoFix: '',
    lawMask: false, laws: [],
    reasonGroups: [], selReasonCount: 0, accOpen: false, needPhoto: false,
    levels: [], role: '', roleText: '', user: '', scanHint: '', srcNote: '',
    lastText: '', lastOver: false,
  },
  onLoad: function (q) {
    if (!ui.enter('check')) { this.denied = true; return; }
    ui.setPage(this);
    const d = store.load();
    this.setData({
      navItems: ui.nav('check'),
      levels: [
        { k: 'A', t: store.HAZARD_LEVEL.A },
        { k: 'B', t: store.HAZARD_LEVEL.B },
      ],
      role: d.role, roleText: store.displayTitle(d, d.role, d.currentUser), user: d.currentUser,
    });
    const code = q && q.code ? String(q.code).trim() : '';
    if (code) { this.setData({ code: code }); this.doScan(code); }
    if (!code && store.policy.flags.inspect) this.resetChecklist();
  },
  onShow: function () {
    if (this.denied || !ui.enter('check')) return;
    ui.setPage(this);
    const d = store.load();
    this.setData({
      navItems: ui.nav('check'), role: d.role,
      roleText: store.displayTitle(d, d.role, d.currentUser), user: d.currentUser,
    });
  },

  /* 检查项平铺：数据层按组下发，页面拆成一条列展示，不显示分组标题与收起。
     检查项按点位类别分域：消防在 biz='fire' 内再按 std（402 消火栓 c 系 / 403 灭火器 m 系 /
     406 水炮控制面板 p 系）取子模板；培训 t 系等按 biz 取对应清单。 */
  resetChecklist: function (biz, std) {
    const b = biz || this.data.biz || 'fire';
    const s = std || this.data.std || '';
    const g = store.checklist(b, s);
    const items = [];
    g.forEach(function (x) { x.items.forEach(function (it) { items.push(it); }); });
    /* 2026-12-19：A 级项排在前，同级保持数据层原顺序（稳定排序） */
    const RANK = { A: 0, B: 1, C: 2 };
    items.sort(function (x, y) {
      return (RANK[x.lv] == null ? 9 : RANK[x.lv]) - (RANK[y.lv] == null ? 9 : RANK[y.lv]);
    });
    const groups = store.reasonGroups(b, s).map(function (grp) {
      /* 2026-12-19：按模拟稿呈现，异常标签统一为「符合 / 不符合」两档 */
      return { id: grp.id, t: grp.t, rs: ['符合', '不符合'].map(function (t) { return { t: t, on: false }; }) };
    });
    /* 异常手风琴分组与检查项同序：按 items 的 id 顺序重排，A 级在前 */
    const orderById = {};
    items.forEach(function (it, i) { orderById[it.id] = i; });
    groups.sort(function (x, y) {
      return (orderById[x.id] == null ? 999 : orderById[x.id]) - (orderById[y.id] == null ? 999 : orderById[y.id]);
    });
    this.setData({
      biz: b, std: s, items: items, total: items.length, checkedCount: 0,
      needPhoto: store.needPhoto(b, s), laws: store.lawFor(b, s), lawMask: false,
      reasonGroups: groups, selReasonCount: 0, accOpen: false,
    });
    this.updateBar();
  },

  /* 扫码：失败只提示原因，不给手工输入——禁止补录，只能到点位前重扫 */
  wxScan: function () {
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
        that.doScan(c);
      },
      fail: function (err) {
        const msg = (err && err.errMsg) || '';
        const tip = msg.indexOf('cancel') >= 0
          ? '已取消扫码。请到点位前重新扫码'
          : '摄像头不可用。请检查权限后到点位前重试';
        that.setData({ scanHint: tip });
        ui.toast(that, '扫码未完成，点位未载入');
      },
    });
  },

  doScan: function (code) {
    const that = this;
    const d = store.load();
    const r = store.scan(d, code);
    if (r.error) {
      /* 2026-12-17 任务2：本地未命中才查云端（本地优先，原有分支一律不变） */
      if (r.code === 'POINT_NOT_FOUND') {
        this.setData({ scanHint: '正在查询云端点位…' });
        cloudPoint.queryPointByCode(code).then(function (res) {
          if (!res.ok) {
            /* 开关关闭（DISABLED）时完全退回改动前行为：本地未命中即提示未登记 */
            const msg = res.error === 'DISABLED' ? r.error : res.message;
            that.setData({ point: null, scanHint: msg });
            ui.toast(that, msg);
            return;
          }
          if (!res.enabled || !res.canCheck) {
            const msg = '该点位已停用，禁止点检';
            that.setData({ point: null, scanHint: msg });
            ui.toast(that, msg);
            return;
          }
          const pt = cloudPoint.toLocalPoint(res.point);
          if (!pt) {
            const msg = '云端点位信息不完整，请联系管理员核对';
            that.setData({ point: null, scanHint: msg });
            ui.toast(that, msg);
            return;
          }
          /* 挂到运行时内存（不落盘），随后走与本地完全一致的会话/提交链路 */
          store.setRuntimePoint(code, pt, (res.point && res.point.areaKey) || '');
          const r2 = store.scan(store.load(), code);
          if (r2.error) {
            that.setData({ point: null, scanHint: r2.error });
            ui.toast(that, r2.error);
            return;
          }
          that.applyPoint(r2, code, '来源：云端点位库 · ' + ((res.point && res.point.parkId) || ''));
          ui.toast(that, '扫码成功，责任人与角色校验通过');
        });
        return;
      }
      this.setData({ point: null, scanHint: r.error });
      ui.toast(this, r.error);
      return;
    }
    this.applyPoint(r, code, '');
  },

  /* 载入点位界面：本地命中与云端命中共用同一段，界面完全一致 */
  applyPoint: function (r, code, srcNote) {
    const li = store.lastInfo(r.point);   // 0.4.3：上次点检日期（无记录时写「无记录」）
    this.setData({
      code: code, point: r.point, areaName: r.area,
      checkedCount: 0, photo: false, photoPath: '', submitted: false,
      scanHint: '', lastText: li.text, lastOver: li.overdue,
      srcNote: srcNote || '',
      /* 换点位/重扫：异常手风琴与已选标签、隐患弹层输入一并清空 */
      accOpen: false, selReasonCount: 0, reasonGroups: [],
      hzMask: false, hzLevel: '', hzDesc: '', hzPhotoRec: '', hzPhotoFix: '',
    });
    const canInspect = store.policy.canCheck(r.point);
    this.setData({ canInspect, hzMask: false, lawMask: false });
    if (canInspect) this.resetChecklist(r.point.biz, r.point.std);
    else this.setData({ items: [], total: 0, laws: [] });
  },

  toggle: function (e) {
    const id = e.currentTarget.dataset.id;
    const items = this.data.items.map(function (x) {
      if (x.id !== id) return x;
      return { id: x.id, lv: x.lv, t: x.t, on: !x.on };
    });
    let n = 0;
    items.forEach(function (x) { if (x.on) n++; });
    this.setData({ items: items, checkedCount: n });
    this.updateBar();
  },

  /* 异常手风琴（2026-12-16 改版）：按键在「现场拍照取证」文字后，展开区按本点位类别的
     检查项逐条分组，每组只列该条款匹配的异常标签；多选，选中的标签只写进本笔点检记录的
     reasons 字段，不进入隐患单。标签配置由 biz-data 的 REASON_BY_ITEM 派生，页面不自造。 */
  toggleAcc: function () {
    this.setData({ accOpen: !this.data.accOpen });
  },
  toggleReason: function (e) {
    const g = e.currentTarget.dataset.g;
    const t = e.currentTarget.dataset.t;
    let n = 0;
    const groups = this.data.reasonGroups.map(function (grp) {
      if (grp.id !== g) { grp.rs.forEach(function (x) { if (x.on) n++; }); return grp; }
      const rs = grp.rs.map(function (x) {
        if (x.t !== t) return x;
        return { t: x.t, on: !x.on };
      });
      rs.forEach(function (x) { if (x.on) n++; });
      return { id: grp.id, t: grp.t, rs: rs };
    });
    this.setData({ reasonGroups: groups, selReasonCount: n });
  },

  /* 拍照（0.4.7.10）：统一走 utils/camera.js，失败时按原因给话，不再一律说「已取消」 */
  takePhoto: function () {
    const that = this;
    camera.takePhoto({
      onOk: function (p) { that._setPhoto(p); },
      onFail: function (kind, raw, tip) {
        if (kind === 'other' && raw) { ui.toast(that, tip + '：' + camera.shortMsg(raw)); return; }
        ui.toast(that, tip);
      },
    });
  },
  _setPhoto: function (pic) {
    this.setData({ photo: true, photoPath: pic || '' });
    this.updateBar();
    ui.toast(this, '已现场拍照取证');
  },

  submit: function () {
    if (!this.data.point || !this.data.canInspect) return ui.toast(this, '当前点位不可提交点检');
    if (!this.data.point) { ui.toast(this, '请先扫码载入点位，再进行点检'); return; }
    const that = this;
    const ids = [];
    this.data.items.forEach(function (x) { if (x.on) ids.push(x.id); });
    const rs = [];
    this.data.reasonGroups.forEach(function (grp) {
      grp.rs.forEach(function (x) { if (x.on) rs.push(x.t); });
    });

    /* 0.4.7.4 P0 修复：提交前先照片上云，记录只存 fileID（取证不再随临时路径失效）。
       上传失败不阻塞提交，降级为旧行为（存临时路径）——失败信息仅记 console，不改页面提示。 */
    const doSubmit = function (pic) {
      const d = store.load();
      const r = store.submitCheck(d, that.data.code, ids, that.data.photo, pic, rs);
      if (r.error) { ui.toast(that, r.error); return; }
      that.setData({ submitted: true, bar: { t: '✓ 已提交入账', c: 'green' } });
      ui.toast(that, '点检记录已提交入账');
      /* 0.4.7.11 补同步触发点：提交后立刻上行点检记录。
         checks 是 A 类只增不改，单推这一实体即可；域管理员端切回指派页拉到后
         会由派生逻辑点亮「已检」。不阻塞界面、不弹提示，离线时静默留给冷启动补推。 */
      cloudsync.flushSome(['checks']).catch(function () { /* 离线：增量留在本机，下次冷启动自动重推 */ });
    };
    if (this.data.photo && this.data.photoPath) {
      cloudsync.uploadPhoto(this.data.photoPath, this.data.code).then(function (up) {
        if (up.ok) doSubmit(up.fileID);
        else {
          /* 0.4.7.7 修复：上传失败降级为临时路径时必须页面提醒（原仅 console.warn，隔日临时路径失效=取证链断裂） */
          console.warn('照片上传失败，降级存临时路径：', up.error);
          wx.showModal({
            title: '照片上传失败',
            content: '现场照片暂未能上传云端，记录将暂时保存本机临时照片。请尽快在网络恢复后重新打开该点位补拍或重新点检，否则照片可能失效影响取证。',
            showCancel: false,
          });
          doSubmit(that.data.photoPath);
        }
      });
    } else {
      doSubmit('');
    }
  },
  onMainBtn: function () {
    if (!this.data.submitted) { this.submit(); return; }
    this.wxScan();
  },

  /* 隐患上报（2026-12-16 改版）：等级 + 两张可选照片（隐患记录 / 整改情况）+ 描述（不限字数）；
     弹层标题显示当前点检人姓名；原因标签已取消（只留在点检记录 reasons 里）。 */
  openReport: function () {
    if (!store.policy.flags.hazard) return;
    if (!this.data.point) { ui.toast(this, '请先扫码载入点位'); return; }
    this.setData({ hzMask: true, hzLevel: '', hzDesc: '', hzPhotoRec: '', hzPhotoFix: '' });
  },
  closeReport: function () { this.setData({ hzMask: false }); },
  pickLevel: function (e) { this.setData({ hzLevel: e.currentTarget.dataset.k }); },
  onDesc: function (e) { this.setData({ hzDesc: e.detail.value }); },
  takeHzPhoto: function (e) {
    const k = e.currentTarget.dataset.k;
    const that = this;
    camera.takePhoto({
      onOk: function (p) {
        if (k === 'fix') that.setData({ hzPhotoFix: p });
        else that.setData({ hzPhotoRec: p });
        ui.toast(that, '已现场拍照取证');
      },
      onFail: function (kind, raw, tip) {
        if (kind === 'other' && raw) { ui.toast(that, tip + '：' + camera.shortMsg(raw)); return; }
        ui.toast(that, tip);
      },
    });
  },
  submitReport: function () {
    if (this._busyHz) return;
    this._busyHz = true;
    const that = this;
    const uploadOne = function (path) {
      if (!path) return Promise.resolve('');
      return cloudsync.uploadPhoto(path, that.data.code).then(function (up) {
        if (up.ok) return up.fileID;
        console.warn('隐患照片上传失败，降级存临时路径：', up.error);
        return path;
      });
    };
    Promise.all([uploadOne(this.data.hzPhotoRec), uploadOne(this.data.hzPhotoFix)]).then(function (arr) {
      that._busyHz = false;
      const d = store.load();
      const r = store.reportHazard(d, that.data.code, {
        level: that.data.hzLevel,
        desc: that.data.hzDesc,
        photo: arr[0],
        fixPhoto: arr[1],
      });
      if (r.error) { ui.toast(that, r.error); return; }
      that.setData({ hzMask: false });
      ui.toast(that, '隐患已上报：' + r.id + '（' + r.level + ' 级 · 待验收）');
      cloudsync.flushSome(['hazards']).catch(function () { /* 离线：留给冷启动补推 */ });
    });
  },
  /* 法规按键弹层（2026-12-01 标准定稿）：条文由数据层按 biz 下发，只列条文本身 */
  openLaw: function () {
    if (!this.data.laws.length) {
      this.setData({ laws: store.lawFor(this.data.biz, this.data.std) });
    }
    this.setData({ lawMask: true });
  },
  closeLaw: function () { this.setData({ lawMask: false }); },
  noop: function () {},

  /* 状态胶囊：红=不能提交 蓝=可以提交 绿=已提交 */
  updateBar: function () {
    const items = this.data.items;
    let total = 0, n = 0;
    items.forEach(function (x) { total++; if (x.on) n++; });
    let bar;
    if (this.data.submitted) bar = { t: '✓ 已提交入账', c: 'green' };
    else if (!this.data.point) bar = { t: '尚未载入点位', c: 'red' };
    /* 2026-12-16：不再要求全部勾选，未勾项按「未确认」入账；A 级点位仍须现场照片 */
    else if (this.data.needPhoto && !this.data.photo) bar = { t: '还差现场照片', c: 'red' };
    else bar = { t: '已确认 ' + n + ' 项 · 可提交', c: 'blue' };
    this.setData({ bar: bar });
  },
  goNav: ui.goNav,
});
