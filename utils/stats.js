/* 我的记录（管理员个人足迹）+ 查询统计（园区台账）聚合逻辑
   纯函数，不依赖页面；页面与回归（verify038）共用同一实现。 */
const store = require('./store.js');

/* ---------------- 我的记录 ---------------- */

// 操作日志按关键字归类：[关键词, 类型名, 颜色]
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

function myRecords(d) {
  const me = d.currentUser;
  const feed = [];
  /* 0.4.7.1：日志已结构化，直接按字段取，不再解析字符串 */
  d.logs.forEach(function (lg) {
    if (!lg || typeof lg !== 'object') return;
    if (lg.user !== me) return;
    const at = String(lg.at || '');
    const day = at.slice(0, 10);
    const time = at.slice(11, 16);
    const ft = feedType(lg.text || '');
    feed.push({ day: day, time: time, text: lg.text || '', type: ft ? ft[1] : '其他', color: ft ? ft[2] : '#9aa2b1' });
  });
  const docs = d.hazards
    .filter(function (h) { return h.user === me || h.verifiedBy === me; })
    .map(function (h) {
      return {
        id: h.id, level: h.level, point: h.point, desc: h.desc,
        status: h.status === 'closed' ? '已闭环' : (h.status === 'back' ? '已退回' : '待验收'),
        cls: h.status === 'closed' ? 'ok' : (h.status === 'back' ? 'warn' : 'go'),
        roleText: h.verifiedBy === me && h.user !== me ? '本人销项' : (h.user === me ? '本人上报' : '本人经手'),
      };
    });
  return {
    feed: feed, docs: docs,
    sum: {
      checks: feed.filter(function (f) { return f.type === '点检'; }).length,
      report: feed.filter(function (f) { return f.type === '上报'; }).length,
      verify: feed.filter(function (f) { return f.type === '验收'; }).length,
      assign: feed.filter(function (f) { return f.type === '指派'; }).length,
    },
    empty: !feed.length && !docs.length,
  };
}

/* ---------------- 查询统计 ---------------- */

function dateKey(ms) {
  const dt = new Date(ms || Date.now());
  return dt.getFullYear() + '-' + ('0' + (dt.getMonth() + 1)).slice(-2) + '-' + ('0' + dt.getDate()).slice(-2);
}

function overview(d) {
  // 顶部四卡
  const rate = store.doneRate(d);          // 完成率（分母不含停用区）
  const close = store.closeRate(d);        // 隐患闭环率
  const overdue = store.overdueCount(d);   // 超期未检
  const wait = store.hazardWait(d);        // 待处理隐患

  // 区域完成率（只列启用区域）
  const areas = d.areas
    .filter(function (a) { return !a.disabled; })
    .map(function (a) {
      return {
        key: a.key, owner: a.owner || '未指派',
        done: a.done, should: a.should,
        pct: a.should ? Math.round(a.done * 100 / a.should) : 0,
      };
    });

  // 隐患分布：等级 / 状态
  const lv = { A: 0, B: 0 };
  const st = { wait: 0, back: 0, closed: 0 };
  d.hazards.forEach(function (h) {
    if (lv[h.level] !== undefined) lv[h.level]++;
    if (st[h.status] !== undefined) st[h.status]++;
  });

  // A 级未销项清单
  const aOpen = d.hazards
    .filter(function (h) { return h.level === 'A' && h.status !== 'closed'; })
    .map(function (h) {
      return {
        id: h.id, point: h.point, desc: h.desc,
        status: h.status === 'back' ? '已退回待整改' : '待验收',
        day: dateKey(h.reportAt),
      };
    });

  // 近 7 天趋势：点检入账数 / 隐患上报数
  const trend = [];
  const today = new Date();
  let max = 0;
  for (let i = 6; i >= 0; i--) {
    const dt = new Date(today.getTime() - i * 86400000);
    const key = dateKey(dt.getTime());
    const c = d.checks.filter(function (x) { return x.day === key; }).length;
    const h = d.hazards.filter(function (x) { return dateKey(x.reportAt) === key; }).length;
    max = Math.max(max, c, h);
    trend.push({ key: key, label: (dt.getMonth() + 1) + '/' + dt.getDate(), c: c, h: h });
  }
  trend.forEach(function (t) {
    t.cPct = max ? Math.round(t.c * 100 / max) : 0;
    t.hPct = max ? Math.round(t.h * 100 / max) : 0;
  });

  return { rate: rate, close: close, overdue: overdue, wait: wait, areas: areas, lv: lv, st: st, aOpen: aOpen, trend: trend, max: max };
}

module.exports = {
  FEED_RULES: FEED_RULES, myRecords: myRecords, overview: overview,
  dateKey: dateKey,
};
