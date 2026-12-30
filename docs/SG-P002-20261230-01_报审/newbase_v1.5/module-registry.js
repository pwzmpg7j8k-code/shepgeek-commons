/**
 * V1.5 新基座积木式模块注册与策略准入
 * 对齐项目既有积木链：module-config（开关/清单）→ module-registry（能力注册）→ module-policy（策略准入）。
 * 本文件只做新基座模块的注册与装配，不修改 0.4.7.55 既有 B01–B04 链路。
 */
'use strict';
const { createContext, CAPABILITIES, ROLES } = require('./core.js');
const { createAuth } = require('./m1-auth.js');
const { createRouter } = require('./m2-router.js');
const { createCards } = require('./m3-cards.js');
const { createData } = require('./m4-data.js');
const { createScheduler, RECOVERY_TARGETS } = require('./m5-scheduler.js');

const MODULE_MANIFEST = [
  { id: 'm1', name: '身份与园区权限', file: 'm1-auth.js', dependsOn: [],
    interfaces: ['registerPark', 'registerIdentity', 'scopedPark', 'authorize', 'guard', 'parkIdsOf'] },
  { id: 'm2', name: '统一扫码入口与服务路由', file: 'm2-router.js', dependsOn: ['m1'],
    interfaces: ['makeQrPayload', 'verifyQrPayload', 'publishRouteTable', 'verifyRouteTable', 'resolve', 'verifyWxCloudBinding'] },
  { id: 'm3', name: '点检卡注册与版本管理', file: 'm3-cards.js', dependsOn: ['m1'],
    interfaces: ['registerDictionary', 'parseV3', 'publishCard', 'subscribe', 'compose', 'recordCheck', 'history', 'derivedStats'] },
  { id: 'm4', name: '数据存储同步与独立备份', file: 'm4-data.js', dependsOn: ['m1'],
    interfaces: ['importTransactional', 'submitRecord', 'pendingConflicts', 'blockIfUnresolved', 'adjudicate', 'pull', 'push', 'backupPark', 'restorePark'] },
  { id: 'm5', name: '任务调度与主备容灾', file: 'm5-scheduler.js', dependsOn: ['m1'],
    interfaces: ['takeToken', 'enqueue', 'lease', 'checkLease', 'submitLeased', 'failover', 'failback', 'consistentSwitch', 'staggeredUpgrade', 'classifyFault'] },
];

function createBase(name) {
  const ctx = createContext(name);
  const auth = createAuth(ctx);
  const router = createRouter(ctx, auth);
  const cards = createCards(ctx, auth);
  const data = createData(ctx, auth);
  const scheduler = createScheduler(ctx, auth);
  return { ctx, auth, router, cards, data, scheduler, manifest: MODULE_MANIFEST, RECOVERY_TARGETS };
}

/** 策略准入：按园区运行形态与订阅生成可见能力 flags，不绕过统一守卫 */
function policyFlags(base, parkId) {
  const p = base.ctx.parks[parkId];
  if (!p) return { allowed: false, reason: 'PARK_NOT_PROVISIONED' };
  return {
    allowed: true,
    parkId, group: p.group, mode: p.mode,
    flags: {
      v3Import: true,
      cardCompose: Object.keys(base.ctx.subs[parkId] || {}).length > 0,
      conflictAdjudication: true,
      independentBackup: true,
      dedicatedProvisionReserved: p.mode === 'dedicated',
      standbyFailover: true,
    },
    capabilities: Object.keys(CAPABILITIES),
    roles: Object.values(ROLES),
  };
}

/** 与 0.4.7.55 既有可复用代码/概念清单（只读映射，不改动旧实现） */
const REUSE_MAP = {
  'utils/store.js': '版本号、本地缓存与园区上下文分键概念（新基座按 parkId/账号/设备重新分键）',
  'utils/data-hub.js': '16 类别码与园区字典概念（新基座云端基础字典＋V3 五列）',
  'utils/biz-data.js': '12 类业务与检查项映射概念（新基座公共卡按需组装）',
  'utils/point-tool.js': 'V3.0 五列导入契约、显示编号与内部标识解耦',
  'utils/module-config.js → module-registry.js → module-policy.js': '积木式开关→能力注册→策略准入链路（新基座在本目录对齐，不绕过）',
  'cloudfunctions/{roster,whoami,sync,datahub}/index.js': '身份链路、服务端限域、同步与数据接口设计参考；本轮独立分支不改动既有云函数',
};

module.exports = { MODULE_MANIFEST, REUSE_MAP, createBase, policyFlags };
