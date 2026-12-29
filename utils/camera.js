/* 相机取证统一入口（0.4.7.10）
   背景：真机上 chooseMedia 失败至少四种原因——用户取消、隐私协议未同意、
   相机权限被拒、系统/硬件不支持。原代码三处调用一律 fail → 「未拍照（已取消）」，
   把权限与隐私问题伪装成「用户点了取消」，现场无从定位。
   本模块把「权限预检 → 隐私放行 → 错误分类」收口到一处，页面只关心结果。 */

/* 错误分类：按 errMsg 关键字分流，返回 cancel / privacy / denied / system / other */
function classify(errMsg) {
  const m = String(errMsg || '');
  if (/cancel/i.test(m)) return 'cancel';
  if (/privacy/i.test(m)) return 'privacy';
  if (/auth|scope|permission|deny|denied/i.test(m)) return 'denied';
  if (/system|hardware|not support|unsupported/i.test(m)) return 'system';
  return 'other';
}

/* 给用户看的短句：剥掉 chooseMedia:fail 前缀，过长截断，避免 toast 溢出 */
function shortMsg(errMsg, n) {
  const s = String(errMsg || '').replace(/^\s*\w+:fail\s*/i, '').trim();
  const max = n || 36;
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/* 各分类的默认提示语（页面可覆盖） */
const TIPS = {
  cancel: '未拍照（已取消）',
  privacy: '需先同意隐私协议才能使用相机',
  denied: '相机权限未开启，请在设置中允许',
  system: '本机相机不可用',
  other: '相机调用失败',
  empty: '未检测到照片，请重新拍摄',
};

/* 引导去设置页开权限（仅微信侧 scope.camera；系统级权限需用户自己去手机设置） */
function guideOpenSetting(cb) {
  wx.showModal({
    title: '相机权限未开启',
    content: '点检需要现场拍照取证。请在设置中允许使用摄像头，再返回本页拍照。',
    confirmText: '去设置',
    cancelText: '暂不',
    success: function (r) {
      if (r.confirm && wx.openSetting) {
        wx.openSetting({ complete: function () { if (cb) cb(); } });
      } else if (cb) cb();
    },
    fail: function () { if (cb) cb(); },
  });
}

/* 隐私放行（2026-12-17 提取为通用能力）
   背景：基础库 2.33.0 起（线上 2024-09-15 后生效），凡调用「会收集用户信息」的接口，
        必须先在后台隐私保护指引里声明对应 scope，并在调用前走 requirePrivacyAuthorize，
        否则接口直接 fail：errno 112「api scope is not declared in the privacy agreement」，
        典型表现就是「点了按钮什么都没发生」（success/fail 都不回调）。
        相机（scope.camera）与选择文件（chooseMessageFile）都属此类。
        本工程相机一侧早已适配（见 takePhoto），选择文件一侧原未适配，
        现场表现为「按选择文件导入也没反应」。 */
function requirePrivacy(opt) {
  const o = opt || {};
  const ok = o.onOk || function () {};
  const fail = o.onFail || function () {};
  function after() { ok(); }
  if (wx.requirePrivacyAuthorize) {
    /* 兜底计时（2026-12-17）：微信社区有 requirePrivacyAuthorize 弹窗后
       success/fail 都不回调的案例（隐私指引未审核通过时尤其明显），
       若不设兜底，界面就永远停在这一步——正是「按了没反应」的另一种形态。
       计时器只保证流程能往下走（onOk 仍会被调），不重复触发。 */
    let done = false;
    const fire = function (fn, arg) { if (done) return; done = true; fn(arg); };
    setTimeout(function () { fire(ok); }, 12000);
    wx.requirePrivacyAuthorize({
      success: function () { fire(ok); },
      fail: function (e) { fire(fail, (e && e.errMsg) || 'requirePrivacyAuthorize:fail'); },
    });
    return;
  }
  after();
}

/* 主入口
   opt.onOk(path)                 拍到照片
   opt.onFail(kind, rawMsg, tip)  没拍到；kind 见 classify，tip 为建议提示语
   opt.allowAlbum                 是否允许从相册选（默认 false，纯现场取证） */
function takePhoto(opt) {
  const o = opt || {};
  const onOk = o.onOk || function () {};
  const onFail = o.onFail || function () {};

  function report(kind, raw) {
    onFail(kind, raw, TIPS[kind] || TIPS.other);
  }

  /* 第一步：隐私放行。requirePrivacyAuthorize 会触发微信隐私弹窗（后台需配置隐私指引），
     用户同意后才会放行后续隐私接口。低版本没有该 API 时直接跳过。 */
  function afterPrivacy() {
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: o.allowAlbum ? ['camera', 'album'] : ['camera'],
      sizeType: ['compressed'],
      camera: 'back',
      success: function (res) {
        const f = res && res.tempFiles && res.tempFiles[0];
        if (f && f.tempFilePath) onOk(f.tempFilePath);
        else report('empty');
      },
      fail: function (e) {
        const raw = (e && e.errMsg) || '';
        const kind = classify(raw);
        /* 隐私/权限类失败：顺手引导一次设置页，避免用户反复空点 */
        if (kind === 'denied') {
          guideOpenSetting(function () { report(kind, raw); });
          return;
        }
        report(kind, raw);
      },
    });
  }

  requirePrivacy({
    onOk: afterPrivacy,
    onFail: function (raw) { report('privacy', raw); },
  });
}

module.exports = {
  takePhoto: takePhoto, classify: classify, shortMsg: shortMsg, TIPS: TIPS,
  requirePrivacy: requirePrivacy,
};
