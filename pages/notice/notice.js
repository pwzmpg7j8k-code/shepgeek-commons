/* 安全告知书签署页（2026-11-30 落地）
   依据：对接说明 v1（P1 主页面 + P2 签名弹层 + P3 结果页），十二条交互硬规则。
   页面流转：选类别（P4 入口挂首页宫格「危险作业」）→ P1 正文与签字 → P2 逐人手写 → P3 结果。
   视觉参数按定稿：正文 13.5px 仿宋、行距 1.52、签字行高 ≥42px、重点底色 #fdf3d4 / 竖条 #d9a441。 */
const store = require('../../utils/store.js');

/* 准入守卫（分叉 B，2026-12-19）：页内直接判角色，不注册 module-policy。
   在册四角色放行，未登记访客（guest / role 空）拦下并引导回登记。 */
function guardRole(d) {
  var role = (d && d.role) || store.ROLE.GUEST;
  if (role !== store.ROLE.GUEST) return true;
  wx.showToast({ title: '请先完成身份登记', icon: 'none' });
  setTimeout(function () {
    wx.navigateBack({
      fail: function () {
        wx.redirectTo({ url: '/pages/index/index' });
      }
    });
  }, 800);
  return false;
}

/* 正文扁平化：段落全局序号 1..N，用于 R3 重点标记（highlight 数组与 PDF 底纹对齐） */
function flatten(tpl) {
  const out = [];
  (tpl.sections || []).forEach(function (s) {
    out.push({ h: s.h, items: s.items.map(function (t, i) { return { seq: out.length === 0 ? i + 1 : 0, t: t, on: false }; }) });
    /* seq 在下方统一补齐 */
  });
  let n = 0;
  out.forEach(function (s) { s.items.forEach(function (it) { n += 1; it.seq = n; }); });
  return out;
}

