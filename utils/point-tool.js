/* 现场点位录入工具：编号生成 / 查重 / 流水建议 / CSV 导出。
   纯函数、无外部依赖、不写库，供点位页现场调试使用。
   编号口径沿用现行种子：[园区码]-[建筑码]-[分区]-[类别码]-[序号]。
   类别码全系统统一，其余段园区自定。 */
/* 全系统统一 12 类业务 / 16 个类别码 / 5 个大类（2026-12-28 用户确认落地）：
   大类口径：消防检查 / 特种设备 / 用电安全 / 相关方 / 场所。
   消防检查 4xx：402 消火栓 / 403 灭火器 / 406 水炮控制面板；
   特种设备 6xx：601 叉车（电）/ 604 叉车（油）/ 602 电梯 / 603 压力容器；
   用电安全 7xx：701 配电房 / 702 配电柜 / 703 配电箱；
   相关方 8xx/9xx：801 承租户 / 802 临时施工方 / 901 餐饮 / 902 安全培训（901/902 为历史占用）；
   场所 5xx：501 仓库 / 502 宿舍。
   402 字典名统一为「消火栓」，与 277 条存量点位 cat 字段一致；
   601 原「叉车（场内车辆）」自 2026-12-28 起拆为 601 叉车（电）与 604 叉车（油）。 */
var CAT_BIGS = ['消防检查', '特种设备', '用电安全', '相关方', '场所'];
var CAT_DICT = [
  { code: '402', name: '消火栓', big: '消防检查' },
  { code: '403', name: '灭火器', big: '消防检查' },
  { code: '406', name: '水炮控制面板', big: '消防检查' },
  { code: '601', name: '叉车（电）', big: '特种设备' },
  { code: '604', name: '叉车（油）', big: '特种设备' },
  { code: '602', name: '电梯', big: '特种设备' },
  { code: '603', name: '压力容器', big: '特种设备' },
  { code: '701', name: '配电房', big: '用电安全' },
  { code: '702', name: '配电柜', big: '用电安全' },
  { code: '703', name: '配电箱', big: '用电安全' },
  { code: '801', name: '承租户', big: '相关方' },
  { code: '802', name: '临时施工方', big: '相关方' },
  { code: '901', name: '餐饮', big: '相关方' },
  { code: '902', name: '安全培训', big: '相关方' },
  { code: '501', name: '仓库', big: '场所' },
  { code: '502', name: '宿舍', big: '场所' }
];
var CAT_NAMES = {
  '402': '消火栓', '403': '灭火器', '406': '水炮控制面板',
  '601': '叉车（电）', '604': '叉车（油）', '602': '电梯', '603': '压力容器',
  '701': '配电房', '702': '配电柜', '703': '配电箱',
  '801': '承租户', '802': '临时施工方', '901': '餐饮', '902': '安全培训',
  '501': '仓库', '502': '宿舍'
};
/* 类别码 → 业务模块（点检项目）。与 utils/data-hub.js 的 CATEGORY 表同口径。
   新增类别时两处同步：这里 + data-hub 的 CATEGORY（及其云函数副本），否则云端会拒收。
   604 叉车（油）共用 forklift 点检模板；703 配电箱共用 electric_cab 点检模板。 */
var CAT_BIZ = {
  '402': 'fire', '403': 'fire', '406': 'fire',
  '601': 'forklift', '604': 'forklift', '602': 'lift', '603': 'vessel',
  '701': 'electric_room', '702': 'electric_cab', '703': 'electric_cab',
  '801': 'tenant', '802': 'contractor', '901': 'dining', '902': 'training',
  '501': 'warehouse', '502': 'dorm'
};
var BIG_OF = {};
CAT_DICT.forEach(function (c) { BIG_OF[c.code] = c.big; });
/* 未知码不再静默归 fire：由 parseTable 在解析阶段拒收 */
function bizOf(catCode) { return CAT_BIZ[String(catCode == null ? '' : catCode).trim()] || ''; }
function bigOf(catCode) { return BIG_OF[String(catCode == null ? '' : catCode).trim()] || ''; }
/* 业务模块（点检项目）显示名，与 data-hub 的 CATEGORY.checkModule 同口径；
   fire 保持既有「消防点检」显示，不改动 0.4.0 屏面口径 */
