/**
 * 模块3：点检卡注册与版本管理
 * 云端基础字典 + V3.0 五列录入；公共卡按需组装与版本固定引用；增卡不改基座；历史不可被新版覆盖。
 */
'use strict';
const { V3_HEADER, clone, sha, assert, now } = require('./core.js');
const { isNonEmptyString } = require('./contract.js');

function validItems(items) {
  return Array.isArray(items) && items.length > 0 && items.every(x =>
    x && typeof x.id === 'string' && x.id && typeof x.t === 'string' && x.t && ['A', 'B', 'C'].includes(x.lv));
}

function createCards(ctx, auth) {
  function registerDictionary(authCtx, dict) {
    if (!dict || !Array.isArray(dict.buildings) || !dict.buildings.length) return { ok: false, error: 'INVALID_DICTIONARY' };
    return auth.guard(authCtx, 'registerDictionary', 'point_import', pid => {
      ctx.parks[pid].layout = clone(dict);
      return { ok: true, parkId: pid, buildings: dict.buildings.length };
    });
  }

  /** V3.0 五列严格契约；拒绝七列等旧/非授权表头 */
  function parseV3(authCtx, csvText) {
    const lines = String(csvText || '').replace(/\r/g, '').split('\n').filter(Boolean);
    const head = lines[0].split(',').map(s => s.trim());
    if (head.join(',') !== V3_HEADER.join(',')) return { ok: false, error: 'HEADER_MISMATCH', got: head };
    return auth.guard(authCtx, 'parseV3', 'point_import', pid => {
      const layout = ctx.parks[pid].layout;
      const seen = ctx.coll(pid, 'point_index').map(d => d.displayCode);
      const added = [];
      for (let i = 1; i < lines.length; i++) {
        const [bn, zn, cat, name, code] = lines[i].split(',').map(s => s.trim());
        const b = layout.buildings.find(x => x.name === bn || x.code === bn);
        const z = b && (b.zones || []).find(x => x[0] === zn || x[1] === zn);
        if (!b || !z || !cat || !name || !code) return { ok: false, error: 'VALIDATION_FAIL', line: i };
        if (seen.indexOf(code) >= 0) return { ok: false, error: 'DUPLICATE_DISPLAY_CODE', code };
        seen.push(code);
        const id = 'PT-' + pid + '-' + String(added.length + ctx.coll(pid, 'point_index').length + 1).padStart(4, '0');
        added.push({ id, parkId: pid, displayCode: code, building: b.code, zone: z[0], category: cat, name, at: now() });
      }
      added.forEach(d => ctx.coll(pid, 'point_index').push(d));
      return { ok: true, parkId: pid, added };
    });
  }

  /** 公共卡按 cardKey + version 只追加不覆盖；active 必须严格为 true 才允许发布 */
  function publishCard(authCtx, cardKey, version, items, active) {
    if (active !== true) return { ok: false, error: 'CARD_NOT_ACTIVATED' };
    if (!isNonEmptyString(cardKey) || !isNonEmptyString(version) || !validItems(items)) {
      return { ok: false, error: 'CARD_VERSION_INVALID' };
    }
    return auth.guard(authCtx, 'publishCard', 'card_publish', pid => {
      if (!ctx.cards[cardKey]) ctx.cards[cardKey] = {};
      if (ctx.cards[cardKey][version]) return { ok: false, error: 'CARD_VERSION_IMMUTABLE', cardKey, version };
      ctx.cards[cardKey][version] = { items: clone(items), publishedAt: now(), publishedBy: authCtx.openid };
      ctx.log({ action: 'cardPublished', parkId: pid, cardKey, version, hash: sha(ctx.cards[cardKey][version].items) });
      return { ok: true, parkId: pid, cardKey, version };
    });
  }

  function subscribe(authCtx, cardKey, version) {
    if (!isNonEmptyString(cardKey) || !isNonEmptyString(version)) {
      return { ok: false, error: 'CARD_VERSION_INVALID' };
    }
    return auth.guard(authCtx, 'cardSubscribe', 'park_write', pid => {
      if (!ctx.cards[cardKey] || !ctx.cards[cardKey][version]) return { ok: false, error: 'CARD_VERSION_INVALID' };
      if (!ctx.subs[pid]) ctx.subs[pid] = {};
      const from = ctx.subs[pid][cardKey] || null;
      ctx.subs[pid][cardKey] = version;
      ctx.log({ action: 'cardSubscribed', parkId: pid, cardKey, from, to: version });
      return { ok: true, parkId: pid, cardKey, from, to: version };
    });
  }

  /** 园区按需组装与版本固定引用 */
  function compose(parkId) {
    if (!ctx.parks[parkId]) return { ok: false, error: 'PARK_NOT_PROVISIONED' };
    const out = {};
    Object.keys(ctx.subs[parkId] || {}).forEach(cardKey => {
      const ver = ctx.subs[parkId][cardKey];
      out[cardKey] = { version: ver, items: clone(ctx.cards[cardKey][ver].items) };
    });
    return { ok: true, parkId, cards: out };
  }

  /** 检查记录固化当时卡版本与条款快照，后续升级/回退均不改写历史 */
  function recordCheck(authCtx, cardKey, note) {
    if (!isNonEmptyString(cardKey)) return { ok: false, error: 'CARD_NOT_SUBSCRIBED', cardKey };
    return auth.guard(authCtx, 'recordCheck', 'park_write', pid => {
      const ver = ctx.subs[pid] && ctx.subs[pid][cardKey];
      if (!ver || !ctx.cards[cardKey] || !ctx.cards[cardKey][ver]) return { ok: false, error: 'CARD_NOT_SUBSCRIBED', cardKey };
      const rec = {
        id: 'CHK-' + pid + '-' + String(ctx.coll(pid, 'pp_checks').length + 1).padStart(4, '0'),
        parkId: pid, cardKey, cardVersion: ver, itemsSnapshot: clone(ctx.cards[cardKey][ver].items),
        by: authCtx.openid, note: note || '', at: now(),
      };
      ctx.coll(pid, 'pp_checks').push(rec);
      ctx.appendChange(pid, 'pp_checks', 'add', rec.id, rec);
      return { ok: true, record: clone(rec) };
    });
  }

  function history(parkId) { return clone(ctx.coll(parkId, 'pp_checks')); }
  function derivedStats(parkId) {
    // 统计从原始记录派生，不写入统计字段
    const list = ctx.coll(parkId, 'pp_checks');
    return { parkId, checkCount: list.length, versions: list.map(r => r.cardVersion) };
  }
  function cardHash(cardKey, version) { return sha(ctx.cards[cardKey][version].items); }

  return { registerDictionary, parseV3, publishCard, subscribe, compose, recordCheck, history, derivedStats, cardHash };
}

module.exports = { createCards, validItems };
