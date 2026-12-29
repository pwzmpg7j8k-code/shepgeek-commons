'use strict';

/* 产品模块与首页入口目录（v1）。此目录定义归属，不授予云端权限。 */
const modules = {
  B01: { id: 'B01', name: '消防点检', kind: 'core', maturity: 'active' },
  B02: { id: 'B02', name: '安全检查', kind: 'core', maturity: 'partial' },
  B03: { id: 'B03', name: '设备管理', kind: 'core', maturity: 'planned' },
  B04: { id: 'B04', name: '隐患管理', kind: 'core', maturity: 'active' }
};

/* 首页 key 对应当前页面 GRID9；入口可用状态仍由页面和园区配置共同决定。 */
const items = {
  fire_equipment: { id: 'fire_equipment', moduleId: 'B01', name: '消防器材点检', entryKey: 'fire', biz: ['fire'], maturity: 'active' },
  warehouse_handling: { id: 'warehouse_handling', moduleId: 'B02', name: '仓储装卸检查', entryKey: 'store', biz: ['warehouse'], maturity: 'template' },
  related_party_safety: { id: 'related_party_safety', moduleId: 'B02', name: '相关方安全检查', entryKey: 'key', biz: ['tenant', 'contractor'], maturity: 'template' },
  power_distribution: { id: 'power_distribution', moduleId: 'B02', name: '配电设施检查', entryKey: 'elec', biz: ['electric_room', 'electric_cab'], maturity: 'template' },
  dormitory_catering: { id: 'dormitory_catering', moduleId: 'B02', name: '宿舍餐饮检查', entryKey: 'dorm', biz: ['dorm', 'dining'], maturity: 'template' },
  /* 2026-12-28 用户裁定：特种设备检查及其检查内容整体转入 B03 设备管理，检查项与点位类别不变 */
  special_equipment_inspection: { id: 'special_equipment_inspection', moduleId: 'B03', name: '特种设备检查', entryKey: 'spec', biz: ['forklift', 'lift', 'vessel'], maturity: 'template' },
  hazard_lifecycle: { id: 'hazard_lifecycle', moduleId: 'B04', name: '隐患治理闭环', entryKey: 'verify', maturity: 'active' },
  equipment_ledger: { id: 'equipment_ledger', moduleId: 'B03', name: '设备资产台账', entryKey: '', maturity: 'planned' }
};

/* 非四大核心模块入口：不得伪归到某个模块；归属完成业务盘点后再定。 */
const auxiliary = {
  hazardous_work: { id: 'hazardous_work', name: '危险作业', entryKey: 'hazop', kind: 'extension', maturity: 'review' },
  safety_training: { id: 'safety_training', name: '安全培训', entryKey: 'train', kind: 'extension', maturity: 'review' },
  emergency_plan: { id: 'emergency_plan', name: '应急预案', entryKey: 'plan', kind: 'extension', maturity: 'planned' },
  daily_report: { id: 'daily_report', name: '巡检日报', entryKey: 'report', kind: 'platform', maturity: 'active' },
  point_ledger: { id: 'point_ledger', name: '点位台账', entryKey: 'member', kind: 'platform', maturity: 'active' }
};

Object.keys(modules).forEach(id => Object.freeze(modules[id]));
Object.keys(items).forEach(id => {
  if (Array.isArray(items[id].biz)) Object.freeze(items[id].biz);
  Object.freeze(items[id]);
});
Object.keys(auxiliary).forEach(id => Object.freeze(auxiliary[id]));

module.exports = Object.freeze({ modules: Object.freeze(modules), items: Object.freeze(items), auxiliary: Object.freeze(auxiliary) });
