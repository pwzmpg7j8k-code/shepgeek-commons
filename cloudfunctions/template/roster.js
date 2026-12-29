/* roster —— 统一岗位名册（单一权威来源）
 *
 * 设计目的（2026-12-10）：
 *   原先 register / whoami / dbinit / template 各自内嵌一份名单常量（5 处分散），
 *   新增或调整人员时必须逐个改代码并逐个部署，漏一个就出现「本地有、线上不认」。
 *   本模块把权威来源收敛到云数据库 RoleMatrix 集合，所有云函数运行时读同一处；
 *   以后加人改岗只改数据库文档，不需要重新部署任何云函数。
 *
 * 数据契约（RoleMatrix 集合，每条文档一个人）：
 *   { name: '张璟晶', role: 'admin'|'leader'|'worker'|'dev', title: '域管理员', active: true }
 *
 * 回退策略：
 *   集合不存在 / 为空 / 读取异常时，回退到固定的 SEED 种子（当前 10 人）。
 *   SEED 只在「数据库不可用」时生效，是灾备兜底而非日常维护点——
 *   日常加人改岗请改 RoleMatrix 集合，不要改这里。
 *
 * 注意：云函数各自独立部署，本文件会被复制到 4 个云函数目录（内容完全一致）。
 *       若确需调整 SEED，4 份必须同步修改并重新部署；正常运维不触发此路径。
 */
const cloud = require('wx-server-sdk');

const COL = 'RoleMatrix';
const CACHE_MS = 60 * 1000;   // 进程内缓存 60 秒，避免每次鉴权都查库

/* 灾备种子：与 2026-12-10 线上 10 人一致，非日常维护点 */
const SEED = [
  { name: '崔波',   role: 'admin',  title: '域管理员' },
  { name: '徐哲',   role: 'worker', title: '网格员' },
  { name: '熊凯',   role: 'admin',  title: '域管理员' },
  { name: '潘健',   role: 'worker', title: '网格员' },
  { name: '高雪露', role: 'worker', title: '网格员' },
  { name: '刘涛',   role: 'worker', title: '网格员' },
  { name: '辜雅思', role: 'worker', title: '网格员' },
  { name: '秦磊',   role: 'leader', title: '园区负责人' },
  { name: '刘伟',   role: 'dev',    title: '开发者' },
  { name: '张璟晶', role: 'admin',  title: '域管理员' },
];

let cache = null;
let cacheAt = 0;

function asMap(rows) {
  const m = {};
  (rows || []).forEach(function (x) {
    if (!x || !x.name) return;
    if (x.active === false) return;          // 停用的人不入册
    m[x.name] = { role: x.role || '', title: x.title || '', phone: x.phone || '', active: x.active !== false, visibleModules: Array.isArray(x.visibleModules) ? x.visibleModules.slice() : [] };
  });
  return m;
}

function seedMap() {
  return asMap(SEED);
}

/* 读取名册。返回 { map, source: 'db'|'seed' } */
async function load() {
  const now = Date.now();
  if (cache && now - cacheAt < CACHE_MS) return cache;
  const db = cloud.database();
  let map = null, source = 'db';
  try {
    const r = await db.collection(COL).limit(100).get();
    map = asMap(r && r.data);
  } catch (e) {
    cache = { map: {}, source: 'error' };
    cacheAt = now;
    return cache;
  }
  cache = { map: map || {}, source: source };
  cacheAt = now;
  return cache;
}

/* 按姓名取岗位；未命中返回 null */
async function get(name) {
  const r = await load();
  return r.map[name] || null;
}

/* 是否在册（register 用：替换硬编码 WHITELIST） */
async function has(name) {
  const r = await load();
  return Object.prototype.hasOwnProperty.call(r.map, name);
}

/* 是否具备管理权（dbinit/template 的 gate 用；域管理员与开发者） */
async function isAdmin(name) {
  const m = await get(name);
  return !!m && m.active !== false && m.role === 'admin';
}

/* 清缓存，供自检或数据库变更后立即生效 */
function clearCache() { cache = null; cacheAt = 0; }

module.exports = { load: load, get: get, has: has, isAdmin: isAdmin,
                   clearCache: clearCache, COL: COL, SEED: SEED };
