/* 查询园区整体台账：完成率 / 闭环率 / 超期 / 待处理 / 区域进度 / 近 7 天趋势 */
const read = require('../lib/read.js');

module.exports = async function getOverview() {
  const d = read.load();
  if (!d) {
    return {
      isError: false,
      content: [{ type: 'text', text: '当前还没有巡查台账数据，请先在小程序内完成指派或点检后再查询。' }],
      structuredContent: { empty: true },
    };
  }
  const o = read.overview(d);
  const lines = [
    '园区巡查台账概览：',
    '· 点检完成率 ' + o.rate + '%，隐患闭环率 ' + o.closeRate + '%',
    '· 超期未检 ' + o.overdue + ' 处，待处理隐患 ' + o.wait + ' 单（共 ' + o.hazardTotal + ' 单）',
    '· A 级隐患 ' + o.level.A + ' 单，B 级 ' + o.level.B + ' 单',
    '· 启用区域 ' + o.areas.length + ' 个：' + o.areas.map(function (a) {
      return a.key + ' ' + a.pct + '%';
    }).join('，'),
  ];
  return {
    isError: false,
    content: [{ type: 'text', text: lines.join('\n') }],
    structuredContent: o,
  };
};
