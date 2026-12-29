// datahub —— 数据交换中心云函数（2026-12-16，积木式独立云函数）
// 三个 action：
//   importPoints —— 域管理员把点位表按 parkId 写入点位主表 pp_areas（按库整片存，不新建 points）。
//   listPoints —— 只读列出当前身份 parkIds 限域内的全部云端点位（取消本地暂存后，点位库清单由云端拉取）。
//   queryPointByCode —— 扫码后按云端点位查询：按当前身份 parkIds 限域，用点位码取回点位，返回能否点检。
//
// 权限口径（老板 2026-12-16 确认）：
//   1. 映射在 RoleMatrix.parkIds，身份由云端 OpenidRegistry→RoleMatrix 解析，不接受客户端传来的 parkId/parkIds。
//   2. 域管理员只能写自己已绑定的园区；第一阶段的 parkIds 由老板确认、小安按授权写入。
//   3. 本函数不提供任何写映射/扩园区的接口——域管理员无从把自己扩展到别的园区。
//
// 边界：本函数写 pp_areas 与 pp_import_batches 两个集合；不改 RoleMatrix/OpenidRegistry、
//       不碰 sync/register/whoami/template/dbinit/guest/roster/qrpdf。部署时机由老板决定（当前只写代码不部署）。
const cloud = require('wx-server-sdk');
const hub = require('./data-hub.js');
const attrSchema = require('./attr-schema.js');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const REG_COLL = 'OpenidRegistry';
const ROLE_COLL = 'RoleMatrix';
const AREA_COLL = 'pp_areas';
const BATCH_COLL = 'pp_import_batches';

const MAX_ROWS = 500;   // 单次导入上限，防止超大请求拖垮云函数

/* ---------- 身份：云端解析，失败一律 fail-closed ---------- */
async function resolveIdentity() {
  const ctx = cloud.getWXContext();
  const openid = ctx.OPENID || '';
  if (!openid) return { error: 'NO_OPENID' };
  let reg;
  try {
    const r = await db.collection(REG_COLL).where({ openid: openid }).limit(1).get();
    if (!r.data || !r.data.length) return { error: 'NOT_REGISTERED' };
    if (r.data[0].demo === true) return { error: 'DEMO_BLOCKED' };
    reg = r.data[0];
  } catch (e) { return { error: 'REG_CHECK_FAIL' }; }

  let member = null;
  try {
    const m = await db.collection(ROLE_COLL).where({ name: reg.name || '' }).limit(1).get();
    if (m.data && m.data.length) member = m.data[0];
  } catch (e) { return { error: 'ROLE_CHECK_FAIL' }; }
  if (!member) return { error: 'NO_ROLE' };

  return {
    openid: openid,
    name: reg.name || '',
    role: member.role || '',
    // parkIds 只认 RoleMatrix 文档里的值；缺省/脏值由 hub.parkIdsOf 剔除，空=无园区权限
    parkIds: hub.parkIdsOf(member)
  };
}

/* ---------- action: parseFile —— 表格文件解析（CSV/TXT/XLSX → 行数组） ----------
 * CSV/TXT 是纯文本，直接解析最快、零第三方依赖；编码自适应：先按 UTF-8 解（剥 BOM），
 * 出现大量替换字符即判定为 GBK，用 Node 内置 TextDecoder('gbk') 重解。
 * XLSX 是 zip 二进制，识别 zip 头后用 xlsx（与 template 云函数同版本 0.18.5）读首张
 * 业务表（优先「统一输入导出」）；导出侧由 qrpdf 生成文本单元格，前导零不丢。
 * 设计要点：
 *   ① 前端直传 dataBase64 时完全不落云存储；走 fileID 的读完立即删除，不留垃圾文件；
 *   ② 行数上限与入云一致（MAX_ROWS），超出明确报错；
 *   ③ 只允许 admin，与 importPoints 同口径。
 */
