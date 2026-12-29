'use strict';

module.exports = function create(services) {
  const { ROLE, REASON_DICT, reasonAllow, itemsFor, deny, now, save, log, findPoint, scanValid, recalc, stamp, ymd, ymdDash } = services;

  /* std 为点位类别码（402/403/406）：消防点检在 biz='fire' 内按 std 取子模板，
     未传 std 时沿用消火栓 c 系，保持历史调用兼容。 */
  function checklist(biz, std) {
    const groups = [];
    itemsFor(biz, std).forEach(function (x) {
      let g = groups.filter(function (y) { return y.g === x.g; })[0];
      if (!g) { g = { g: x.g, open: true, items: [] }; groups.push(g); }
      g.items.push({ id: x.id, lv: x.lv, t: x.t, on: false });
    });
    return groups;
  }
  function itemIds(biz, std) { return itemsFor(biz, std).map(function (x) { return x.id; }); }
  function needPhoto(biz, std) { return itemsFor(biz, std).some(function (x) { return x.lv === 'A'; }); }

  function submitCheck(d, code, checkedIds, photo, pic, reasons) {
    if (d.role === ROLE.GUEST) return deny('NOT_REGISTERED', '身份未登记，不能点检。请先完成身份登记');
    if (d.role !== ROLE.WORKER) return deny('ROLE_NOT_ALLOWED', '域管理员不执行点检');
    const r = findPoint(d, code);
    if (!r) return deny('POINT_NOT_FOUND', '二维码未登记：' + code);
    if (r.area.disabled) return deny('AREA_DISABLED', '该点位所属区域已停用，禁止点检');
    if (r.point.disabled) return deny('POINT_DISABLED', '该点位已停用，禁止点检');
    if (r.point.owner !== d.currentUser) {
      return deny('OWNER_MISMATCH', '责任人校验失败，该点位指派给 ' + (r.point.owner || '未指派'));
    }
    if (!scanValid(d, code)) {
      return deny('NOT_SCANNED', '未取到本点位扫码会话，请现场扫码后提交（会话 30 分钟内有效）');
    }
    if (!Array.isArray(checkedIds)) return deny('ITEMS_INVALID', '检查项数据格式不正确');

    const std = r.point.std || '';       // 消防点检子模板按类别码细分（402/403/406）
    const need = itemIds(r.point.biz, std);   // 检查项按点位类别取清单（消防 c/m/p 系 / 培训 t 系等）
    const uniq = checkedIds.filter(function (v, i, a) { return typeof v === 'string' && a.indexOf(v) === i; });
    const extra = uniq.filter(function (id) { return need.indexOf(id) < 0; });
    if (extra.length) return deny('ITEMS_INVALID', '检查项集合与标准清单不一致（多出 ' + extra.length + ' 项）');
    /* 2026-12-16 用户裁定：取消「全部勾选才能提交」，检查项按现场实际勾选，
       未勾项即未确认，不再拦截提交；清单外项仍拦截（上句）。
       异常原因标签（点检页「异常」手风琴多选）只留在点检记录里，不进入隐患单。 */
    /* 2026-12-16：标签按点位 biz 的检查项配置校验（reasonAllow 由 biz-data 的
       REASON_BY_ITEM 派生），跨类别标签不入库；全局 REASON_DICT 保留兼容旧数据。 */
    const allow = reasonAllow ? reasonAllow(r.point.biz, std) : REASON_DICT;
    const rs = Array.isArray(reasons)
      ? reasons.filter(function (v, i, a) {
          return typeof v === 'string' && allow.indexOf(v) >= 0 && a.indexOf(v) === i;
        })
      : [];

    const key = code + '@' + ymd();          /* 0.4.7.1：此值即记录主键 id，不再另存 key */
    const dup = d.checks.filter(function (c) { return (c.id || c.key) === key; })[0];
    if (dup) return deny('DUPLICATE_CHECK', '该点位 ' + dup.time + ' 已提交点检记录，同一自然日不可重复入账');

    if (needPhoto(r.point.biz, std) && !photo) return deny('PHOTO_REQUIRED', 'A 级项必须拍照取证后才能提交');
    if (needPhoto(r.point.biz, std) && !pic) return deny('PHOTO_REQUIRED', '未取到照片文件，请重新拍摄');

    d.checks.unshift({
      id: key, code: code,
      point: r.point.n, area: r.area.key,
      user: d.currentUser, role: d.role,
      items: uniq.slice(), total: need.length,
      reasons: rs,
      photo: !!photo, pic: photo ? (pic || '') : '',
      time: stamp(), day: ymdDash(),
      updatedAt: now(), _v: 1,
    });
    r.point.done = true;
    r.point.last = ymdDash();
    recalc(r.area);
    if (d.flowStep < 5) d.flowStep = 5;
    log(d, '点检记录入账 ' + code + '（勾选 ' + uniq.length + '/' + need.length + ' 项' + (photo ? ' + 1 张照片' : '') + '）');
    save(d);
    return {};
  }

  return { checklist, itemIds, needPhoto, submitCheck };
};
