/* 注册巡查 AI SKILL 的全部原子接口
   0.4.7.7 修复：低版本基础库不存在 wx.modelContext 时，原顶层直接调用会抛异常并中断分包加载，
   现改为能力探测 + try/catch 保护，不影响小程序整体启动，仅 AI 助手功能降级不可用。 */
const getOverview = require('./apis/getOverview');
const listOpenAHazards = require('./apis/listOpenAHazards');
const getMyRecords = require('./apis/getMyRecords');

(function registerPatrolSkill() {
  try {
    if (!wx.modelContext || typeof wx.modelContext.createSkill !== 'function') {
      console.warn('[patrolSkill] 当前基础库不支持 wx.modelContext，AI 助手功能不可用');
      return;
    }
    const skill = wx.modelContext.createSkill('pkg/ai/patrolSkill');
    skill.registerAPI('getOverview', getOverview);
    skill.registerAPI('listOpenAHazards', listOpenAHazards);
    skill.registerAPI('getMyRecords', getMyRecords);
  } catch (e) {
    console.warn('[patrolSkill] AI SKILL 注册失败，不影响小程序其他功能：', e);
  }
})();