function decodeTableText(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let text = bytes.toString('utf8');
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);   // 去掉 UTF-8 BOM
  const bad = (text.match(/�/g) || []).length;
  if (bad > 0 && bad / Math.max(text.length, 1) > 0.0005) {
    try {
      text = new TextDecoder('gbk').decode(bytes);               // Excel/WPS 导出的 GBK CSV
    } catch (e) {
      return { ok: false, error: 'BAD_ENCODING', note: '文件不是 UTF-8 编码，请在电脑上另存为 UTF-8 的 CSV' };
    }
  }
  return { ok: true, text: text };
}
/* CSV 行切分：支持带引号的字段（引号内可含分隔符） */
function splitCsvLine(line, sep) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i);
    if (ch === '"') {
      if (quoted && line.charAt(i + 1) === '"') { cur += '"'; i++; }
      else quoted = !quoted;
    } else if (ch === sep && !quoted) { out.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  out.push(cur.trim());
  return out;
}
/* XLSX 读取：主表优先「统一输入导出」，否则取第一张；同时解出已知类别属性附表
   （如「消防规格与台账」）。全部按显示文本取回，保前导零，并区分空串与 '0'。 */
function xlsxRowsToArray(XLSX, sheet) {
  const raw = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', blankrows: false, raw: false });
  return (raw || []).map(function (r) {
    return (Array.isArray(r) ? r : []).map(function (c) { return String(c == null ? '' : c).trim(); });
  }).filter(function (r) { return r.some(function (c) { return c !== ''; }); });
}
function parseXlsx(buf) {
  let XLSX;
  try { XLSX = require('xlsx'); }
  catch (e) { return { ok: false, error: 'XLSX_LIB_MISSING', note: '云端未安装 xlsx 依赖，请先部署 datahub' }; }
  try {
    const wb = XLSX.read(buf, { type: 'buffer' });
    let name = (wb.SheetNames || []).filter(function (n) { return /统一输入导出|点位录入/.test(n); })[0];
    if (!name) name = (wb.SheetNames || [])[0];
    if (!name) return { ok: false, error: 'EMPTY_FILE' };
    const rows = xlsxRowsToArray(XLSX, wb.Sheets[name]);
    if (!rows.length) return { ok: false, error: 'EMPTY_FILE' };
    let attach = null;
    const attachName = (wb.SheetNames || []).filter(function (n) { return attrSchema.KNOWN_SHEETS.indexOf(n) >= 0; })[0];
    if (attachName) {
      const arows = xlsxRowsToArray(XLSX, wb.Sheets[attachName]);
      if (arows.length) attach = { sheet: attachName, rows: arows };
    }
    return { ok: true, rows: rows, sheet: name, attach: attach };
  } catch (e) {
    return { ok: false, error: 'XLSX_PARSE_FAIL', note: 'Excel 文件无法解析，请另存为标准 .xlsx 后重试' };
  }
}
async function parseFile(event, who) {
  if (who.role !== 'admin') return { ok: false, error: 'ROLE_DENIED', need: 'admin' };
  let buf = null;
  const fileID = String((event && event.fileID) || '').trim();
  if (fileID) {
    try {
      const r = await cloud.downloadFile({ fileID: fileID });
      buf = r.fileContent;
    } catch (e) { return { ok: false, error: 'FILE_READ_FAIL' }; }
    try { await cloud.deleteFile({ fileList: [fileID] }); } catch (e) { /* 删不掉不影响本次解析 */ }
  } else if (event && event.dataBase64) {
    try { buf = Buffer.from(String(event.dataBase64), 'base64'); } catch (e) { buf = null; }
  }
  if (!buf || !buf.length) return { ok: false, error: 'NO_FILE' };
  // xlsx 是 zip（二进制头 PK），走 xlsx 读侧；CSV/TXT 保持原文本链路
  if (buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4B) {
    const x = parseXlsx(buf);
    if (!x.ok) return x;
    if (x.rows.length > MAX_ROWS) return { ok: false, error: 'TOO_MANY_ROWS', max: MAX_ROWS, got: x.rows.length };
    if (x.attach && x.attach.rows.length > MAX_ROWS) return { ok: false, error: 'TOO_MANY_ROWS', max: MAX_ROWS, got: x.attach.rows.length };
    return { ok: true, sep: '\t', rows: x.rows, sheet: x.sheet, attach: x.attach };
  }
  const dec = decodeTableText(buf);
  if (!dec.ok) return { ok: false, error: dec.error, note: dec.note };
  const lines = dec.text.replace(/\r/g, '').split('\n').filter(function (l) { return String(l).trim(); });
  if (!lines.length) return { ok: false, error: 'EMPTY_FILE' };
  const sep = lines[0].indexOf('\t') >= 0 ? '\t' : ',';
  const rows = lines.map(function (l) { return splitCsvLine(l, sep); });
  if (rows.length > MAX_ROWS) return { ok: false, error: 'TOO_MANY_ROWS', max: MAX_ROWS, got: rows.length };
  return { ok: true, sep: sep, rows: rows };
}