Page({
  data: {
    state: 'pick',            // pick 选类别 / doc 正文与签字 / done 提交结果
    filings: [], filing: null,
    cats: [],                 // 八类宫格
    tpl: null, sections: [],
    rec: null, signedCount: 0,
    unlocked: false,          // R2：滑到正文末尾才解锁
    clock: '00:00',           // R4：讲解计时，常驻右下角
    fastConfirm: false,       // R5：讲解 <90 秒，二次点击才真提交
    fastTip: '',
    showPad: false,           // P2 签名弹层
    padWho: '', padRole: '',  // R7：弹层只显示本人姓名与工种
    specOpen: false,
  },

  /* 由危险作业备案单详情页（P4）带 filingNo 进入；无参时回退第一张备案单 */
  onLoad: function (q) {
    if (!guardRole(store.load())) return;
    const filings = store.noticeFilings();
    const f = (q && q.filingNo) ? filings.filter(function (x) { return x.filingNo === q.filingNo; })[0] : filings[0];
    const cats = store.NOTICE_TEMPLATES.filter(function (t) { return t.enabled; }).map(function (t) {
      return { id: t.id, name: t.name, prefix: t.prefix };
    });
    this.setData({ filings: filings, filing: f || null, cats: cats });
  },

  onUnload: function () { this.stopClock(); },

  /* ---------- P4：选类别调出正文 ---------- */
  pickCat: function (e) {
    const id = e.currentTarget.dataset.id;
    if (!this.data.filing) {
      wx.showToast({ title: '没有可用备案单', icon: 'none' });
      return;
    }
    const r = store.noticeDraft(this.data.filing.filingNo, id);
    if (r.error) { wx.showToast({ title: r.error, icon: 'none' }); return; }
    const tpl = store.NOTICE_TEMPLATES.filter(function (t) { return t.id === id; })[0];
    this.setData({
      state: 'doc', tpl: { id: tpl.id, name: tpl.name, prefix: tpl.prefix, version: tpl.version },
      sections: flatten(tpl), rec: r.rec, signedCount: 0,
      unlocked: false, fastConfirm: false, fastTip: '', clock: '00:00', specOpen: false,
    });
  },

  /* ---------- R2：滑到正文末尾解锁签字 ---------- */
  onDocBottom: function () {
    if (this.data.unlocked || !this.data.rec) return;
    const r = store.noticeUnlock(this.data.rec.id);
    if (r.rec) {
      this.setData({ unlocked: true });
      wx.showToast({ title: '已解锁签字区', icon: 'none' });
    }
  },

  /* ---------- R4：首次滚动开始计时 ---------- */
  clockTimer: null, clockStart: 0,
  onDocScroll: function () {
    if (this.clockTimer || this.data.state !== 'doc') return;
    const self = this;
    this.clockStart = Date.now();
    this.clockTimer = setInterval(function () {
      const s = Math.floor((Date.now() - self.clockStart) / 1000);
      self.setData({ clock: (s < 600 ? '0' + Math.floor(s / 60) : Math.floor(s / 60)) + ':' + ('0' + (s % 60)).slice(-2) });
    }, 1000);
  },
  stopClock: function () { if (this.clockTimer) { clearInterval(this.clockTimer); this.clockTimer = null; } },

  /* ---------- R3：点段落标记重点，再点取消 ---------- */
  tapItem: function (e) {
    const seq = e.currentTarget.dataset.seq;
    const r = store.noticeHighlight(this.data.rec.id, seq);
    if (r.error) { wx.showToast({ title: r.error, icon: 'none' }); return; }
    const sections = this.data.sections.map(function (s) {
      return { h: s.h, items: s.items.map(function (it) { return it.seq === seq ? { seq: it.seq, t: it.t, on: !it.on } : it; }) };
    });
    this.setData({ sections: sections });
  },

  /* ---------- R6/R7/R8：签字 ---------- */
  openPad: function (e) {
    const name = e.currentTarget.dataset.name;
    const job = e.currentTarget.dataset.job;
    const role = e.currentTarget.dataset.role || '';
    if (!this.data.unlocked) {
      wx.showToast({ title: '滑动阅读至正文末尾后解锁签字', icon: 'none' });
      return;
    }
    const rows = this.data.rec.rows.filter(function (r) { return r.name === name; })[0];
    if (role !== 'informer' && role !== 'leader') {
      if (!rows) return;
      if (!rows.present) { wx.showToast({ title: '该人员未到场，不可签', icon: 'none' }); return; }
      if (rows.signed) { wx.showToast({ title: '该行已锁定，重签须作废整单', icon: 'none' }); return; }
    } else {
      const line = role === 'leader' ? this.data.rec.leader : this.data.rec.informer;
      if (line.signed) { wx.showToast({ title: '双签行已锁定', icon: 'none' }); return; }
    }
    this.setData({ showPad: true, padWho: name || (role === 'leader' ? this.data.rec.leader.name : this.data.rec.informer.name), padRole: role, padJob: job || (role === 'leader' ? '作业负责人' : '告知人（网格员）') });
    this.initPad();
  },

  /* ---------- P2 签名板：canvas 手写，落笔后确认才可用 ---------- */
  padCtx: null, padDrawn: false,
  initPad: function () {
    const self = this;
    this.padDrawn = false;
    this.setData({ padReady: false });
    /* 弹层打开时重建画布并清空（对接说明四.3） */
    setTimeout(function () {
      self.padCtx = wx.createCanvasContext('signpad', self);
      self.padCtx.setLineWidth(3);
      self.padCtx.setStrokeStyle('#111111');
      self.padCtx.setLineCap('round');
      self.padCtx.setLineJoin('round');
    }, 120);
  },
  padStart: function (e) {
    if (!this.padCtx) this.initPad();
    this.padDrawn = true;
    this.setData({ padReady: true });
    const t = e.touches[0];
    this.padCtx.beginPath();
    this.padCtx.moveTo(t.x, t.y);
  },
  padMove: function (e) {
    const t = e.touches[0];
    this.padCtx.lineTo(t.x, t.y);
    this.padCtx.stroke();
    this.padCtx.draw(true);
  },
  padClear: function () { this.initPad(); },
  padCancel: function () { this.setData({ showPad: false }); },  /* 未确认不留痕 */
  padOk: function () {
    if (!this.padDrawn) { wx.showToast({ title: '请先在板上签名', icon: 'none' }); return; }
    const who = this.data.padWho;
    const role = this.data.padRole;
    const r = role ? store.noticeDoubleSign(this.data.rec.id, role) : store.noticeSign(this.data.rec.id, who);
    if (r.error) {
      wx.showToast({ title: r.error, icon: 'none' });
      this.setData({ showPad: false });
      return;
    }
    const rec = r.rec;
    const signedCount = rec.rows.filter(function (x) { return x.signed; }).length;
    this.setData({ showPad: false, rec: rec, signedCount: signedCount });
  },

  /* ---------- 提交（R5/R9/R10） ---------- */
  submit: function () {
    const self = this;
    const r = store.noticeSubmit(this.data.rec.id, { confirmFast: this.data.fastConfirm });
    if (r.error && r.fast && !this.data.fastConfirm) {
      /* R5：首次点击只提示不提交 */
      wx.showModal({
        title: '讲解过快',
        content: r.error,
        showCancel: false,
        success: function () { self.setData({ fastConfirm: true, fastTip: '讲解不足 90 秒，再次提交将带「讲解过快」标记' }); },
      });
      return;
    }
    if (r.error) { wx.showToast({ title: r.error, icon: 'none' }); return; }
    this.stopClock();
    const rec = r.rec;
    this.setData({
      state: 'done', rec: rec,
      durationText: Math.floor(rec.durationSec / 60) + ' 分 ' + (rec.durationSec % 60) + ' 秒',
      signedText: rec.rows.filter(function (x) { return x.signed; }).length + ' / ' + rec.expected,
    });
  },

  /* ---------- R12：作废重签 ---------- */
  voidRec: function () {
    const self = this;
    wx.showModal({
      title: '作废重签',
      editable: true,
      placeholderText: '请填写作废原因（必填）',
      success: function (res) {
        if (!res.confirm) return;
        const r = store.noticeVoid(self.data.rec.id, res.content);
        if (r.error) { wx.showToast({ title: r.error, icon: 'none' }); return; }
        wx.showToast({ title: '已作废，可重新发起', icon: 'none' });
        self.setData({ state: 'pick', rec: null, tpl: null, sections: [], unlocked: false });
      },
    });
  },

  back: function () { this.setData({ state: 'pick', rec: null, tpl: null, sections: [], unlocked: false, showPad: false }); },
});
