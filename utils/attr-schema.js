/* 类别属性附表字典（2026-12-25 三表版方案）
   口径：主干「统一输入导出」7 列永久固定，承担 14 类共通身份与派单；
         每个类别的规格与台账属性放独立附表，由本文件的属性字典受控生成。
   积木式扩展：新增类别只在本文件追加一份 SCHEMA 与字典，不动主表列、
         五段编码、模块开关与页面准入。
   本文件供小程序端导出与自检使用；云函数独立部署，云端解析口径见
         cloudfunctions/datahub/attr-schema.js，两份枚举与列顺序须同步。 */
'use strict';

const FIRE_HEADERS = [
  '点位编号', '二维码编号', '类别', '干粉35KG', '干粉4KG', '水基3KG', '水枪',
  '钢印号/器身编号', '生产日期', '上次换药/检验', '下次应检', '压力表指针',
  '瓶体与喷管', '保险销与铅封', '被遮挡圈占', '核对结论', '照片序号', '备注'
];

/* 属性字典：基础表右侧随表下发，供现场理解每列口径 */
const FIRE_ATTR_DICT = [
  ['属性名', '适用类别', '类型', '单位 / 枚举', '填报口径'],
  ['干粉35KG', '灭火器(403)', '数量', '具', '按现场实际数量填数字，无则填 0'],
  ['干粉4KG', '灭火器(403)', '数量', '具', '按现场实际数量填数字，无则填 0'],
  ['水基3KG', '灭火器(403)', '数量', '具', '按现场实际数量填数字，无则填 0'],
  ['水枪', '消火栓(402)', '数量', '支', '消火栓行固定填 1'],
  ['钢印号/器身编号', '灭火器(403)', '文本', '—', '瓶体肩部钢印或铭牌出厂编号，无填「无」'],
  ['生产日期', '灭火器(403)', '日期', 'yyyy-mm-dd', '按瓶体钢印年月；只知年月填当月1日并备注'],
  ['上次换药/检验', '灭火器(403)', '日期/文本', 'yyyy-mm-dd / 未检', '查上次维修合格证标签日期，未检过填「未检」'],
  ['下次应检', '灭火器(403)', '日期', 'yyyy-mm-dd', '生产日期 + 5 年，不手工覆盖'],
  ['压力表指针', '灭火器(403)', '枚举', '正常/黄区/红区/无压力表', '现场核对后选择'],
  ['瓶体与喷管', '灭火器(403)', '枚举', '正常/轻微锈蚀/明显锈蚀/喷管龟裂/缺失', '现场核对后选择'],
  ['保险销与铅封', '灭火器(403)', '枚举', '正常/铅封断/保险销缺失', '铅封断或销缺失视为已使用，须换药重装'],
  ['被遮挡圈占', '全部消防', '枚举', '否/是', '是＝A 级红线，能清当场清，清不了开隐患单'],
  ['核对结论', '全部消防', '枚举', '相符/数量不符/缺件/已失效超期/需维修/未找到/待补录', '七选一，不空着'],
  ['照片序号', '全部消防', '文本', '—', '手机照片文件序号，如 IMG_0231 写 0231'],
  ['备注', '全部消防', '文本', '—', '写清差异与处理情况']
];

const FIRE_ENUMS = {
  '类别': ['消火栓', '灭火器', '水炮控制面板'],
  '压力表指针': ['正常', '黄区', '红区', '无压力表'],
  '瓶体与喷管': ['正常', '轻微锈蚀', '明显锈蚀', '喷管龟裂', '缺失'],
  '保险销与铅封': ['正常', '铅封断', '保险销缺失'],
  '被遮挡圈占': ['否', '是'],
  '核对结论': ['相符', '数量不符', '缺件', '已失效超期', '需维修', '未找到', '待补录']
};

/* 规格四列 → 点位 spec 键（与 fire-points-seed.js 的 g35/g4/w3/gun 一致） */
const SPEC_COLS = { '干粉35KG': 'g35', '干粉4KG': 'g4', '水基3KG': 'w3', '水枪': 'gun' };
/* 台账列 → 点位字段名（与 fire-points-seed.js / data-hub.js 一致） */
const ATTR_COLS = {
  '钢印号/器身编号': 'stamp', '生产日期': 'prod', '上次换药/检验': 'lastCheck',
  '下次应检': 'nextDue', '压力表指针': 'pressure', '瓶体与喷管': 'body',
  '保险销与铅封': 'seal', '被遮挡圈占': 'blocked', '核对结论': 'conclusion',
  '照片序号': 'photo', '备注': 'remark'
};

function idxOf(name) { return FIRE_HEADERS.indexOf(name); }