/* ---------- action: importPoints —— 点位入云 ---------- */
async function importPoints(event, who) {
  if (who.role !== 'admin') return { ok: false, error: 'ROLE_DENIED', need: 'admin' };
  if (!who.parkIds.length) return { ok: false, error: 'NO_PARK_BINDING' };

  const rows = (event && Array.isArray(event.rows)) ? event.rows : [];
  if (!rows.length) return { ok: false, error: 'NO_ROWS' };
  if (rows.length > MAX_ROWS) return { ok: false, error: 'TOO_MANY_ROWS', max: MAX_ROWS };

  // 客户端传来的 parkId 一律不信：园区从云端身份取得。绑定多园区时须显式指定且必须属于本人。
  let parkId = '';
  const asked = hub.normalizePark(event && event.parkId);
  if (asked) {
    if (who.parkIds.indexOf(asked) < 0) return { ok: false, error: 'PARK_DENIED', parkId: asked };
    parkId = asked;
  } else {
    if (who.parkIds.length > 1) return { ok: false, error: 'PARK_AMBIGUOUS', note: '绑定多个园区时须指定 parkId' };
    parkId = who.parkIds[0];
  }

  // 云端覆盖每行 parkId，再走数据层校验（缺字段/编码/类别/重复全在这一步拦）
  const stamped = rows.map(function (r) {
    const o = Object.assign({}, (r || {}));
    o.parkId = parkId;
    return o;
  });
  const checked = hub.validateImport(stamped, parkId);
  if (!checked.ok) return { ok: false, error: 'VALIDATION_FAIL', errors: checked.errors };
  if (!checked.rows.length) return { ok: false, error: 'NO_VALID_ROWS' };

  const converted = hub.rowsToAreas(checked.rows, parkId);
  if (converted.errors.length) return { ok: false, error: 'CONVERT_FAIL', errors: converted.errors };

  /* 三表版类别属性附表（如「消防规格与台账」）：按二维码编号关联，
     新点位直接并入 spec/台账，已存在点位只补空字段，不改编号、不覆盖已有值。 */
  const attach = (event && event.attach) ? attrSchema.parseAttach(event.attach) : { patches: {}, errors: [] };
  if (attach.errors.length) return { ok: false, error: 'ATTACH_VALIDATION_FAIL', errors: attach.errors };
  const patches = attach.patches;
  const patchKeys = Object.keys(patches);
  converted.areas.forEach(function (area) {
    (area.points || []).forEach(function (p) {
      const patch = patches[String(p.c || '').toUpperCase()];
      if (!patch || patch.std !== p.std) return;
      const m = attrSchema.mergePatch(p, patch);
      if (m.filled) Object.assign(p, m.point);
    });
  });

  // 先读后写：整批读完本园区现存库文档，确认没有「已投用编码被改写」，再一次性写入。
  // 这样校验失败或编码冲突时一行都不落库（导入失败不覆盖原数据）。
  const docs = [];
  let skip = 0;
  for (;;) {
    let batch = [];
    try {
      const got = await db.collection(AREA_COLL).where({ parkId: parkId }).skip(skip).limit(100).get();
      batch = got.data || [];
    } catch (e) { return { ok: false, error: 'AREA_QUERY_FAIL' }; }
    docs.push.apply(docs, batch);
    if (batch.length < 100) break;
    skip += 100;
    if (skip > 100000) break;
  }
  const docById = {}, codeLoc = {}, keyToDocId = {};
  docs.forEach(function (doc) {
    const points = (Array.isArray(doc.points) ? doc.points : []).slice();
    docById[doc._id] = { doc: doc, points: points, dirty: false };
    if (doc.key) keyToDocId[doc.key] = doc._id;
    points.forEach(function (p, idx) { if (p && p.c) codeLoc[String(p.c).toUpperCase()] = { docId: doc._id, idx: idx }; });
  });

  const plans = [];
  for (const area of converted.areas) {
    const docId = keyToDocId[area.key] || '';
    const oldPoints = docId ? docById[docId].points : [];
    const byCode = {};
    oldPoints.forEach(function (p) { if (p && p.c) byCode[String(p.c).toUpperCase()] = p; });

    const add = [], changed = [];
    for (const p of area.points) {
      const old = byCode[String(p.c).toUpperCase()];
      if (!old) { add.push(p); continue; }
      // 已存在编码：内容一致视为幂等重推；内容不同=已投用编码被改写，拒绝整批
      const same = String(old.n || '') === String(p.n || '') && String(old.std || '') === String(p.std || '');
      if (same) continue;
      changed.push({ code: p.c, reason: 'CODE_IN_USE' });
    }
    if (changed.length) return { ok: false, error: 'CODE_IN_USE', conflicts: changed, note: '点位编码已投用，未写入任何数据' };
    plans.push({ key: area.key, docId: docId, add: add });
  }

  /* 附表回填已存在点位：只补空字段。编码不在云端库中的记入 unmatched，不阻断主表导入。 */
  let patched = 0;
  const unmatched = [];
  patchKeys.forEach(function (code) {
    const patch = patches[code];
    const loc = codeLoc[code];
    if (!loc) { unmatched.push(code); return; }
    const entry = docById[loc.docId];
    const old = entry.points[loc.idx];
    if (!old || String(old.std || '') !== patch.std) return;
    const m = attrSchema.mergePatch(old, patch);
    if (m.filled) { entry.points[loc.idx] = m.point; entry.dirty = true; patched++; }
  });

  const now = Date.now();
  let written = 0;
  try {
    for (const plan of plans) {
      if (!plan.add.length) continue;
      if (plan.docId) {
        const entry = docById[plan.docId];
        entry.points = entry.points.concat(plan.add);
        entry.dirty = true;
      } else {
        await db.collection(AREA_COLL).add({ data: {
          key: plan.key,
          code: '',
          owner: '',
          should: 0, done: 0, over: 0,
          disabled: false, pushed: false,
          parkId: parkId,
          points: plan.add,
          createdAt: now, createdBy: who.name,
          updatedAt: now, updatedBy: who.name
        } });
      }
      written += plan.add.length;
    }
    for (const id of Object.keys(docById)) {
      const entry = docById[id];
      if (!entry.dirty) continue;
      await db.collection(AREA_COLL).doc(id).update({
        data: { points: entry.points, updatedAt: now, updatedBy: who.name }
      });
    }
  } catch (e) {
    return { ok: false, error: 'WRITE_FAIL', msg: String((e && (e.errMsg || e.message)) || e) };
  }

  // 导入批次留痕：操作人/时间/数量/园区。批次写失败不回滚业务数据，但如实返回告警。
  let batchWarn = false;
  try {
    await db.collection(BATCH_COLL).add({ data: {
      parkId: parkId, operator: who.name, openid: who.openid,
      at: now, rows: checked.rows.length, written: written,
      attachRows: patchKeys.length, patched: patched,
      result: 'ok', env: 'prod'
    } });
  } catch (e) { batchWarn = true; }

  return { ok: true, parkId: parkId, rows: checked.rows.length, written: written,
    attachRows: patchKeys.length, patched: patched, unmatched: unmatched, batchWarn: batchWarn };
}

