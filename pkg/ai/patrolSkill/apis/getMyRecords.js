/* 查询当前登录人的操作足迹与经手隐患单 */
const read = require('../lib/read.js');

module.exports = async function getMyRecords() {
  const d = read.load();
  if (!d || !(d.currentUser)) {
    return {
      isError: false,
      content: [{ type: 'text', text: '还没有登录账号，请先在小程序内选择账号后再查询个人记录。' }],
      structuredContent: { empty: true },
    };
  }
  const r = read.myRecords(d);
  if (!r.total && !r.docs.length) {
    return {
      isError: false,
      content: [{ type: 'text', text: '「' + r.user + '」还没有操作记录。' }],
      structuredContent: r,
    };
  }
  const lines = [
    '「' + r.user + '」的操作足迹：',
    '· 点检 ' + r.sum.checks + ' 次，上报隐患 ' + r.sum.report + ' 单，验收销项 ' + r.sum.verify + ' 单，指派 ' + r.sum.assign + ' 次',
  ];
  r.docs.forEach(function (x) {
    lines.push('· ' + x.id + ' ' + x.level + ' 级 · ' + x.point + ' · ' + x.status + '（' + x.roleText + '）');
  });
  return {
    isError: false,
    content: [{ type: 'text', text: lines.join('\n') }],
    structuredContent: r,
  };
};
