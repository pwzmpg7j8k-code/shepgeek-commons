/* 只读聚合（独立分包内自带，不得 require 主包代码）。
   与主包 utils/stats.js 同源：数据读取键、归类规则、统计口径保持一致。
   改动任一侧时需同步另一侧。 */
const KEY = 'yxa_park_patrol';
const LEGACY_KEYS = ['yxa_park_patrol_v037', 'yxa_park_patrol_v036'];

function isObj(x) { return x && typeof x === 'object' && !Array.isArray(x); }

function load() {
  let d = null;
  try { d = wx.getStorageSync(KEY); } catch (e) { d = null; }
  for (let i = 0; i < LEGACY_KEYS.length && !isObj(d); i++) {
    try { const old = wx.getStorageSync(LEGACY_KEYS[i]); if (isObj(old)) d = old; } catch (e) { /* 忽略 */ }
  }
  if (!isObj(d)) return null;
  return mergeCheckShards(d);
}

/* ---------- 0.4.7.12：点检记录分片（与主包 utils/store.js 同一套键与窗口） ----------
   主包已把 checks 按半月分片（yxa_checks_YYYY-MM-H1/H2）存放，主键里 checks 为空。
   本模块独立分包不能 require 主包，这里按同一规则读回；窗口取当月 + 上月，
   与主包加载窗口一致（更早分片留在本机磁盘，不在内存，故本模块也不加载）。 */
const CHECK_SHARD_PREFIX = 'yxa_checks_';
function pad2(n) { return ('0' + n).slice(-2); }
function shardWindow() {
  const t = new Date(), out = [];
  for (let i = 0; i < 2; i++) {
    const m = new Date(t.getFullYear(), t.getMonth() - i, 1);
    const ym = m.getFullYear() + '-' + pad2(m.getMonth() + 1);
    out.push(ym + '-H1', ym + '-H2');
  }
  return out;
}
function mergeCheckShards(d) {
  const list = [], seen = {};
  (Array.isArray(d.checks) ? d.checks : []).forEach(function (c) {
    if (!isObj(c)) return;
    const k = c.id || c.key || '';
    if (k) { if (seen[k]) return; seen[k] = 1; }
    list.push(c);
  });
  shardWindow().forEach(function (p) {
    let s = null;
    try { s = wx.getStorageSync(CHECK_SHARD_PREFIX + p); } catch (e) { s = null; }
    ((isObj(s) && Array.isArray(s.list)) ? s.list : []).forEach(function (c) {
      if (!isObj(c)) return;
      const k = c.id || c.key || '';
      if (k) { if (seen[k]) return; seen[k] = 1; }
      list.push(c);
    });
  });
  d.checks = list;
  return d;
}

const FEED_RULES = [
  ['点检记录入账', '点检', '#2f7de1'],
  ['隐患上报', '上报', '#ef4444'],
  ['整改后重新上报', '重报', '#8b5cf6'],
  ['验收通过', '验收', '#0d8a5f'],
  ['退回整改', '退回', '#f59e0b'],
  ['整片指派给', '指派', '#8b5cf6'],
  ['改派给', '指派', '#8b5cf6'],
  ['已催办', '催办', '#f59e0b'],
  ['取消催办', '催办', '#9aa2b1'],
  ['扫码识别', '扫码', '#6b7486'],
];

function feedType(text) {
  for (let i = 0; i < FEED_RULES.length; i++) {
    if (text.indexOf(FEED_RULES[i][0]) >= 0) return FEED_RULES[i];
  }
  return null;
}

function dateKey(ms) {
  const dt = new Date(ms || Date.now());
  return dt.getFullYear() + '-' + ('0' + (dt.getMonth() + 1)).slice(-2) + '-' + ('0' + dt.getDate()).slice(-2);
}

function myRecords(d) {
  const me = d.currentUser || '';
  const feed = [];
  /* 0.4.7.1：日志已结构化，直接按字段取，不再解析字符串 */
  (d.logs || []).forEach(function (lg) {
    if (!lg || typeof lg !== 'object') return;
    if (lg.user !== me) return;
    const at = String(lg.at || '');
    const ft = feedType(lg.text || '');
    feed.push({ day: at.slice(0, 10), time: at.slice(11, 16), text: lg.text || '', type: ft ? ft[1] : '其他' });
  });
  const docs = (d.hazards || [])
    .filter(function (h) { return h.user === me || h.verifiedBy === me; })
    .map(function (h) {
      return {
        id: h.id, level: h.level, point: h.point, desc: h.desc,
        status: h.status === 'closed' ? '已闭环' : (h.status === 'back' ? '已退回' : '待验收'),
        roleText: h.verifiedBy === me && h.user !== me ? '本人销项' : (h.user === me ? '本人上报' : '本人经手'),
        detailPath: 'pages/stats/stats',
      };
    });
  return {
    user: me,
    sum: {
      checks: feed.filter(function (f) { return f.type === '点检'; }).length,
      report: feed.filter(function (f) { return f.type === '上报'; }).length,
      verify: feed.filter(function (f) { return f.type === '验收'; }).length,
      assign: feed.filter(function (f) { return f.type === '指派'; }).length,
    },
    feed: feed.slice(0, 30),
    docs: docs.slice(0, 30),
    total: feed.length,
  };
}

function overview(d) {
  let should = 0, done = 0;
  const areas = [];
  (d.areas || []).forEach(function (a) {
    if (a.disabled) return;
    should += a.should; done += a.done;
    areas.push({
      key: a.key, owner: a.owner || '未指派', done: a.done, should: a.should,
      pct: a.should ? Math.round(a.done * 100 / a.should) : 0,
    });
  });
  const hs = d.hazards || [];
  const st = { wait: 0, back: 0, closed: 0 };
  const lv = { A: 0, B: 0 };
  let over = 0;
  hs.forEach(function (h) {
    if (st[h.status] !== undefined) st[h.status]++;
    if (lv[h.level] !== undefined) lv[h.level]++;
  });
  (d.areas || []).forEach(function (a) { if (!a.disabled) over += (a.over || 0); });
  const trend = [];
  const today = new Date();
  for (let i = 6; i >= 0; i--) {
    const dt = new Date(today.getTime() - i * 86400000);
    const key = dateKey(dt.getTime());
    trend.push({
      label: (dt.getMonth() + 1) + '/' + dt.getDate(),
      checks: (d.checks || []).filter(function (x) { return x.day === key; }).length,
      hazards: hs.filter(function (x) { return dateKey(x.reportAt) === key; }).length,
    });
  }
  return {
    rate: should ? Math.round(done * 100 / should) : 0,
    closeRate: hs.length ? Math.round(hs.filter(function (h) { return h.status === 'closed'; }).length * 100 / hs.length) : 0,
    overdue: over,
    wait: hs.filter(function (h) { return h.status === 'wait' || h.status === 'back'; }).length,
    hazardTotal: hs.length,
    level: lv, status: st, areas: areas, trend: trend,
  };
}

function openAHazards(d) {
  return (d.hazards || [])
    .filter(function (h) { return h.level === 'A' && h.status !== 'closed'; })
    .map(function (h) {
      return {
        id: h.id, point: h.point, desc: h.desc,
        status: h.status === 'back' ? '已退回待整改' : '待验收',
        reportDay: dateKey(h.reportAt),
        detailPath: 'pages/stats/stats',
      };
    });
}

module.exports = {
  load: load, myRecords: myRecords, overview: overview,
  openAHazards: openAHazards, dateKey: dateKey,
};