var BIZ_NAMES = {
  'fire': '消防点检', 'warehouse': '仓库', 'dorm': '宿舍',
  'forklift': '叉车（场内车辆）', 'lift': '电梯', 'vessel': '压力容器',
  'electric_room': '配电房', 'electric_cab': '配电柜',
  'tenant': '承租户', 'contractor': '临时施工方',
  'dining': '餐饮', 'training': '安全培训'
};

function pad(n, len) {
  var s = String(n);
  while (s.length < len) s = '0' + s;
  return s;
}

// 生成单条编号；序号自动补零到 2 位
function buildCode(p) {
  p = p || {};
  var park = String(p.park || '').trim().toUpperCase();
  var building = String(p.building || '').trim();
  var zone = String(p.zone || '').trim().toUpperCase();
  var cat = String(p.cat || '').trim();
  var serial = String(p.serial || '').trim();
  if (!park || !building || !zone || !cat || !serial) return '';
  if (!CAT_NAMES[cat]) return '';
  if (!/^\d+$/.test(serial)) return '';
  return park + '-' + building + '-' + zone + '-' + cat + '-' + pad(serial, 2);
}

// 给出的组（园区+建筑+分区+类别）下一个可用流水号
function suggestSerial(codes, p) {
  var prefix = String(p.park || '').trim().toUpperCase() + '-' + String(p.building || '').trim() + '-' + String(p.zone || '').trim().toUpperCase() + '-' + String(p.cat || '').trim() + '-';
  var max = 0;
  (codes || []).forEach(function (c) {
    c = String(c || '');
    if (c.indexOf(prefix) === 0) {
      var tail = c.slice(prefix.length);
      var n = parseInt(tail, 10);
      if (!isNaN(n) && n > max) max = n;
    }
  });
  return max + 1;
}

// 查重：返回 true 表示已存在
function exists(code, codes) {
  var target = String(code || '').toUpperCase();
  return (codes || []).some(function (c) { return String(c || '').toUpperCase() === target; });
}