/* ---------- action: listPoints —— 只读列出云端点位库（取消本地层后清单从云端拉） ---------- */
async function listPoints(event, who) {
  if (!who.parkIds.length) return { ok: false, error: 'NO_PARK_BINDING' };

  // 限域：调用方可指定 parkId 缩小范围，但必须属于本人 parkIds；否则按本人全部园区列。
  let scopes = who.parkIds.slice();
  const asked = hub.normalizePark(event && event.parkId);
  if (asked) {
    if (who.parkIds.indexOf(asked) < 0) return { ok: false, error: 'PARK_DENIED', parkId: asked };
    scopes = [asked];
  }

  const points = [];
  for (const pid of scopes) {
    // pp_areas 按库整片存，点位在内嵌 points；分页遍历全部库文档，不受 limit(100) 限制。
    const PAGE = 100;
    let skip = 0;
    for (;;) {
      let batch = [];
      try {
        const got = await db.collection(AREA_COLL).where({ parkId: pid }).skip(skip).limit(PAGE).get();
        batch = got.data || [];
      } catch (e) { return { ok: false, error: 'QUERY_FAIL' }; }
      for (const doc of batch) {
        if (!doc || doc.parkId !== pid) continue;   // 记录级 parkId 二次校验，防脏数据跨园泄露
        const inner = Array.isArray(doc.points) ? doc.points : [];
        for (const p of inner) {
          if (!p || !p.c) continue;
          points.push({
            code: String(p.c).toUpperCase(),
            name: p.n || '',
            categoryCode: p.std || '',
            category: p.cat || (hub.CATEGORY[p.std] ? hub.CATEGORY[p.std].name : ''),
            biz: p.biz || '',
            zone: p.zone || '',
            place: p.place || '',
            areaKey: doc.key,
            parkId: pid,
            owner: p.owner || '',
            disabled: p.disabled === true,
            /* 类别属性附表字段只读回传，供后台按点位统计规格构成与台账状态 */
            spec: p.spec || {},
            stamp: p.stamp || '', prod: p.prod || '', lastCheck: p.lastCheck || '',
            nextDue: p.nextDue || '', pressure: p.pressure || '', body: p.body || '',
            seal: p.seal || '', blocked: p.blocked || '', conclusion: p.conclusion || '',
            photo: p.photo || '', remark: p.remark || ''
          });
        }
      }
      if (batch.length < PAGE) break;
      skip += PAGE;
      if (skip > 100000) break;
    }
  }
  return { ok: true, points: points, total: points.length, parkIds: scopes };
}

