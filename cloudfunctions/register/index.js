// register —— 身份登记云函数（方案 B 自动登记，2026-12-03 用户裁定）
// 职责：名册姓名＋手机号双匹配 → openid＋姓名＋手机号写入 OpenidRegistry 集合（按 openid 幂等 upsert）
// 2026-12-10 改造：白名单从硬编码常量改为读统一名册 roster（权威源 = 云数据库 RoleMatrix），
//   以后加人改岗只改数据库，不需要重新部署本函数。
// 集合 OpenidRegistry：函数内 createCollection 兜底自建（幂等）；dbinit 清单已同步补录。
const cloud = require('wx-server-sdk')
const roster = require('./roster.js')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const COL = 'OpenidRegistry';

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { ok: false, error: '无法获取微信身份，请用本人微信打开' };

  const name = String(event.name || '').trim();
  const phone = String(event.phone || '').trim();
  if (!name) return { ok: false, error: '姓名不能为空' };
  if (!/^1\d{10}$/.test(phone)) return { ok: false, error: '手机号格式不正确' };

  const db = cloud.database();
  try { await db.createCollection(COL); } catch (e) { /* 已存在则忽略 */ }

  const coll = db.collection(COL);
  const now = new Date().toISOString();
  try {
    /* ---------- 0.4.7.5 P1 修复：绑定关系只许建立、不许自助变更 ----------
       修复前：已登记 openid 可直接 update 改写 name —— 网格员把自己姓名改成
       白名单里的域管理员即可自助提权（服务端 whoami 按登记姓名定角色）。
       修复后：已绑定 → 姓名一致幂等返回；姓名不一致拒绝 NAME_LOCKED；
       首次绑定 → 校验姓名未被其他微信占用（NAME_TAKEN）。换绑一律走管理员。

       2026-12-10 补充：已绑定判断前移到名单校验之前。原先名单校验在最前面，
       一旦某人被从名册移除，即使他已经登记也会进不来——在册关系不应被名册变更踢出。*/
    const q = await coll.where({ openid: OPENID }).get();
    if (q.data && q.data.length) {
      const bound = q.data[0];
      if (bound.name !== name) {
        return { ok: false, code: 'NAME_LOCKED', error: '该微信已绑定「' + bound.name + '」，不可自行变更；如需换绑请联系管理员' };
      }
      return { ok: true, already: true, openid: OPENID, name: bound.name, updatedAt: bound.updatedAt || now };
    }
    /* 首次绑定才查统一名册。名单权威源 = RoleMatrix 集合，无硬编码常量。
       2026-12-22：姓名 + 手机号双匹配（名册 phone 由负责人新增时必填）。
       存量名册中 phone 为空的老人员如需换绑，请先由负责人在名册补录手机号。 */
    const entry = await roster.get(name);
    if (!entry) return { ok: false, error: '您不在登记名单内，请联系管理员' };
    if (!entry.phone || String(entry.phone).trim() !== phone) {
      return { ok: false, code: 'PHONE_MISMATCH', error: '姓名或手机号与园区名册不一致，请联系园区负责人核对' };
    }
    const dup = await coll.where({ name: name }).count();
    if (dup.total > 0) {
      return { ok: false, code: 'NAME_TAKEN', error: '该姓名已绑定其他微信账号，如需换绑请联系管理员' };
    }
    await coll.add({ data: { openid: OPENID, name: name, phone: phone, createdAt: now, updatedAt: now } });
  } catch (e) {
    return { ok: false, error: '写入登记数据失败：' + (e.message || e.errMsg || '未知错误') };
  }
  return { ok: true, openid: OPENID, name: name, updatedAt: now };
}
