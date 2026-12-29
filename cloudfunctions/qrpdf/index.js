// qrpdf —— 云端出码/出表云函数（2026-12-16，积木式独立云函数）
// 职责（两个互相独立的 action，均不写库、不写任何业务数据）：
//   makePdf —— 收一批点位 {code,name}，在云端生成 A4 多页二维码标牌 PDF，存云存储，回 fileID + 临时下载链接。
//   makeCsv —— 收一批点位，生成带 BOM 的清单 CSV（Excel 打开中文不乱码），存云存储，回下载链接。
//   makeXlsx —— 收结构化工作表（含下拉验证），零依赖生成带下拉的 .xlsx，供全 Excel 闭环导出与回传。
//
// 为什么要放云端：小程序端没有直接"生成 PDF 文件并下载"的原生能力；
//   云端生成文件 → 存云存储 → 小程序 wx.cloud.downloadFile + wx.openDocument 打开/转发/打印。
//   这正好对上"手机只是出入口，转换在云端"的设想；可服务多家园区，但调用者身份与园区由云端解析限定。
//
// 边界：不写业务库、不改角色名册、不碰 sync/register/whoami/template/dbinit/guest/roster/datahub。
//       只读 OpenidRegistry/RoleMatrix 做身份校验（数据交换中心仅域管理员可用，按 parkIds 限域）；
//       不信任客户端传来的园区名与身份——parkId 须由云端解析的身份确认属于本人，跨园区导出一律拒绝。
//       部署时机由用户决定（当前先写好代码、不部署，待小安传云端）。
const cloud = require('wx-server-sdk');
const pdf = require('./pdf.js');
const xlsxGen = require('./xlsx.js');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

const REG_COLL = 'OpenidRegistry';
const ROLE_COLL = 'RoleMatrix';
const PARK_RE = /^P\d{3}$/;
const MAX_ROWS = 500;   // 单次上限，防止超大 PDF 拖慢云函数（500 条 ≈ 63 页）
const PATH_PREFIX = 'qrpdf';

/* 身份：云端解析，失败一律 fail-closed；与 datahub 同口径，但本函数只读这两个集合 */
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
  const arr = Array.isArray(member.parkIds) ? member.parkIds : [];
  return {
    openid: openid, name: reg.name || '', role: member.role || '',
    parkIds: arr.filter(function (x) { return typeof x === 'string' && PARK_RE.test(x.trim()); })
  };
}

/* 客户端 parkId 一律不信，须落在云端身份的 parkIds 内；单园区绑定可省略，多园区必须显式指定 */
function resolvePark(event, who) {
  const asked = String((event && event.parkId) || '').trim().toUpperCase();
  if (asked) {
    if (!PARK_RE.test(asked)) return { error: 'BAD_PARK' };
    if (who.parkIds.indexOf(asked) < 0) return { error: 'PARK_DENIED', parkId: asked };
    return { parkId: asked };
  }
  if (who.parkIds.length > 1) return { error: 'PARK_AMBIGUOUS', note: '绑定多个园区时须指定 parkId' };
  if (!who.parkIds.length) return { error: 'NO_PARK_BINDING' };
  return { parkId: who.parkIds[0] };
}

function cloneRows(event) {
  const rows = (event && Array.isArray(event.rows)) ? event.rows : [];
  const out = [];
  for (let i = 0; i < rows.length && out.length < MAX_ROWS; i++) {
    const r = rows[i] || {};
    const code = String(r.code || '').trim();
    if (!code) continue;
    out.push({ code: code, name: String(r.name || '').trim() });
  }
  return out;
}

