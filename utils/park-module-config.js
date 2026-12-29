'use strict';

const catalog = require('./module-catalog');

/*
 * 本地首版兼容配置：仅 P001 有当前试点配置。它不代表云端授权或多园区隔离。
 * 状态 ready/template/planned/review 描述成熟度；enabled 控制是否纳入园区菜单策略。
 * 现有页面尚未接入本文件前，保持 0.4.7.37 行为不变。
 */
const CONFIGS = {
  P001: {
    schemaVersion: 1,
    parkId: 'P001',
    configVersion: 1,
    modules: {
      B01: { enabled: true, items: { fire_equipment: { enabled: true, status: 'ready', biz: 'fire' } } },
      B02: { enabled: true, items: {
        warehouse_handling: { enabled: true, status: 'template', biz: 'warehouse' },
        related_party_safety: { enabled: true, status: 'template', biz: 'tenant,contractor' },
        power_distribution: { enabled: true, status: 'template', biz: 'electric_room,electric_cab' },
        dormitory_catering: { enabled: true, status: 'template', biz: 'dorm,dining' }
      } },
      B03: { enabled: true, items: {
        special_equipment_inspection: { enabled: true, status: 'template', biz: 'forklift,lift,vessel' },
        equipment_ledger: { enabled: false, status: 'planned' }
      } },
      B04: { enabled: true, items: { hazard_lifecycle: { enabled: true, status: 'ready' } } }
    },
    auxiliary: {
      hazardous_work: { enabled: true, status: 'review' },
      safety_training: { enabled: true, status: 'review' },
      emergency_plan: { enabled: false, status: 'planned' },
      daily_report: { enabled: true, status: 'ready' },
      point_ledger: { enabled: true, status: 'ready' }
    }
  }
};

Object.keys(CONFIGS.P001.modules).forEach(id => {
  Object.keys(CONFIGS.P001.modules[id].items).forEach(key => Object.freeze(CONFIGS.P001.modules[id].items[key]));
  Object.freeze(CONFIGS.P001.modules[id].items);
  Object.freeze(CONFIGS.P001.modules[id]);
});
Object.freeze(CONFIGS.P001.modules);
Object.keys(CONFIGS.P001.auxiliary).forEach(key => Object.freeze(CONFIGS.P001.auxiliary[key]));
Object.freeze(CONFIGS.P001.auxiliary);
Object.freeze(CONFIGS.P001);
Object.freeze(CONFIGS);

function getParkConfig(parkId) {
  const id = String(parkId || '').trim().toUpperCase();
  return Object.prototype.hasOwnProperty.call(CONFIGS, id) ? CONFIGS[id] : null;
}

function moduleEnabled(config, moduleId) {
  return !!(config && config.modules && config.modules[moduleId] && config.modules[moduleId].enabled === true);
}

function itemEnabled(config, itemId) {
  const def = catalog.items[itemId];
  if (!def || !moduleEnabled(config, def.moduleId)) return false;
  const module = config.modules[def.moduleId];
  const item = module.items && module.items[itemId];
  return !!(item && item.enabled === true);
}

function configuredItems(config, moduleId) {
  const module = config && config.modules && config.modules[moduleId];
  if (!module || module.enabled !== true || !module.items) return [];
  return Object.keys(module.items).filter(itemId => {
    const def = catalog.items[itemId];
    return !!(def && def.moduleId === moduleId && module.items[itemId].enabled === true);
  }).map(itemId => catalog.items[itemId]);
}

function moduleItems(config, moduleId) {
  const module = config && config.modules && config.modules[moduleId];
  return Object.keys(catalog.items).filter(itemId => catalog.items[itemId].moduleId === moduleId).map(itemId => {
    const def = catalog.items[itemId];
    const entry = module && module.items && module.items[itemId];
    return Object.assign({}, def, {
      enabled: !!(module && module.enabled === true && entry && entry.enabled === true),
      status: (entry && entry.status) || def.maturity || 'planned'
    });
  });
}

function enabledModules(config) {
  return Object.keys(catalog.modules).filter(id => moduleEnabled(config, id));
}

function validate(config) {
  const errors = [];
  if (!config || typeof config !== 'object') return { ok: false, errors: ['CONFIG_REQUIRED'] };
  if (config.schemaVersion !== 1) errors.push('SCHEMA_VERSION_UNSUPPORTED');
  if (!/^P\d{3}$/.test(String(config.parkId || ''))) errors.push('PARK_ID_INVALID');
  if (!Number.isInteger(config.configVersion) || config.configVersion < 1) errors.push('CONFIG_VERSION_INVALID');
  const modules = config.modules || {};
  Object.keys(modules).forEach(id => {
    if (!catalog.modules[id]) { errors.push('MODULE_UNKNOWN:' + id); return; }
    const entries = modules[id].items || {};
    Object.keys(entries).forEach(itemId => {
      const def = catalog.items[itemId];
      if (!def || def.moduleId !== id) errors.push('ITEM_MODULE_MISMATCH:' + itemId);
      else if (entries[itemId].enabled === true && modules[id].enabled !== true) errors.push('ITEM_WITH_MODULE_DISABLED:' + itemId);
    });
  });
  return { ok: errors.length === 0, errors: errors };
}

module.exports = Object.freeze({ catalog: catalog, getParkConfig: getParkConfig, moduleEnabled: moduleEnabled,
  itemEnabled: itemEnabled, configuredItems: configuredItems, moduleItems: moduleItems,
  enabledModules: enabledModules, validate: validate });
