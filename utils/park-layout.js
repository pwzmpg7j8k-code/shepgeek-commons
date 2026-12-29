/* 园区建筑码 · 分区码对照字典（2026-12-25 用户拍板：本阶段只做蔡甸）
   口径：园区码（CD/DXH/XN）与类别码（402–902）全系统统一；
         建筑码（2 位数字）与分区码（1 位大写字母）按园区各建一张对照表。
   蔡甸 CD 本表与 277 枚已印标牌（utils/qr-legacy-277.js）及
   utils/fire-points-seed.js 的 23 个「建筑+分区」组合逐条一致，不得随意重排。
   后续东西湖 DXH、咸宁 XN 确认建筑/分区清单后，各追加一份到 PARK_LAYOUT 即可，
   不触动模块开关、能力注册与页面准入。 */
'use strict';

var ZONE_NAMES = {
  A: 'A区', B: 'B区', C: 'C区', D: 'D区',
  M: '单体', K: '厨房', O: '单体'
};

var PARK_LAYOUT = {
  CD: {
    parkId: 'P001',
    short: '蔡甸分公司',
    buildings: [
      { code: '01', name: '1号库', zones: [['A', 'A区'], ['B', 'B区'], ['C', 'C区'], ['D', 'D区']] },
      { code: '02', name: '2号库', zones: [['A', 'A区'], ['B', 'B区'], ['C', 'C区'], ['D', 'D区']] },
      { code: '03', name: '3号库', zones: [['A', 'A区'], ['B', 'B区'], ['C', 'C区'], ['D', 'D区']] },
      { code: '04', name: '4号库', zones: [['A', 'A区'], ['B', 'B区'], ['C', 'C区'], ['D', 'D区']] },
      { code: '05', name: '5号库', zones: [['A', 'A区'], ['B', 'B区'], ['C', 'C区']] },
      { code: '06', name: '门房', zones: [['M', '单体']] },
      { code: '07', name: '办公区', zones: [['K', '厨房'], ['O', '单体']] },
      { code: '08', name: '车棚', zones: [['C', '单体']] }
    ]
  }
};

function layoutOf(parkCode) {
  return PARK_LAYOUT[String(parkCode || '').trim().toUpperCase()] || null;
}

/* 展开为具体「建筑+分区」行：每个组合一条，二维码示例为五段编码前3段 */
function pairsOf(parkCode) {
  var lay = layoutOf(parkCode);
  if (!lay) return [];
  var code = String(parkCode || '').trim().toUpperCase();
  var out = [];
  lay.buildings.forEach(function (b) {
    (b.zones || []).forEach(function (z) {
      /* 分区名称按「建筑+分区」配对给出：08 车棚的 C 是「单体」，
         与 01–04 库房的「C区」同码不同名，不能只按分区码全局映射。 */
      var zc = Array.isArray(z) ? z[0] : z;
      var zn = Array.isArray(z) ? z[1] : (ZONE_NAMES[zc] || zc);
      out.push({
        park: code,
        parkName: lay.short || code,
        building: b.code,
        buildingName: b.name,
        zone: zc,
        zoneName: zn,
        prefix: code + '-' + b.code + '-' + zc
      });
    });
  });
  return out;
}

function zoneName(code) { return ZONE_NAMES[String(code || '').trim().toUpperCase()] || ''; }

/* 生成「建筑·分区码基础表」CSV：UTF-8 BOM + CRLF，与 toChecklistBlankCSV 同口径。
   列顺序：建筑码 / 建筑名称 / 分区码 / 分区名称 / 二维码示例；
   末尾留 3 行空白供后续新增建筑或分区登记（登记后须同步本字典与自检）。 */
function toLayoutCSV(parkCode) {
  var lay = layoutOf(parkCode);
  if (!lay) return '';
  function cell(v) {
    var s = v == null ? '' : String(v);
    if (/[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
    return s;
  }
  var head = ['建筑码', '建筑名称', '分区码', '分区名称', '二维码示例'];
  var lines = [head.map(cell).join(',')];
  pairsOf(parkCode).forEach(function (p) {
    lines.push([p.building, p.buildingName, p.zone, p.zoneName, p.prefix + '-...'].map(cell).join(','));
  });
  for (var i = 0; i < 3; i++) lines.push(['', '', '', '', ''].join(','));
  return '\uFEFF' + lines.join('\r\n');
}

module.exports = {
  PARK_LAYOUT: PARK_LAYOUT,
  ZONE_NAMES: ZONE_NAMES,
  layoutOf: layoutOf,
  pairsOf: pairsOf,
  zoneName: zoneName,
  toLayoutCSV: toLayoutCSV
};