function stamp() {
  const d = new Date();
  const p = function (n) { return n < 10 ? '0' + n : String(n); };
  return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

// 上传到云存储并返回可下载信息。cloudPath 只含安全字符，避免中文/斜杠路径问题。
async function saveFile(fileName, buffer, contentType) {
  const ext = fileName.slice(fileName.lastIndexOf('.') + 1);
  const cloudPath = PATH_PREFIX + '/' + stamp() + '-' + Math.random().toString(36).slice(2, 8) + '.' + ext;
  const up = await cloud.uploadFile({ cloudPath: cloudPath, fileContent: buffer });
  const fileID = up.fileID;
  let tempFileURL = '';
  try {
    const r = await cloud.getTempFileURL({ fileList: [fileID] });
    const f = r && r.fileList && r.fileList[0];
    if (f && f.tempFileURL) tempFileURL = f.tempFileURL;
  } catch (e) { /* 拿不到临时链接不影响 fileID 下载 */ }
  return { ok: true, fileID: fileID, tempFileURL: tempFileURL, fileName: fileName, contentType: contentType, size: buffer.length, cloudPath: cloudPath };
}

// 顶带文字（公司全称）：2026-12-22 11:34 用户最终拍板 —— 沿用工商全称、不附加区域名；
// 由服务端 parkId 映射、不信任客户端；未登记园区回落到 parkId 本身。
// 与 11:19 曾用的简称「蔡甸分公司」口径冲突，已由本次确认覆盖。
const PARK_BAND = {
  P001: '湖北汽车运输有限公司蔡甸分公司',
  P002: '湖北汽车运输有限公司东西湖分公司',
  P003: '湖北港口集团咸宁公路港有限公司'
};

// action: makePdf
async function makePdf(event, parkId) {
  const rows = cloneRows(event);
  if (!rows.length) return { ok: false, error: '没有有效的点位数据（需 code）' };
  // 园区信息由服务端身份接管，不信任客户端传来的 title/园区名
  const bandText = PARK_BAND[parkId] || (parkId + ' · 点位标牌');
  try {
    const buf = pdf.generate(rows, { bandText: bandText });
    return await saveFile('点位二维码.pdf', buf, 'application/pdf');
  } catch (e) {
    return { ok: false, error: 'PDF 生成失败：' + ((e && (e.errMsg || e.message)) || '未知错误') };
  }
}

// action: makeCsv —— CSV 在云端生成，字段口径与现场工具 point-tool.toCSV 一致
// parkId 由服务端写入首列，客户端无法伪造园区归属
function toCsv(rows, parkId) {
  const headers = ['园区编号', '园区码', '建筑', '分区', '类别', '点位编号', '点位名称'];
  function cell(v) {
    let s = v == null ? '' : String(v);
    if (/[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
    return s;
  }
  const lines = [headers.map(cell).join(',')];
  rows.forEach(function (r) {
    const code = String(r.code || '');
    const parts = code.split('-');
    lines.push([
      parkId || '', parts[0] || '', parts[1] || '', parts[2] || '', parts[3] || '',
      code, String(r.name || '')
    ].map(cell).join(','));
  });
  return '\uFEFF' + lines.join('\r\n');
}

async function makeCsv(event, parkId) {
  const rows = cloneRows(event);
  if (!rows.length) return { ok: false, error: '没有有效的点位数据（需 code）' };
  try {
    const buf = Buffer.from(toCsv(rows, parkId), 'utf8');
    return await saveFile('点位清单.csv', buf, 'text/csv');
  } catch (e) {
    return { ok: false, error: 'CSV 生成失败：' + ((e && (e.errMsg || e.message)) || '未知错误') };
  }
}

// action: makeXlsx —— 表格模板/空表/清单统一出 Excel（零第三方依赖，含下拉数据验证）
// 前端只传结构化行列，不传业务字典；服务端只做格式转换、不写库、不改角色与园区归属。
async function makeXlsx(event, parkId) {
  const sheets = (event && Array.isArray(event.sheets)) ? event.sheets : [];
  if (!sheets.length || sheets.length > 5) return { ok: false, error: '工作表数量须在 1–5 之间' };
  let totalRows = 0;
  for (let i = 0; i < sheets.length; i++) {
    const s = sheets[i];
    if (!s || !Array.isArray(s.rows) || !s.rows.length) return { ok: false, error: '工作表 ' + (i + 1) + ' 没有数据行' };
    totalRows += s.rows.length;
    if (s.rows.length > 600) return { ok: false, error: '工作表 ' + (i + 1) + ' 超过 600 行' };
    for (let r = 0; r < s.rows.length; r++) {
      if (!Array.isArray(s.rows[r]) || s.rows[r].length > 20) return { ok: false, error: '工作表 ' + (i + 1) + ' 列数超限' };
    }
  }
  if (totalRows > 800) return { ok: false, error: '总行数超过 800 行，请拆分' };
  /* 定义名称（2026-12-28 两表版空表）：跨表清单/大类联动的源，仅允许合法名称 + 纯文本公式。
     服务端只做格式校验与转写，不解释公式、不读库。 */
  const rawDns = (event && Array.isArray(event.definedNames)) ? event.definedNames : [];
  if (rawDns.length > 20) return { ok: false, error: '定义名称超过 20 个' };
  const definedNames = [];
  for (let i = 0; i < rawDns.length; i++) {
    const d = rawDns[i] || {};
    const nm = String(d.name || '').trim();
    const val = String(d.value || '').trim();
    if (!nm || !val) return { ok: false, error: '定义名称不完整' };
    if (!/^[A-Za-z_\u4e00-\u9fa5][A-Za-z0-9_.\u4e00-\u9fa5]{0,60}$/.test(nm)) return { ok: false, error: '定义名称不合法：' + nm };
    if (val.length > 400) return { ok: false, error: '定义名称公式过长：' + nm };
    definedNames.push({ name: nm, value: val });
  }
  const rawName = String((event && event.fileName) || '点位表格.xlsx').replace(/[\\/:*?"<>|]/g, '');
  const fileName = rawName.slice(-80) || '点位表格.xlsx';
  try {
    const buf = xlsxGen.buildXlsx(sheets, { definedNames: definedNames });
    return await saveFile(fileName, buf, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  } catch (e) {
    return { ok: false, error: 'xlsx 生成失败：' + ((e && (e.errMsg || e.message)) || '未知错误') };
  }
}

exports.main = async (event) => {
  // 身份解析前置：任何 action 都先过云端身份，单独调用也绕不过 admin/parkId 校验。
  const who = await resolveIdentity();
  if (who.error) return { ok: false, error: who.error };
  if (who.role !== 'admin') return { ok: false, error: 'ROLE_DENIED', need: 'admin' };
  const scope = resolvePark(event, who);
  if (scope.error) return { ok: false, error: scope.error };
  const action = String((event && event.action) || 'makePdf');
  if (action === 'makePdf') return makePdf(event, scope.parkId);
  if (action === 'makeCsv') return makeCsv(event, scope.parkId);
  if (action === 'makeXlsx') return makeXlsx(event, scope.parkId);
  return { ok: false, error: '未知操作：' + action };
};