/* ---------- action: updatePoint —— 点位写操作（停用 / 启用 / 改名称 / 删除） ----------
 * 边界：
 *   ① 只允许 admin，且只在自己 parkIds 限域内操作（记录级 parkId 二次校验）；
 *   ② 编号不可改（编号已印在标牌上，改号等于作废标牌）——改名称只改显示名；
 *   ③ 「停用」是软删：点位保留在云端，扫码点检被拒、统计不计，历史单据仍可追溯；
 *   ④ 「删除」是物理删：仅限从未投用（没有任何点检记录）的点位，否则拒绝并提示改用停用。
 */
async function hasCheckRecord(code) {
  try {
    const r = await db.collection('pp_checks').where({ code: code }).limit(1).get();
    return !!(r.data && r.data.length);
  } catch (e) {
    return true;   // 查询失败按「有记录」处理，宁可拦下也不误删
  }
}
async function updatePoint(event, who) {
  if (who.role !== 'admin') return { ok: false, error: 'ROLE_DENIED', need: 'admin' };
  const code = String((event && event.code) || '').trim().toUpperCase();
  const op = String((event && event.op) || '').trim();
  if (!code) return { ok: false, error: 'NO_CODE' };
  if (['disable', 'enable', 'rename', 'delete'].indexOf(op) < 0) return { ok: false, error: 'BAD_OP' };
  const newName = String((event && event.name) || '').trim();
  if (op === 'rename' && !newName) return { ok: false, error: 'NAME_REQUIRED' };

  // 定位：只在本人的园区范围内找
  let target = null;
  for (const pid of who.parkIds) {
    let skip = 0;
    for (;;) {
      let batch = [];
      try {
        const got = await db.collection(AREA_COLL).where({ parkId: pid }).skip(skip).limit(100).get();
        batch = got.data || [];
      } catch (e) { return { ok: false, error: 'QUERY_FAIL' }; }
      for (const doc of batch) {
        if (!doc || doc.parkId !== pid) continue;
        const inner = Array.isArray(doc.points) ? doc.points : [];
        const idx = inner.findIndex(function (p) { return p && String(p.c || '').toUpperCase() === code; });
        if (idx >= 0) { target = { pid: pid, doc: doc, idx: idx, point: inner[idx] }; break; }
      }
      if (target || batch.length < 100) break;
      skip += 100;
      if (skip > 100000) break;
    }
    if (target) break;
  }
  if (!target) return { ok: false, error: 'POINT_NOT_FOUND', code: code };

  const inner = target.doc.points.slice();
  if (op === 'disable' || op === 'enable') {
    inner[target.idx] = Object.assign({}, target.point, { disabled: op === 'disable' });
  } else if (op === 'rename') {
    inner[target.idx] = Object.assign({}, target.point, { n: newName });
  } else if (op === 'delete') {
    if (await hasCheckRecord(code)) {
      return { ok: false, error: 'HAS_HISTORY', note: '该点位已有点检记录，只能停用不能删除' };
    }
    inner.splice(target.idx, 1);
  }
  try {
    await db.collection(AREA_COLL).doc(target.doc._id).update({
      data: { points: inner, updatedAt: Date.now(), updatedBy: who.name }
    });
  } catch (e) { return { ok: false, error: 'WRITE_FAIL' }; }
  return { ok: true, op: op, code: code, name: newName || target.point.n };
}