/* 生成附表下拉配置（range 按实际行数，空表至少给 2 行） */
function fireValidations(lastRow) {
  const end = Math.max(2, Number(lastRow) || 2);
  return [
    { range: 'C2:C' + end, list: FIRE_ENUMS['类别'] },
    { range: 'L2:L' + end, list: FIRE_ENUMS['压力表指针'] },
    { range: 'M2:M' + end, list: FIRE_ENUMS['瓶体与喷管'] },
    { range: 'N2:N' + end, list: FIRE_ENUMS['保险销与铅封'] },
    { range: 'O2:O' + end, list: FIRE_ENUMS['被遮挡圈占'] },
    { range: 'P2:P' + end, list: FIRE_ENUMS['核对结论'] }
  ];
}

function cell(v) { return v == null ? '' : String(v); }

/* 从 277 条消防点位种子生成附表行（含表头），供三表版导出与存量回填预览 */
function fireAttrRows(areas) {
  const out = [FIRE_HEADERS.slice()];
  (areas || []).forEach(function (a) {
    (a.points || []).forEach(function (p) {
      const sp = p.spec || {};
      const row = FIRE_HEADERS.map(function (h) {
        if (h === '点位编号') return cell(p.pn);
        if (h === '二维码编号') return cell(p.c);
        if (h === '类别') return cell(p.cat);
        if (SPEC_COLS[h]) return cell(sp[SPEC_COLS[h]]);
        return cell(p[ATTR_COLS[h]]);
      });
      out.push(row);
    });
  });
  return out;
}

/* 解析回传的消防附表行 → { patches: { 二维码编号: patch }, errors: [] }
   校验：表头须完整、主键二维码编号必填、类别与规格列按类别互斥、枚举值在白名单内。
   严格区分「空」与「0」：空串 → null（表示不填），'0' → 数字 0（表示现场确认无此规格）。 */
function parseFireAttrRows(rows) {
  const out = { patches: {}, errors: [] };
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return out;
  const head = (list[0] || []).map(function (c) { return String(c == null ? '' : c).trim(); });
  const map = {};
  FIRE_HEADERS.forEach(function (h) { map[h] = head.indexOf(h); });
  const missing = FIRE_HEADERS.filter(function (h) { return map[h] < 0; });
  if (missing.length) {
    out.errors.push('附表缺少列：' + missing.join('、'));
    return out;
  }
  for (let i = 1; i < list.length; i++) {
    const r = list[i] || [];
    const get = function (h) { return String(r[map[h]] == null ? '' : r[map[h]]).trim(); };
    const code = get('二维码编号').toUpperCase();
    if (!code) { out.errors.push('附表第' + (i + 1) + '行缺二维码编号，已跳过'); continue; }
    const cat = get('类别');
    if (FIRE_ENUMS['类别'].indexOf(cat) < 0) {
      out.errors.push('附表第' + (i + 1) + '行类别「' + cat + '」不在消防三类内，已跳过');
      continue;
    }
    const std = cat === '消火栓' ? '402' : (cat === '灭火器' ? '403' : '406');
    const spec = {}, patch = { code: code, std: std, pn: get('点位编号'), spec: spec };
    let bad = false;
    Object.keys(SPEC_COLS).forEach(function (h) {
      const raw = get(h), k = SPEC_COLS[h];
      if (std === '402') {
        if (h === '水枪') {
          if (raw !== '' && raw !== '1') { out.errors.push('附表第' + (i + 1) + '行消火栓水枪须为 1'); bad = true; }
          else if (raw === '1') spec.gun = 1;
        } else if (raw !== '') { out.errors.push('附表第' + (i + 1) + '行消火栓不得填灭火器规格列「' + h + '」'); bad = true; }
      } else if (std === '403') {
        if (h === '水枪') {
          if (raw !== '') { out.errors.push('附表第' + (i + 1) + '行灭火器不得填水枪列'); bad = true; }
        } else if (raw !== '') {
          if (!/^\d+$/.test(raw)) { out.errors.push('附表第' + (i + 1) + '行「' + h + '」须填非负整数'); bad = true; }
          else spec[k] = Number(raw);
        }
      } else if (raw !== '') {
        out.errors.push('附表第' + (i + 1) + '行水炮控制面板规格四列须留空'); bad = true;
      }
    });
    Object.keys(FIRE_ENUMS).forEach(function (h) {
      if (h === '类别') return;
      const raw = get(h);
      if (raw && FIRE_ENUMS[h].indexOf(raw) < 0) {
        out.errors.push('附表第' + (i + 1) + '行「' + h + '」取值「' + raw + '」不在下拉枚举内'); bad = true;
      }
    });
    if (bad) continue;
    Object.keys(ATTR_COLS).forEach(function (h) {
      patch[ATTR_COLS[h]] = get(h);
    });
    out.patches[code] = patch;
  }
  return out;
}

module.exports = {
  FIRE_SHEET_NAME: '消防规格与台账',
  FIRE_HEADERS: FIRE_HEADERS,
  FIRE_ATTR_DICT: FIRE_ATTR_DICT,
  FIRE_ENUMS: FIRE_ENUMS,
  SPEC_COLS: SPEC_COLS,
  ATTR_COLS: ATTR_COLS,
  fireValidations: fireValidations,
  fireAttrRows: fireAttrRows,
  parseFireAttrRows: parseFireAttrRows
};
