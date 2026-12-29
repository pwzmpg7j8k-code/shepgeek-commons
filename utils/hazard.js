'use strict';

module.exports = function create(services) {
  const { ROLE, isAdminRole, isLeaderRole, isManagerRole, titleOf, REASON_DICT, REPAIR_MIN_LEN, REPAIR_MIN_GAP, HZ_FLOW, nextHzId, deny, now, isObj, save, newLocalId, log, findPoint, pushMsg, scanValid } = services;

  function reportHazard(d, code, p) {
    if (d.role === ROLE.GUEST) return deny('NOT_REGISTERED', '身份未登记，不能上报隐患。请先完成身份登记');
    if (d.role !== ROLE.WORKER) return deny('ROLE_NOT_ALLOWED', '仅网格员可上报隐患');
    const r = findPoint(d, code);
    if (!r) return deny('POINT_NOT_FOUND', '点位不存在，无法上报');
    if (r.area.disabled) return deny('AREA_DISABLED', '该点位所属区域已停用，禁止上报');
    if (r.point.disabled) return deny('POINT_DISABLED', '该点位已停用，禁止上报');
    if (r.point.owner !== d.currentUser) {
      return deny('OWNER_MISMATCH', '只能上报本人负责点位的隐患');
    }
    if (!scanValid(d, code, true)) {
      return deny('NOT_SCANNED', '未取到本点位扫码会话，请现场扫码后上报');
    }
    const o = p || {};
    const desc = String(o.desc || '').trim();
    if (!o.level || (o.level !== 'A' && o.level !== 'B')) return deny('LEVEL_REQUIRED', '请选择隐患等级');
    /* 2026-12-16 用户裁定：隐患描述不限字数；上报弹层取消异常原因标签
       （原因标签只留在点检记录的 reasons 字段）；两张照片（隐患记录/整改情况）均非必填。 */
    const reason = String(o.reason || '').trim();
    const photo = String(o.photo || '').trim();
    const fixPhoto = String(o.fixPhoto || '').trim();

    const id = nextHzId(d);

    d.hazards.unshift({
      _id: newLocalId('HZ'),          /* 0.4.7.1：合并主键，全局唯一；id 仍作业务编号供展示 */
      id: id, code: code,
      point: r.point.n, area: r.area.key, areaOwner: r.area.owner || '',
      desc: desc, reason: reason, level: o.level,
      photo: photo, fixPhoto: fixPhoto,
      status: 'wait', user: d.currentUser, owner: r.point.owner,
      reportAt: now(), backAt: 0, repairNote: '',
      updatedAt: now(), _v: 1,
    });
    if (d.flowStep < 5) d.flowStep = 5;
    log(d, '隐患上报 ' + id + '（' + o.level + ' 级 · 待验收）');
    save(d);
    return { id: id, level: o.level };
  }

  /* ---------------- 隐患上报（访客通道，0.4.3 新增） ----------------
     用户 2026-12-04 裁定：未登记的人可以上报隐患，但不可以点检。
     与网格员上报的差别：
     ① 不要求本人点位、不要求扫码会话——扫的就是这一处的码，扫码本身即到场凭证；
     ② 不填原因标签（REASON_DICT 是消防器材专用词，外人看不懂），改记来源；
     ③ 等级只让选「紧急／一般」，落库 A／B 但标 levelPending，等域管理员核实定级；
     ④ 必须留手机号（回访）、必须 1 张现场照；
     ⑤ 不动 flowStep，不冲抵点检任务，不计入完成率。 */
  function reportGuest(d, code, p) {
    if (isAdminRole(d.role)) {
      return deny('ROLE_NOT_ALLOWED', '域管理员请用点检页的隐患单，访客通道只给未登记人员与网格员');
    }
    const o = p || {};
    const phone = String(o.phone || '').trim();
    const desc = String(o.desc || '').trim();
    if (!/^1\d{10}$/.test(phone)) return deny('PHONE_REQUIRED', '请填写 11 位手机号，便于核实回访');
    if (!o.photoPath) return deny('PHOTO_REQUIRED', '请现场拍 1 张照片，无照片不受理');
    /* 2026-12-16 用户裁定：访客通道也取消描述字数限制 */
    const r = findPoint(d, code);
    if (!r) return deny('POINT_NOT_FOUND', '点位不存在，请重新扫码');
    if (r.area.disabled) return deny('AREA_DISABLED', '该点位所属区域已停用，暂不受理上报');
    if (r.point.disabled) return deny('POINT_DISABLED', '该点位已停用，暂不受理上报');

    const id = nextHzId(d);
    const lv = o.urgent ? 'A' : 'B';
    const who = d.role === ROLE.GUEST ? '访客（未登记）' : (d.currentUser + '（' + titleOf(d.role, d.currentUser) + '·访客通道）');

    d.hazards.unshift({
      _id: newLocalId('HZ'),          /* 0.4.7.1：合并主键，全局唯一 */
      id: id, code: code,
      point: r.point.n, area: r.area.key, areaOwner: r.area.owner || '',
      desc: desc, reason: '访客上报', level: lv,
      status: 'wait', user: who, owner: r.point.owner || '',
      reportAt: now(), backAt: 0, repairNote: '',
      source: 'guest', reporterRole: d.role, reporterPhone: phone,
      levelBy: 'guest', levelPending: true, photo: o.photoPath || '',
      updatedAt: now(), _v: 1,
    });
    log(d, '访客通道上报 ' + id + '（' + r.point.n + ' · 初判 ' + lv + ' 级 · 待核实 · ' + phone + '）');
    save(d);
    return { id: id, level: lv };
  }

  /* 上次点检的文字与超期判断（0.4.3）：页面统一从这里取，避免各页各算一套 */
  /* ---------------- 隐患流转（状态机 + 角色） ---------------- */

  // 0.4.7.1：隐患每次状态变更推高 updatedAt 与 _v，供跨设备「后写覆盖 + 状态回退拒绝」判定
  function touchHazard(h) {
    h.updatedAt = now();
    h._v = (typeof h._v === 'number' ? h._v : 1) + 1;
    if (!h._id) h._id = newLocalId('HZ');
  }
  function findHazard(d, id) {
    return d.hazards.filter(function (x) { return x.id === id; })[0] || null;
  }
  /* 0.4.7.7 修复 SELF_VERIFY 盲区：访客通道单据的 user 为「姓名（角色·访客通道）」
     或「访客（未登记）」字符串，与真人 currentUser 永不相等，导致同一人经访客通道
     上报 A 级后可绕过本人签字限制；签字校验前先剥离渠道后缀还原真名 */
  function stripChannelSuffix(name) {
    if (typeof name !== 'string') return name || '';
    const i = name.indexOf('（');
    return i > 0 ? name.slice(0, i) : name;
  }
  function canTransit(h, to) {
    const allow = HZ_FLOW[h.status] || [];
    return allow.indexOf(to) >= 0;
  }

  function verifyPass(d, id) {
    if (!isAdminRole(d.role)) return deny('ROLE_NOT_ALLOWED', '仅域管理员与园区负责人可验收');
    const h = findHazard(d, id);
    if (!h) return deny('HAZARD_NOT_FOUND', '单据不存在');
    const finalByLeader = h.level === 'A' && isLeaderRole(d.role);

    if (h.level === 'A') {
      // A 级两段签字：域管理员初审 wait→first，园区负责人终审 first→closed。
      // 开发者不介入 A 级，仅保留演示切号与 B 级销项能力。
      if (!finalByLeader && d.role !== ROLE.ADMIN) {
        return deny('ROLE_NOT_ALLOWED', 'A 级初审仅限域管理员，终审由园区负责人办理');
      }
      const expect = finalByLeader ? 'first' : 'wait';
      if (h.status !== expect) {
        return deny('BAD_TRANSIT', h.status === 'closed'
          ? '该单据已闭环归档，不可重复验收'
          : (h.status === 'first'
            ? 'A 级单已初审，须由园区负责人终审'
            : 'A 级单须先由域管理员初审，再交园区负责人终审'));
      }
      if (stripChannelSuffix(h.user) === d.currentUser) return deny('SELF_VERIFY', 'A 级隐患不得由上报人本人签字销项');
      if (stripChannelSuffix(h.owner) === d.currentUser) return deny('SELF_VERIFY', 'A 级隐患不得由该点位责任人签字销项');
      // S3 改屏规则（2026-11-30 确认）：A 级必须凭整改后照片，初审与终审都校验
      if (!h.rephoto) return deny('NO_PHOTO', 'A 级单未附整改后照片：须退回整改、拍照重报后再销项');
    } else {
      if (!isManagerRole(d.role)) return deny('ROLE_NOT_ALLOWED', 'B 级隐患由域管理员销项，园区负责人只终审 A 级');
      if (!canTransit(h, 'closed')) {
        return deny('BAD_TRANSIT', h.status === 'closed' ? '该单据已闭环归档，不可重复验收' : '当前状态不可验收，请先整改并重新上报');
      }
    }

    // 域管理员对 A 级单据只走到初审，状态停在 first，闭环率不变
    if (h.level === 'A' && !finalByLeader) {
      h.status = 'first';
      touchHazard(h);
      h.firstBy = d.currentUser;
      h.firstAt = now();
      d.flowStep = 7;
      log(d, id + ' 初审通过（' + h.level + ' 级，初审人 ' + d.currentUser + '），转园区负责人终审');
      save(d);
      return { stage: 'first' };
    }

    h.status = 'closed';
    touchHazard(h);
    h.verifiedBy = d.currentUser;
    h.verifiedAt = now();
    d.flowStep = 7;
    log(d, id + ' 验收通过（' + h.level + ' 级，终审人 ' + d.currentUser + '），隐患归档闭环');
    save(d);
    return { stage: 'closed' };
  }

  function verifyBack(d, id, reason) {
    if (!isAdminRole(d.role)) return deny('ROLE_NOT_ALLOWED', '仅域管理员与园区负责人可退回整改');
    const h = findHazard(d, id);
    if (!h) return deny('HAZARD_NOT_FOUND', '单据不存在');
    if (h.level !== 'A' && !isManagerRole(d.role)) {
      return deny('ROLE_NOT_ALLOWED', 'B 级隐患由域管理员处理，园区负责人只终审 A 级');
    }
    if (!canTransit(h, 'back')) {
      return deny('BAD_TRANSIT', h.status === 'closed' ? '该单据已闭环归档，不可退回重开' : '当前状态不可退回');
    }
    h.status = 'back';
    touchHazard(h);
    h.backAt = now();
    h.backReason = String(reason || '').trim();
    // 退回要通知到上报人：否则网格员只能靠口头知道，第 ⑥ 节点在界面上没有入口
    pushMsg(d, h.user, '隐患退回整改',
      '单据 ' + id + '（' + (h.point || '') + '）已退回：' + (h.backReason || '请按要求整改后重新上报') + '。请在「隐患验收」页填写整改说明后重新上报。',
      id);
    log(d, id + ' 退回整改' + (h.backReason ? '（' + h.backReason + '）' : ''));
    save(d);
    return {};
  }

  function reReport(d, id, note, photo) {
    const h = findHazard(d, id);
    if (!h) return deny('HAZARD_NOT_FOUND', '单据不存在');
    /* 0.4.7.7 修复：与 verifyPass 对齐，签字/整改两侧都按剥离渠道后缀后的真名比对，
       否则经访客通道上报的本人既不能签字、也不能自行整改重报（单子卡死在 back） */
    if (stripChannelSuffix(h.user) !== stripChannelSuffix(d.currentUser)) return deny('NOT_REPORTER', '只有原上报人可重新上报');
    if (!canTransit(h, 'wait')) {
      return deny('BAD_TRANSIT', h.status === 'closed' ? '该单据已闭环归档，不可重新上报' : '当前状态不可重新上报');
    }
    const s = String(note || '').trim();
    if (s.length < REPAIR_MIN_LEN) {
      return deny('NOTE_TOO_SHORT', '整改说明不少于 ' + REPAIR_MIN_LEN + ' 个字（当前 ' + s.length + ' 字）');
    }
    const gap = now() - (h.backAt || 0);
    if (h.backAt && gap < REPAIR_MIN_GAP) {
      const left = Math.ceil((REPAIR_MIN_GAP - gap) / 60000);
      return deny('TOO_SOON', '自复最短间隔 5 分钟，还需等待约 ' + left + ' 分钟');
    }
    // S3 改屏规则（2026-11-30 确认）：A 级重报必须附整改后照片 ≥1 张，与验收侧拦截成对
    const ph = String(photo || '').trim();
    if (h.level === 'A' && !ph) {
      return deny('NO_PHOTO', 'A 级整改重报需附整改后照片 ≥1 张');
    }
    h.status = 'wait';
    touchHazard(h);
    h.repairNote = s;
    h.rephoto = ph;
    h.reReportAt = now();
    if (d.flowStep < 6) d.flowStep = 6;
    log(d, id + ' 整改后重新上报' + (ph ? '（附整改照片）' : ''));
    save(d);
    return {};
  }
  return { reportHazard, reportGuest, touchHazard, findHazard, stripChannelSuffix, canTransit, verifyPass, verifyBack, reReport };
};