/* ---------- action: queryPointByCode —— 扫码按云端点位查询 ---------- */
async function queryPointByCode(event, who) {
  const code = String((event && event.pointCode) || '').trim().toUpperCase();
  if (!code) return { ok: false, error: 'NO_CODE' };
  if (!who.parkIds.length) return { ok: false, error: 'NO_PARK_BINDING' };

  // 限域：调用方可以指定 parkId 缩小范围，但必须在本人 parkIds 内；否则按本人全部园区查。
  let scopes = who.parkIds.slice();
  const asked = hub.normalizePark(event && event.parkId);
  if (asked) {
    if (who.parkIds.indexOf(asked) < 0) return { ok: false, error: 'PARK_DENIED', parkId: asked };
    scopes = [asked];
  }

  for (const pid of scopes) {
    let docs = [];
    try {
      // pp_areas 按库整片存，点位码在内嵌 points 数组里；查库后在本函数内展开匹配。
      // 分页遍历全部库文档，不再 limit(100)：单园区超过 100 个区域时不能漏点位。
      const PAGE = 100;
      let skip = 0;
      for (;;) {
        const got = await db.collection(AREA_COLL).where({ parkId: pid }).skip(skip).limit(PAGE).get();
        const batch = got.data || [];
        docs = docs.concat(batch);
        if (batch.length < PAGE) break;   // 不足一页=已到末尾
        skip += PAGE;
        if (skip > 100000) break;         // 安全阀：异常大库不无限循环
      }
    } catch (e) { return { ok: false, error: 'QUERY_FAIL' }; }
    // 二次校验：记录级 parkId 必须等于查询域，防止脏数据跨园泄露
    for (const doc of docs) {
      if (!doc || doc.parkId !== pid) continue;
      const points = Array.isArray(doc.points) ? doc.points : [];
      for (const p of points) {
        if (p && String(p.c || '').toUpperCase() === code) {
          const disabled = p.disabled === true;
          return {
            ok: true,
            point: {
              parkId: pid, pointCode: code, deviceName: p.n || '',
              categoryCode: p.std || '',
              category: p.cat || (hub.CATEGORY[p.std] ? hub.CATEGORY[p.std].name : ''),
              biz: p.biz || '',
              zone: p.zone || '', place: p.place || '', owner: p.owner || '',
              cycle: p.cycle || '', areaKey: doc.key, productionDate: p.prod || '',
              nextDue: p.nextDue || '', remark: p.remark || ''
            },
            enabled: !disabled,
            canCheck: !disabled,
            reason: disabled ? 'POINT_DISABLED' : ''
          };
        }
      }
    }
  }
  return { ok: false, error: 'POINT_NOT_FOUND' };
}

exports.main = async (event = {}) => {
  // 身份解析前置：任何 action（含未知 action）都先过云端身份，单独调用也绕不过 admin/parkId 校验。
  const who = await resolveIdentity();
  if (who.error) return { ok: false, error: who.error };
  const action = String(event.action || '');
  if (action === 'parseFile') return parseFile(event, who);
  if (action === 'updatePoint') return updatePoint(event, who);
  if (action === 'importPoints') return importPoints(event, who);
  if (action === 'listPoints') return listPoints(event, who);
  if (action === 'queryPointByCode') return queryPointByCode(event, who);
  return { ok: false, error: 'BAD_ACTION' };
};