// 解析整批粘贴的表格文本：支持 Excel 复制(制表符) 与 CSV(逗号)，自动识别表头。
// 列口径（无表头时约定顺序）：建筑 / 分区 / 类别 / 点位名称 / 序号(可空，自动流水)。
// 有表头时按表头关键字映射，顺序随便。类别可填 402 或"消火栓"，自动归一。
function splitLine(line, sep) {
  var out = [], cur = '', quoted = false;
  for (var i = 0; i < line.length; i++) {
    var ch = line.charAt(i);
    if (ch === '"') {
      if (quoted && line.charAt(i + 1) === '"') { cur += '"'; i++; }
      else quoted = !quoted;
    } else if (ch === sep && !quoted) { out.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  out.push(cur.trim());
  return out;
}
function normalizeCat(input) {
  var s = String(input == null ? '' : input).trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return CAT_NAMES[s] ? { code: s, name: CAT_NAMES[s] } : null;
  /* 精确匹配优先 → 别名表兜底；不再做双向包含匹配，
     避免「配电」这类含糊写法误命中 701 配电房（须填明确类别名或码）。 */
  var keys = Object.keys(CAT_NAMES);
  var i;
  for (i = 0; i < keys.length; i++) {
    if (CAT_NAMES[keys[i]] === s) return { code: keys[i], name: CAT_NAMES[keys[i]] };
  }
  /* 2026-12-28：叉车拆为 601 叉车（电）/ 604 叉车（油）后，含糊的「叉车 / 场内车辆」
     不再自动归类（避免把油叉误记成电叉），须填明确名称或 601/604，parseTable 会给出提示。 */
  var alias = {
    '消防栓': '消火栓', '室内消火栓': '消火栓', '室外消火栓': '消火栓',
    '水炮': '水炮控制面板', '水炮面板': '水炮控制面板', '炮': '水炮控制面板',
    '电瓶叉车': '叉车（电）', '电动叉车': '叉车（电）', '电叉': '叉车（电）',
    '内燃叉车': '叉车（油）', '柴油叉车': '叉车（油）', '油叉': '叉车（油）',
    '租户': '承租户', '承租单位': '承租户',
    '施工方': '临时施工方', '承包商': '临时施工方',
    '食堂': '餐饮', '餐饮场所': '餐饮', '培训': '安全培训'
  };
  if (alias[s]) s = alias[s];
  for (i = 0; i < keys.length; i++) {
    if (CAT_NAMES[keys[i]] === s) return { code: keys[i], name: CAT_NAMES[keys[i]] };
  }
  return null;
}
function mapHeader(header) {
  var map = {};
  header.forEach(function (h, i) {
    h = String(h || '');
    if (/园区/.test(h)) map.park = i;
    else if (/建筑|库/.test(h)) map.building = i;
    else if (/分区|区域/.test(h)) map.zone = i;
    else if (/大类|大项/.test(h)) map.big = i;          // 2026-12-28：大类列，用于与类别做归属校验
    else if (/类别|标准号|类型|分类/.test(h)) map.cat = i;
    else if (/序号|流水/.test(h)) map.serial = i;
    else if (/名称|点位/.test(h)) map.name = i;
    /* 责任人列（2026-12-17 补）：此前 mapHeader 不识别「责任人」，整列被丢弃，
       导致表格里填了责任人也导不进去（owner 恒空 → 入云后扫码点检会被指派校验拦下）。
       「责任人」须排在「名称/点位」之后判断，避免「责任人名称」这类表头被 name 抢先匹配。 */
    else if (/责任人|负责人|责任人姓名|责任岗位/.test(h)) map.owner = i;
  });
  /* 若同时出现「责任人」与「责任人姓名」两列，取后者（更具体） */
  return map;
}
function parseTable(text, opt) {
  opt = opt || {};
  var defPark = String(opt.park || '').trim().toUpperCase();
  /* 本园区「建筑+分区」合法组合与汉字↔码反查表（由 pages/points 传 park-layout.pairsOf(park)）：
     传了就收紧校验，园区不符或组合不在对照表内一律拒绝并提示查基础表；
     同时支持现场表格填汉字「蔡甸分公司 / 1号库 / A区」，按基础字典反查为
     CD / 01 / A 后生成标准五段码，保证现场可读与机器唯一性同源；
     不传则保持旧行为（兼容历史调试与旧自检调用）。 */
  var legalPairs = null, parkByName = null, buildingByName = null, zoneNameByPair = null;
  /* 反向表：码 → 可读名，供缺省点位名称显示「灭火器 1号库 A区 01」而不是「灭火器 01库 A区 01」 */
  var buildingNameByCode = null, zoneNameByKey = null;
  if (opt.layout && opt.layout.length) {
    legalPairs = {};
    parkByName = {};
    buildingByName = {};
    zoneNameByPair = {};
    buildingNameByCode = {};
    zoneNameByKey = {};
    opt.layout.forEach(function (p) {
      legalPairs[p.building + '-' + p.zone] = true;
      if (p.parkName) parkByName[String(p.parkName).trim()] = p.park;
      if (p.buildingName) buildingByName[String(p.buildingName).trim()] = p.building;
      if (p.zoneName) zoneNameByPair[p.building + '|' + String(p.zoneName).trim()] = p.zone;
      if (p.buildingName) buildingNameByCode[p.building] = p.buildingName;
      if (p.zoneName) zoneNameByKey[p.building + '|' + p.zone] = p.zoneName;
    });
  }
  var lines = String(text || '').replace(/\r/g, '').split('\n').filter(function (l) { return String(l).trim(); });
  if (!lines.length) return { rows: [], errors: ['没有内容'] };
  var sep = lines[0].indexOf('\t') >= 0 ? '\t' : (lines[0].indexOf(',') >= 0 ? ',' : '\t');
  var cells = lines.map(function (l) { return splitLine(l, sep); });
  var header = cells[0];
  // 至少 2 列命中表头关键词才算表头行，避免点位名称里含"类别/名称"等字被误判
  var hasHeader = header.filter(function (c) { return /建筑|分区|类别|大类|名称|序号|点位|标准号/.test(c); }).length >= 2;
  var map = hasHeader ? mapHeader(header) : { building: 0, zone: 1, cat: 2, name: 3, serial: 4 };
  var start = hasHeader ? 1 : 0;
  var existing = (opt.existingCodes || []).map(function (c) { return String(c || '').toUpperCase(); });
  var used = {}, counter = {};
  existing.forEach(function (c) { used[c] = true; });
  var rows = [], errors = [];
  for (var r = start; r < cells.length; r++) {
    var c = cells[r];
    if (!c.some(function (x) { return String(x).trim(); })) continue;
    var parkRaw = (map.park != null && c[map.park]) ? String(c[map.park]).trim() : '';
    var buildingRaw = map.building != null ? String(c[map.building] || '').trim() : '';
    var zoneRaw = map.zone != null ? String(c[map.zone] || '').trim() : '';
    var park = parkRaw ? parkRaw.toUpperCase() : defPark;
    var building = buildingRaw;
    var zone = zoneRaw.toUpperCase();
    if (legalPairs) {
      /* 园区名 → 园区码；建筑名 → 建筑码；分区名按「建筑码|分区名」联合反查，
         避免「单体」在门房/办公区/车棚三处重复时误配。码值输入原样通过。 */
      if (parkRaw && parkByName[parkRaw]) park = parkByName[parkRaw];
      if (buildingRaw && buildingByName[buildingRaw]) building = buildingByName[buildingRaw];
      if (zoneRaw && zoneNameByPair[building + '|' + zoneRaw]) zone = zoneNameByPair[building + '|' + zoneRaw];
    }
    var catRaw = map.cat != null ? c[map.cat] : '';
    var cat = normalizeCat(catRaw);
    var bigRaw = map.big != null ? String(c[map.big] || '').trim() : '';
    var name = map.name != null ? String(c[map.name] || '').trim() : '';
    var serialRaw = map.serial != null ? String(c[map.serial] || '').trim() : '';
    if (!cat && catRaw && String(catRaw).trim()) {
      var rawCat = String(catRaw).trim();
      var hint = /叉车|场内车辆/.test(rawCat)
        ? '；叉车已拆分为「叉车（电）」601 与「叉车（油）」604，请填明确名称或对应码'
        : '';
      errors.push('第' + (r + 1) + '行类别「' + rawCat + '」无法识别，已跳过' + hint + '（请填 16 类标准类别码或类别名称，见点位页类别字典）');
      continue;
    }
    if (!park || !building || !zone || !cat) {
      errors.push('第' + (r + 1) + '行缺字段（建筑/分区/类别必填）');
      continue;
    }
    /* 大类列（2026-12-28 新增）：填了就校验「大类—类别」归属一致，防止选错大类蒙混入库；
       不填不报错（兼容无大类列的旧录入表）。 */
    if (bigRaw) {
      if (CAT_BIGS.indexOf(bigRaw) < 0) {
        errors.push('第' + (r + 1) + '行大类「' + bigRaw + '」无法识别，已跳过（须为 ' + CAT_BIGS.join(' / ') + '）');
        continue;
      }
      var catBig = bigOf(cat.code);
      if (catBig !== bigRaw) {
        errors.push('第' + (r + 1) + '行大类「' + bigRaw + '」与类别「' + cat.name + '」不符（' + cat.name + ' 属「' + catBig + '」），已跳过');
        continue;
      }
    }
    if (defPark && park !== defPark) {
      errors.push('第' + (r + 1) + '行园区「' + (parkRaw || park) + '」与当前园区不符，已跳过');
      continue;
    }
    if (legalPairs && !legalPairs[building + '-' + zone]) {
      errors.push('第' + (r + 1) + '行建筑/分区「' + buildingRaw + '-' + zoneRaw + '」不在本园区对照表内（先下载建筑·分区码基础表），已跳过');
      continue;
    }
    var prefix = park + '-' + building + '-' + zone + '-' + cat.code + '-';
    if (counter[prefix] == null) {
      var mx = 0;
      existing.forEach(function (code) {
        if (code.indexOf(prefix) === 0) {
          var n = parseInt(code.slice(prefix.length), 10);
          if (!isNaN(n) && n > mx) mx = n;
        }
      });
      counter[prefix] = mx;
    }
    var want = (/^\d+$/.test(serialRaw)) ? parseInt(serialRaw, 10) : 0;
    var n = want > 0 ? want : (counter[prefix] + 1);
    var code = '', guard = 0;
    while (guard++ < 10000) {
      code = buildCode({ park: park, building: building, zone: zone, cat: cat.code, serial: String(n) });
      if (!used[code]) break;
      n++;
    }
    used[code] = true; counter[prefix] = n;
    /* 责任人列（2026-12-17 补）：表格里填了就以表格为准；没填则为空，
       由调用方（数据页）回落到界面上选的责任人下拉。 */
    var ownerRaw = map.owner != null ? String(c[map.owner] || '').trim() : '';
    /* 缺省名称（2026-12-28）：录入表已删「名称」列，由系统按类别+建筑名+分区名+序号生成，
       如「灭火器 1号库 A区 01」；查不到可读名时退回原始输入（码值）。 */
    var bldLabel = (buildingNameByCode && buildingNameByCode[building]) || buildingRaw || building;
    var zoneLabel = (zoneNameByKey && zoneNameByKey[building + '|' + zone]) || zoneRaw || (zone + '区');
    rows.push({
      park: park, building: building, zone: zone, cat: cat.code, catName: cat.name,
      serial: pad(n, 2), code: code, owner: ownerRaw,
      name: name || (cat.name + ' ' + bldLabel + ' ' + zoneLabel + ' ' + pad(n, 2))
    });
  }
  return { rows: rows, errors: errors };
}

// 生成 CSV（带 BOM，Excel 打开中文不乱码）
function toCSV(rows, headers) {
  headers = headers || ['园区码', '建筑', '分区', '类别', '点位编号', '点位名称'];
  function cell(v) {
    var s = v == null ? '' : String(v);
    if (/[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
    return s;
  }
  var lines = [headers.map(cell).join(',')];
  (rows || []).forEach(function (r) {
    lines.push([r.park, r.building, r.zone, r.catName || r.cat, r.code, r.name].map(cell).join(','));
  });
  return '\uFEFF' + lines.join('\r\n');
}

/* 生成「点位录入空表」CSV（2026-12-28 修订，原「检查项空表」）
   用途：录入点位时用的通用空白表（与点检记录/统计解耦）。
   2026-12-28 用户口径：
     ① 检查项后期作为记录与统计的项目，录入阶段所有录入表不再展示检查项；
     ② 16 类空表结构相同，合并为一张通用空表；
     ③ 加大类列：建筑 / 分区 / 大类 / 类别 / 序号 / 责任人，大类决定类别（联动的源表见基础表）；
     ④ 名称列去掉（与类别重复），改善由导入时按「类别+建筑+分区+序号」自动生成。
   items / bizName / catOpts / park 保留形参以兼容既有调用，本函数只输出表头 + 30 行空白。 */
function toChecklistBlankCSV(items, bizName, catOpts, park) {
  function cell(v) {
    var s = v == null ? '' : String(v);
    if(/[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
    return s;
  }
  var head = ['建筑', '分区', '大类', '类别', '序号', '责任人'];
  var lines = [head.map(cell).join(',')];
  var BLANK_ROWS = 30;
  for (var i = 0; i < BLANK_ROWS; i++) {
    lines.push(['', '', '', '', '', ''].map(cell).join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}

/* 共享字典清单块 + 动态定义名（2026-12-28 三表版与两表版同口径抽离）：
   两处导出表（三表版「统一输入导出」与两表版「点位录入空表」）共用同一份清单与定义名，
   避免各自内联维护下拉口径导致漂移。清单列：建筑清单 / 分区清单 / 大类清单 / 5 个大类各自类别清单；
   定义名引用 sheetName 的对应列，续加一行即自动多一个下拉项。
   返回 { items: [{ col, header, values }], definedNames: [{ name, value }] }。 */
function buildDictLists(parkCode, sheetName, startCol0) {
  var code = String(parkCode || '').trim().toUpperCase();
  var lay = require('./park-layout.js');
  var buildings = [], zones = [];
  lay.pairsOf(code).forEach(function (p) {
    if (buildings.indexOf(p.buildingName) < 0) buildings.push(p.buildingName);
    if (zones.indexOf(p.zoneName) < 0) zones.push(p.zoneName);
  });
  var catByBig = {};
  CAT_BIGS.forEach(function (b) { catByBig[b] = []; });
  CAT_DICT.forEach(function (c) { if (catByBig[c.big]) catByBig[c.big].push(c.name); });
  function colLetter(n) {
    var s = '';
    while (n > 0) { var m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
    return s;
  }
  var sh = "'" + String(sheetName || '基础表') + "'";
  function dn(name, colIdx0, lastRow) {
    var L = colLetter(colIdx0 + 1);
    return { name: name,
      value: 'OFFSET(' + sh + '!$' + L + '$2,0,0,MAX(1,COUNTA(' + sh + '!$' + L + '$2:$' + L + '$' + lastRow + ')),1)' };
  }
  var items = [], definedNames = [], c = startCol0 || 0;
  function add(name, header, values, lastRow) {
    items.push({ col: c, header: header, values: values });
    definedNames.push(dn(name, c, lastRow));
    c++;
  }
  if (buildings.length) add('BLD_LIST', '建筑清单', buildings, 200);
  if (zones.length) add('ZONE_LIST', '分区清单', zones, 200);
  add('BIG_LIST', '大类清单', CAT_BIGS, 200);
  CAT_BIGS.forEach(function (b) { add(b, b + '（类别清单）', catByBig[b] || [], 50); });
  return { items: items, definedNames: definedNames };
}

/* 与 buildDictLists 配套的「大类 → 类别」两级联动下拉（A1 口径）：
   cols = { big, cat } 为列字母（不含行号），lastRow 为覆盖末行；
   先选大类才能选类别，stop 阻止手输无效类别。 */
function linkedCatValidations(cols, lastRow) {
  var r = [];
  if (cols.building) r.push({ range: cols.building + '2:' + cols.building + lastRow, formula: 'BLD_LIST' });
  if (cols.zone) r.push({ range: cols.zone + '2:' + cols.zone + lastRow, formula: 'ZONE_LIST' });
  r.push({ range: cols.big + '2:' + cols.big + lastRow, formula: 'BIG_LIST' });
  r.push({ range: cols.cat + '2:' + cols.cat + lastRow, formula: 'INDIRECT($' + cols.big + '2)' });
  return r;
}

/* 两表版「点位录入空表」工作簿（2026-12-28 用户确认；模板放表1，下拉由表1生成）：
   表1「基础表」：A-E 建筑·分区码对照（park-layout）；G-H 大类 | 类别（16 类）；J 建筑清单；
                 K 分区清单；L 大类清单；M-Q 五个大类各自的类别清单（列名「大类（类别清单）」）。
   表2「点位录入空表」：建筑 | 分区 | 大类 | 类别 | 序号 | 责任人 六列 30 行；
       A/B/C 由表1 清单经定义名（OFFSET+COUNTA 动态取非空）下拉；
       D 用 INDIRECT($C2) 按所填大类联动到表1 对应列（先选大类才能选类别）；
       E 序号 01-10 stop；F 责任人手填（名册在云端，导出时不下发）。
   表1 清单每列续加一行，表2 对应下拉自动多一项，无需改公式或重下。
   返回 { sheets, definedNames } 交 pages/points._shareXlsx → qrpdf makeXlsx 落 .xlsx。 */
function buildBlankWorkbook(parkCode) {
  var code = String(parkCode || '').trim().toUpperCase();
  var lay = require('./park-layout.js');
  var base = csvToRows(lay.toLayoutCSV(code));
  var buildings = [], zones = [];
  lay.pairsOf(code).forEach(function (p) {
    if (buildings.indexOf(p.buildingName) < 0) buildings.push(p.buildingName);
    if (zones.indexOf(p.zoneName) < 0) zones.push(p.zoneName);
  });
  var catByBig = {};
  CAT_BIGS.forEach(function (b) { catByBig[b] = []; });
  CAT_DICT.forEach(function (c) { if (catByBig[c.big]) catByBig[c.big].push(c.name); });

  var lists = buildDictLists(code, '基础表', 9);
  var maxRow = Math.max(base.length || 1, CAT_DICT.length + 1, buildings.length + 1,
    zones.length + 1, CAT_BIGS.length + 1);
  var maxCol = 9 + lists.items.length;        // A-E | G-H | J 起清单块 → 17 列
  var grid = [];
  for (var r = 0; r < maxRow; r++) {
    var row = [];
    for (var c = 0; c < maxCol; c++) row.push('');
    grid.push(row);
  }
  function put(rr, cc, v) { if (rr >= 0 && rr < maxRow && cc >= 0 && cc < maxCol) grid[rr][cc] = v; }
  base.forEach(function (br, ri) { (br || []).forEach(function (v, ci) { if (ci < 5) put(ri, ci, v); }); });
  put(0, 6, '大类'); put(0, 7, '类别');
  CAT_DICT.forEach(function (c, i) { put(i + 1, 6, c.big); put(i + 1, 7, c.name); });
  lists.items.forEach(function (it) {
    put(0, it.col, it.header);
    it.values.forEach(function (v, i) { put(i + 1, it.col, v); });
  });
  var definedNames = lists.definedNames;

  var blankRows = [['建筑', '分区', '大类', '类别', '序号', '责任人']];
  for (var i = 0; i < 30; i++) blankRows.push(['', '', '', '', '', '']);
  var validations = linkedCatValidations({
    building: buildings.length ? 'A' : '', zone: zones.length ? 'B' : '', big: 'C', cat: 'D'
  }, 600);
  validations.push({ range: 'E2:E600', list: ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10'] });

  return {
    sheets: [
      { name: '基础表', rows: grid },
      { name: '点位录入空表', rows: blankRows, validations: validations }
    ],
    definedNames: definedNames
  };
}

/* 「点位录入表」CSV：园区固定 + 建筑/分区只列本园区对照表合法组合 + 序号按 01/02/03 预排。
   列顺序按用户口径：园区 / 类别 / 建筑 / 分区 / 序号 / 名称 / 责任人，
   与 mapHeader 关键词逐列对应；建筑、分区、序号、园区四段已固定，现场只填 16 类类别与名称/责任人，
   用不到的行删掉即减少点位，需增加就续 04、05……。UTF-8 BOM + CRLF，与空表同口径。 */
function toPointEntryCSV(parkCode, opt) {
  var pairs = require('./park-layout.js').pairsOf(parkCode);
  if (!pairs.length) return '';
  opt = opt || {};
  var serials = opt.serials || ['01', '02', '03'];
  function cell(v) {
    var s = v == null ? '' : String(v);
    if (/[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
    return s;
  }
  var head = ['园区', '类别', '建筑', '分区', '序号', '名称', '责任人'];
  var lines = [head.map(cell).join(',')];
  pairs.forEach(function (p) {
    serials.forEach(function (s) {
      lines.push([p.park, '', p.building, p.zone, s, '', ''].map(cell).join(','));
    });
  });
  return '\uFEFF' + lines.join('\r\n');
}

/* 把本工具导出的 CSV 文本还原成二维数组（供云端 xlsx 生成器复用，保证与 CSV 逐字同源） */
function csvToRows(csv) {
  const lines = String(csv || '').replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n')
    .filter(function (l) { return String(l).trim(); });
  return lines.map(function (l) {
    const out = [];
    let cur = '', q = false;
    for (let i = 0; i < l.length; i++) {
      const ch = l.charAt(i);
      if (ch === '"') {
        if (q && l.charAt(i + 1) === '"') { cur += '"'; i++; } else q = !q;
      } else if (ch === ',' && !q) { out.push(cur.trim()); cur = ''; }
      else cur += ch;
    }
    out.push(cur.trim());
    return out;
  });
}

module.exports = {
  csvToRows: csvToRows,
  CAT_DICT: CAT_DICT,
  CAT_NAMES: CAT_NAMES,
  CAT_BIGS: CAT_BIGS,
  buildBlankWorkbook: buildBlankWorkbook,
  buildDictLists: buildDictLists,
  linkedCatValidations: linkedCatValidations,
  buildCode: buildCode,
  suggestSerial: suggestSerial,
  exists: exists,
  normalizeCat: normalizeCat,
  parseTable: parseTable,
  toCSV: toCSV,
  toChecklistBlankCSV: toChecklistBlankCSV,
  toPointEntryCSV: toPointEntryCSV,
  bizOf: bizOf,
  bigOf: bigOf,
  BIZ_NAMES: BIZ_NAMES,
  CAT_BIZ: CAT_BIZ
};
