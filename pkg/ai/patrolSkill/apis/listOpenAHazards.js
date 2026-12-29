/* 查询 A 级隐患未销项清单（未闭环的 A 级单） */
const read = require('../lib/read.js');

module.exports = async function listOpenAHazards() {
  const d = read.load();
  if (!d) {
    return {
      isError: false,
      content: [{ type: 'text', text: '当前还没有巡查台账数据，无 A 级隐患记录。' }],
      structuredContent: { items: [], total: 0 },
    };
  }
  const items = read.openAHazards(d);
  if (!items.length) {
    return {
      isError: false,
      content: [{ type: 'text', text: '目前没有未销项的 A 级隐患，全部已闭环。' }],
      structuredContent: { items: [], total: 0 },
    };
  }
  const lines = ['未销项 A 级隐患 ' + items.length + ' 单：'];
  items.forEach(function (x, i) {
    lines.push((i + 1) + '. ' + x.id + ' · ' + x.point + '（' + x.status + '，上报日 ' + x.reportDay + '）');
  });
  return {
    isError: false,
    content: [{ type: 'text', text: lines.join('\n') }],
    structuredContent: { items: items, total: items.length },
  };
};
