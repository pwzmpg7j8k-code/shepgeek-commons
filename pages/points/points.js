const ui = require('../../utils/ui.js');
const tool = require('../../utils/point-tool.js');
const qrcode = require('../../utils/qrcode.js');
const store = require('../../utils/store.js');
const camera = require('../../utils/camera.js');   // 隐私放行（requirePrivacy），选文件接口必需
const baseData = require('../../utils/base-data.js'); // 园区码→云端 parkId 映射（2026-12-28 空表下载修复）
const layout = require('../../utils/park-layout.js'); // 建筑码·分区码对照基础表（2026-12-25 本阶段蔡甸）
const attrSchema = require('../../utils/attr-schema.js'); // 类别属性附表字典（三表版：主干固定 + 附表自定义）
const fireSeed = require('../../utils/fire-points-seed.js'); // 277 条消防存量点位（附表回填预览）

// 云端点位库（2026-12-17 改版）：取消本地工作区暂存，录入校验后直接入云 pp_areas，
// 清单由 datahub.listPoints 从云端拉取，本机不再保留点位副本。园区隔离/parkId 由云端身份判定。
Page({
  data: {
    navItems: [], toastText: '', entered: false,
    // rows 为 points 的兼容别名（自检 journey 探针按 rows 读取初始空数组）
    park: 'CD', batchText: '', preview: [], previewErrors: [], points: [], rows: [],
    loadingCloud: false, cloudError: '',
    // 单条补录
    building: '', zone: '', catIndex: 0, cats: tool.CAT_DICT, serial: '', name: '',
    qrSize: 240, qr: { show: false, code: '', img: '' },
    // 责任人下拉（云端名册里的域管理员）；清单风琴树（点检类别→建筑→区域→点位）；出码范围按点检项目
    owners: [], ownerIndex: 0, tree: [], bizList: [], selBiz: {}, parkFull: '',
    // 风琴展开态记忆：id → 是否展开（2026-12-17 清单三级可折叠）
    openState: {},
    // 类别属性附表（三表版导入时由云端 parseFile 一并解出，随主表入云）
    attachRows: [], attachSheet: ''
  },
  onShow: function () {
    if (!ui.enter('points')) { this.setData({ entered: false }); return; }
    ui.setPage(this);
    // 园区码按当前身份自动带出（2026-12-19 删手填输入框后，编号前缀由此保证）
    const curPark = store.currentPark() || {};
    this.setData({ navItems: ui.nav('points'), entered: true, parkFull: curPark.name || '', park: curPark.code || 'CD' });
    this.loadCloudPoints();
    this.loadOwners();
  },
  // 责任人候选：直接读云端名册（roster 云函数只读 list）。
  // 说明：roster-config.SELF_MANAGE 管的是「负责人自助增减人员」，与这里「只读名册做下拉」是两件事，
  //       故不走 roster-service 的开关门禁；服务端仍按 OpenidRegistry→RoleMatrix 校验操作者身份。
  loadOwners: function () {
    const self = this;
    if (!wx.cloud || !wx.cloud.callFunction) return;
    wx.cloud.callFunction({
      name: 'roster',
      data: { action: 'list' },
      success: function (res) {
        const x = (res && res.result) || {};
        const people = (x.people || []).filter(function (p) { return p && p.role === 'admin' && p.active !== false; });
        self.setData({ owners: people.map(function (p) { return { name: p.name, title: p.title || '' }; }) });
      },
      fail: function () { /* 名册读不到不阻塞录入 */ }
    });
  },
  onOwner: function (e) { this.setData({ ownerIndex: Number(e.detail.value) }); },
  _ownerName: function () {
    const o = this.data.owners || [];
    const p = o[this.data.ownerIndex || 0];
    return p ? p.name : '';
  },
  _pointName: function (code) {
    const hit = (this.data.points || []).filter(function (p) { return p.code === code; })[0];
    return hit ? (hit.name || '') : '';
  },

  // ---- 云端点位库清单（只读，来源 datahub.listPoints） ----
  loadCloudPoints: function () {
    const self = this;
    if (!wx.cloud || !wx.cloud.callFunction) {
      this.setData({ cloudError: '云开发未初始化，无法读取云端点位库', points: [] });
      return;
    }
    this.setData({ loadingCloud: true, cloudError: '' });
    wx.cloud.callFunction({
      name: 'datahub',
      data: { action: 'listPoints' },
      success: function (res) {
        const x = (res && res.result) || {};
        if (!x.ok) {
          self.setData({ points: [], loadingCloud: false, cloudError: x.error || '云端读取失败' });
          return;
        }
        // 云端按 code 排序，稳定展示
        const list = (x.points || []).slice().sort(function (a, b) {
          return String(a.code).localeCompare(String(b.code));
        });
        /* 0.4.7.26 性能修正（2026-12-17 用户报「域管理员进去卡住了」）：
           本页只有域管理员能进（ui.enter 里 points 限 manager），而首次加载要把
           云端 278 条点位全量 setData 一次 —— 微信单次 setData 超过约 100KB
           就会阻塞渲染，现场观感就是「点进去卡住不动」。
           改法：树里只放展示必需的精简字段（code/name/owner/disabled），
           点位明细一律等用户展开到区域层才渲染；列表本体 rows 保持初始空数组，
           供 module-journey 探针读取（wxml 不用它）。 */
        const slim = (list || []).map(function (p) {
          return {
            code: p.code, name: p.name, owner: p.owner || '',
            disabled: p.disabled === true, biz: p.biz || 'fire',
            areaKey: p.areaKey || '', zone: p.zone || '',
            categoryCode: p.categoryCode || '', category: p.category || '',
            parkId: p.parkId || '',
          };
        });
        self.setData({ points: slim, rows: [], loadingCloud: false, cloudError: '',
          tree: self._buildTree(slim), bizList: self._buildBiz(slim) });      },
      fail: function (err) {
        const msg = String((err && err.errMsg) || '');
        self.setData({
          points: [], loadingCloud: false,
          cloudError: msg.indexOf('not found') >= 0 ? 'datahub 云函数未部署' : ('云端读取失败：' + (msg || '网络异常'))
        });
      }
    });
  },
  refresh: function () { this.loadCloudPoints(); },

  // 清单风琴树：点检类别 → 建筑 → 区域 → 点位（分组依据云端点的 biz/areaKey/zone）
  _buildTree: function (list) {
    const cats = {}, order = [];
    (list || []).forEach(function (p) {
      const biz = p.biz || 'fire';
      if (!cats[biz]) {
        cats[biz] = { biz: biz, name: tool.BIZ_NAMES[biz] || biz, n: 0, keys: {}, keyOrder: [] };
        order.push(biz);
      }
      const c = cats[biz];
      const key = p.areaKey || (String(p.code || '').split('-')[1] || '未分区');
      if (!c.keys[key]) { c.keys[key] = { key: key, n: 0, zones: {}, zoneOrder: [] }; c.keyOrder.push(key); }
      const k = c.keys[key];
      const zone = p.zone || '未分区';
      if (!k.zones[zone]) { k.zones[zone] = { zone: zone, n: 0, points: [] }; k.zoneOrder.push(zone); }
      const z = k.zones[zone];
      z.points.push({ code: p.code, name: p.name, owner: p.owner || '', disabled: p.disabled === true });
      z.n++; k.n++; c.n++;
    });
    /* 折叠态：默认类别层展开、建筑层收起、区域层收起（2026-12-17 用户报「打开了收不上来」，
       原实现三级全平铺、无任何折叠入口，现改为每级可点开/收起）。
       openState 记的是「用户手动设定的值」，未设过的走默认值；
       展示态 = 父级展开 && 自身设定值（父级收起时子级即便记着展开也不显示）。 */
    const st = this.data.openState || {};
    const DEF = { cat: true, bld: false, zone: false };
    const raw = function (id, kind) {
      return Object.prototype.hasOwnProperty.call(st, id) ? !!st[id] : DEF[kind];
    };
    return order.map(function (b) {
      const c = cats[b];
      const catOpen = raw('cat:' + b, 'cat');
      return {
        biz: c.biz, name: c.name, n: c.n, open: catOpen,
        keys: c.keyOrder.map(function (kk) {
          const k = c.keys[kk];
          const bId = 'bld:' + b + ':' + kk;
          const bOpen = catOpen && raw(bId, 'bld');
          return {
            key: k.key, n: k.n, open: bOpen,
            zones: k.zoneOrder.map(function (zz) {
              const z = k.zones[zz];
              const zId = 'zone:' + b + ':' + kk + ':' + zz;
              return { zone: zz, n: z.n, open: bOpen && raw(zId, 'zone'), points: z.points };
            })
          };
        })
      };
    });
  },
  /* 折叠切换（2026-12-17）：三级共用一个入口，按 id 记忆展开态并重建树。
     id 形如 cat:fire / bld:fire:2号库 / zone:fire:2号库:A 区。
     两个关键点：
       ① 顺序——必须先 setData 展开态、再重建树。同一次 setData 里表达式先求值，
          _buildTree 读到的会是上一帧的 openState，导致「点一下没反应、点两下才开」。
       ② 取值——按该层「当前实际值」翻转，而不是按「键是否存在」翻转：
          类别层默认展开（true），若按 !undefined 计算，首次点击会算出 true，等于没动。 */
  toggleTree: function (e) {
    const id = String((e.currentTarget && e.currentTarget.dataset.id) || '');
    if (!id) return;
    const kind = id.indexOf('cat:') === 0 ? 'cat' : (id.indexOf('bld:') === 0 ? 'bld' : 'zone');
    const DEF = { cat: true, bld: false, zone: false };
    const st = this.data.openState || {};
    const cur = Object.prototype.hasOwnProperty.call(st, id) ? !!st[id] : DEF[kind];
    const next = Object.assign({}, st);
    next[id] = !cur;
    this.setData({ openState: next });
    this.setData({ tree: this._buildTree(this.data.points || []) });
  },
  // 出码范围分组：按点检项目（biz）；分组随输入表格里的类别自动出现
  _buildBiz: function (list) {
    const m = {}, out = [];
    (list || []).forEach(function (p) {
      const biz = p.biz || 'fire';
      if (!m[biz]) { m[biz] = { biz: biz, name: tool.BIZ_NAMES[biz] || biz, n: 0, cats: [] }; out.push(biz); }
      m[biz].n++;
      const c = p.categoryCode || '';
      if (c && m[biz].cats.indexOf(c) < 0) m[biz].cats.push(c);
    });
    return out.map(function (b) {
      m[b].catsText = m[b].cats.join(' / ');
      return m[b];
    });
  },

  goNav: ui.goNav,
  noop: function () {},
  toast: function (msg) {
    this.setData({ toastText: msg });
    const self = this;
    setTimeout(function () { self.setData({ toastText: '' }); }, 1800);
  },

  // ---- 数据输入 · 批量表格粘贴（解析后直接入云，不留本地草稿） ----
  onField: function (e) {
    const o = {}; o[e.currentTarget.dataset.field] = e.detail.value; this.setData(o);
  },
  onCat: function (e) {
    this.setData({ catIndex: Number(e.detail.value) }, this.suggestSerial.bind(this));
  },
  cloudCodes: function () { return (this.data.points || []).map(function (x) { return x.code; }); },
  /* 从手机取表格文件导入（CSV/TXT）：电脑上把 Excel 另存为 CSV → 发到微信 → 这里选文件。
     云端负责编码自适应（UTF-8 / GBK）与分隔符探测，前端拿行数组后拼成 tab 文本，
     复用同一套 parseTable 校验与容错（类别别名 / 流水号 / 错行跳过）。 */
  importFile: function () {
    const that = this;
    /* 选文件失败不能静默（2026-12-17 用户报「按选择文件导入也没反应」）：
       原实现 fail 里什么都不做，权限拒绝 / API 不支持 / 真机不支持的扩展名
       全被吞成「点了没反应」。此处按 utils/camera.js 的错误分类范式分流，
       只有用户主动取消才静默，其余一律给出可执行提示。

       另：基础库 2.33.0 起（线上 2024-09-15 后生效），chooseMessageFile 属
       「会收集用户信息」的接口，必须先在后台隐私保护指引声明对应 scope，
       并在调用前走 requirePrivacyAuthorize；否则直接 fail errno 112
       「api scope is not declared in the privacy agreement」，
       且 success/fail 都不回调 —— 现场表现正是「按了没反应」。
       工程相机一侧早已适配（utils/camera.js），选择文件一侧原未适配，本轮补上。 */
    if (!wx.chooseMessageFile) {
      that.toast('当前基础库不支持选择文件，请升级微信后重试');
      return;
    }
    const doPick = function () {
      wx.chooseMessageFile({
        count: 1,
        type: 'file',
        extension: ['xlsx', 'csv', 'txt'],
        success: function (res) {
          const f = (res.tempFiles || [])[0];
          if (!f) { that.toast('没有选到文件'); return; }
          that._readFile(f);
        },
        fail: function (e) {
          const raw = String((e && e.errMsg) || '');
          if (/cancel/i.test(raw)) return;              // 用户主动取消，不打扰
          if (/privacy|not declared/i.test(raw)) { that.toast('需先同意隐私协议才能选择文件'); return; }
          if (/auth|scope|permission|deny/i.test(raw)) { that.toast('文件权限未开启，请在设置中允许'); return; }
          if (/not support|unsupported/i.test(raw)) { that.toast('当前环境不支持选择文件，请升级微信后重试'); return; }
          that.toast('选择文件失败：' + (raw.replace(/^\s*\w+:fail\s*/i, '').trim() || '未知错误'));
        },
      });
    };
    camera.requirePrivacy({
      onOk: doPick,
      onFail: function () { that.toast('需先同意隐私协议才能选择文件'); },
    });
  },
  /* 读取选中文件 → 小文件直传云函数解析（不落云存储），大文件先传云存储、云端读完即删 */
  _readFile: function (f) {
    const that = this;
    wx.getFileSystemManager().readFile({
      filePath: f.path,
      success: function (r) {
        try {
          const b64 = wx.arrayBufferToBase64(r.data);
          if (b64.length <= 700000) {
            that._parseViaCloud({ dataBase64: b64 }, f.name);   // 小文件：直传，完全不落云存储
          } else {
            that._uploadThenParse(f);                            // 大文件：临时上传，云端读完即删
          }
        } catch (e) {
          that.toast('文件读取失败，请重试');
        }
      },
      fail: function () { that.toast('文件读取失败，请重试'); },
    });
  },
  _uploadThenParse: function (f) {
    const that = this;
    wx.cloud.uploadFile({
      cloudPath: 'tmp_import/' + Date.now() + '_' + f.name,
      filePath: f.path,
      success: function (r) { that._parseViaCloud({ fileID: r.fileID }, f.name); },
      fail: function () { that.toast('文件上传失败，请重试'); },
    });
  },
  _parseViaCloud: function (payload) {
    const that = this;
    wx.cloud.callFunction({
      name: 'datahub',
      data: Object.assign({ action: 'parseFile' }, payload),
      success: function (res) {
        const r = (res && res.result) || {};
        if (!r.ok) { that.toast(that._fileErr(r)); return; }
        const text = (r.rows || []).map(function (row) {
          return row.map(function (c) { return String(c == null ? '' : c).replace(/[\t\r\n]/g, ' '); }).join('\t');
        }).join('\n');
        if (!text) { that.toast('文件里没有可解析的内容'); return; }
        /* 三表版：云端 parseFile 同时解出类别属性附表（如「消防规格与台账」），
           暂存后随主表一并交 importPoints，按点位编号补 spec / 台账字段。 */
        that.setData({
          batchText: text,
          attachRows: (r.attach && r.attach.rows) || [],
          attachSheet: (r.attach && r.attach.sheet) || ''
        });
        that.parseBatch();     // 走现成的解析预览与入云流程
      },
      fail: function () { that.toast('云端解析失败，请检查网络后重试'); },
    });
  },
  _fileErr: function (r) {
    const m = {
      XLSX_PARSE_FAIL: 'Excel 文件无法解析，请另存为标准 .xlsx 后重试',
      XLSX_LIB_MISSING: '云端表格解析组件尚未部署，请联系管理员部署 datahub',
      BAD_ENCODING: '文件编码无法识别，请在电脑上另存为 UTF-8 的 CSV',
      TOO_MANY_ROWS: '文件超过 ' + (r.max || 500) + ' 行，请拆分后再导入',
      EMPTY_FILE: '文件是空的',
      FILE_READ_FAIL: '文件读取失败，请重试',
      ROLE_DENIED: '只有域管理员可以导入点位',
    };
    return m[r.error] || ('导入失败：' + (r.error || '未知错误'));
  },
  parseBatch: function () {
    const r = tool.parseTable(this.data.batchText, {
      park: this.data.park,
      existingCodes: this.cloudCodes(),
      /* 收紧导入准入：建筑/分区必须命中本园区对照表（本阶段蔡甸 23 组），
         手填中文或错配（如 05-D）直接报错，不改动页面交互与样式。 */
      layout: layout.pairsOf(this.data.park)
    });
    this.setData({ preview: r.rows, previewErrors: r.errors });
    /* 责任人：表格里若含「责任人」列以列值为准，否则用下拉选中的域管理员。
       2026-12-17：改用 parseTable 直接返回的 row.owner（按行对齐，不会错位）；
       原实现按 lines[i+1] 反查原始行，一旦前面有行被跳过（格式有误），责任人会对到别的点位上。 */
    const defaultOwner = this._ownerName();
    if (defaultOwner) {
      const rows = (r.rows || []).map(function (x) {
        return Object.assign({}, x, { owner: x.owner || defaultOwner });
      });
      this.setData({ preview: rows });
    }
    this.toast(r.rows.length
      ? ('解析出 ' + r.rows.length + ' 条' + (r.errors.length ? '（' + r.errors.length + ' 行格式有误已跳过）' : ''))
      : '没解析出点位，请检查列顺序');
  },

  // 表格里的「责任人」列位置（没有则 -1）
  _ownerColIndex: function () {
    const lines = String(this.data.batchText || '').replace(/\r/g, '').split('\n').filter(function (l) { return String(l).trim(); });
    if (!lines.length) return -1;
    const head = lines[0].split('\t');
    for (let i = 0; i < head.length; i++) {
      if (/责任人|负责人|责任岗/.test(String(head[i] || ''))) return i;
    }
    return -1;
  },
  // ---- 点位写操作：停用 / 启用 / 改名称 / 删除（云端 datahub.updatePoint） ----
  pointOp: function (e) {
    const code = e.currentTarget.dataset.code;
    const op = e.currentTarget.dataset.op;
    if (!code || !op) return;
    const self = this;
    if (op === 'delete') {
      wx.showModal({
        title: '确认删除点位',
        content: '编号 ' + code + ' 将从云端点位库移除。已有点检记录的点位不能删除（会提示改用停用）。',
        confirmColor: '#c0392b',
        success: function (m) { if (m.confirm) self._doPointOp(code, op, ''); }
      });
      return;
    }
    if (op === 'rename') {
      wx.showModal({
        title: '修改名称', editable: true, placeholderText: '输入新的点位名称（编号不可改）',
        success: function (m) { if (m.confirm) self._doPointOp(code, op, String(m.content || '').trim()); }
      });
      return;
    }
    this._doPointOp(code, op, '');
  },
  _doPointOp: function (code, op, name) {
    const self = this;
    wx.showLoading({ title: '处理中…', mask: true });
    wx.cloud.callFunction({
      name: 'datahub',
      data: { action: 'updatePoint', code: code, op: op, name: name },
      success: function (res) {
        wx.hideLoading();
        const x = (res && res.result) || {};
        if (!x.ok) {
          wx.showModal({ title: '操作未完成', content: x.note || x.error || '未知错误', showCancel: false });
          return;
        }
        self.loadCloudPoints();
        self.toast(op === 'disable' ? '已停用' : (op === 'enable' ? '已启用' : (op === 'rename' ? '已改名' : '已删除')));
      },
      fail: function () { wx.hideLoading(); self.toast('云端操作失败，请检查网络'); }
    });
  },
  // 出码范围：按点检项目勾选；未勾选＝全部
  toggleBiz: function (e) {
    const biz = e.currentTarget.dataset.biz;
    const sel = Object.assign({}, this.data.selBiz);
    if (sel[biz]) delete sel[biz]; else sel[biz] = true;
    this.setData({ selBiz: sel });
  },
  _scopePoints: function () {
    const sel = this.data.selBiz || {};
    const keys = Object.keys(sel);
    if (!keys.length) return this.data.points || [];
    return (this.data.points || []).filter(function (p) { return sel[p.biz || 'fire']; });
  },
  /* 下载「点位录入空表」（2026-12-28 两表版·大类联动）：
     用户口径：检查项后期作为记录与统计的项目，录入阶段所有录入表不再展示检查项；
     16 类空表结构相同（建筑/分区/大类/类别/序号/责任人六列），合并为一张通用空表；
     名称列与类别重复，已去掉，由导入时按「类别+建筑+分区+序号」自动生成。
     空表下载为一本两表工作簿：表1「基础表」放建筑分区对照 + 大类/类别字典 + 各清单，
     表2「点位录入空表」下拉全部由表1 生成（大类→类别用 INDIRECT 联动，先选大类才能选类别）。
     下载菜单只留两项：① 当前园区「建筑·分区码基础表」（三表版）② 点位录入空表。
     模板仍在数据层保留（store.TEMPLATES / store.itemsFor），供点检、记录与统计使用。 */
  downloadChecklist: function () {
    const self = this;
    const parkCode = String(self.data.park || '').trim().toUpperCase();
    const lay = layout.layoutOf(parkCode);
    const opts = [];
    /* 2026-12-25：建筑码是二维码第2段与按库建档的基础，导出栏第一项固定为
       当前园区的「建筑·分区码基础表」，供现场先定码再填点位录入空表。 */
    if (lay) {
      opts.unshift({
        kind: 'layout', park: parkCode,
        name: lay.short + '建筑·分区码基础表',
        n: layout.pairsOf(parkCode).length, suffix: '组'
      });
    }
    opts.push({ kind: 'blank', name: '点位录入空表' });

    const PER = 4;                                  // 每页最多 4 项，+翻页项 ≤6
    const total = Math.ceil(opts.length / PER);
    const page = Math.min(this.data.checklistPage || 0, total - 1);
    const start = page * PER;
    const slice = opts.slice(start, start + PER);
    const itemList = slice.map(function (o) {
      return o.kind === 'layout' ? o.name + '（' + o.n + ' 组）' : o.name;
    });
    const hasPrev = page > 0;
    const hasNext = page < total - 1;
    if (hasPrev) itemList.unshift('◀ 上一页');
    if (hasNext) itemList.push('下一页 ▶');

    wx.showActionSheet({
      itemList: itemList,
      success: function (r) {
        let i = r.tapIndex;
        // 翻页项：上一页在首位(索引0)，下一页在末位(索引 itemList.length-1)
        if (hasPrev && i === 0) { self.setData({ checklistPage: page - 1 }); self.downloadChecklist(); return; }
        if (hasNext && i === itemList.length - 1) { self.setData({ checklistPage: page + 1 }); self.downloadChecklist(); return; }
        const o = slice[hasPrev ? i - 1 : i];
        if (!o) return;
        if (o.kind === 'layout') {
          const wb = self._entrySheets(o.park);
          self._shareXlsx(wb.sheets, o.name + '.xlsx', null, wb.definedNames);
          return;
        }
        const wb = tool.buildBlankWorkbook(self.data.park);
        self._shareXlsx(wb.sheets, '点位录入空表.xlsx', null, wb.definedNames);
      },
      fail: function () { /* 用户取消，页码保留，下次从当前页继续 */ },
    });
  },
  /* 下拉枚举与行上限：取自本园区建筑分区字典与 16 类（5 大类）类别字典，不另造口径 */
  _layoutEnums: function (parkCode) {
    const lay = layout.layoutOf(parkCode);
    const pairs = layout.pairsOf(parkCode);
    const buildings = [], zones = [];
    pairs.forEach(function (p) {
      if (buildings.indexOf(p.buildingName) < 0) buildings.push(p.buildingName);
      if (zones.indexOf(p.zoneName) < 0) zones.push(p.zoneName);
    });
    return {
      lay: lay, pairs: pairs, buildings: buildings, zones: zones,
      parkName: (pairs[0] && pairs[0].parkName) || (lay && lay.short) || parkCode,
      serials: ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10']
    };
  },
  /* 导出栏第一项：三表版「基础（含类别属性字典 + 共享清单块） + 统一输入导出（与两表版同口径） + 消防规格与台账」
     2026-12-28 用户选 A1：「统一输入导出」主干与第②项「点位录入空表」同口径——大类联动类别、无名称列，
     名称由系统按「类别+建筑+分区+序号」自动生成；清单与定义名统一由 tool.buildDictLists 生成，避免两处漂移。
     附表由 attr-schema.js 按类别模板生成，经「二维码编号」关联主表回传。 */
  _entrySheets: function (parkCode) {
    const e = this._layoutEnums(parkCode);
    const base = tool.csvToRows(layout.toLayoutCSV(parkCode));
    const cats = tool.CAT_DICT.map(function (c) {
      const items = ['402', '403', '406'].indexOf(c.code) >= 0
        ? store.itemsFor('fire', c.code) : (store.TEMPLATES[tool.bizOf(c.code)] || []);
      return [c.code, c.name, tool.bizOf(c.code), items.length];
    });
    const dict = attrSchema.FIRE_ATTR_DICT;
    /* R 列起追加与两表版「基础表」同源的清单块，定义名引用本表「基础」 */
    const lists = tool.buildDictLists(parkCode, '基础', 17);
    const maxRow = Math.max(base.length, cats.length + 1, dict.length, lists.items.length + 2);
    const baseRows = [];
    for (let i = 0; i < maxRow; i++) {
      const a = base[i] || ['', '', '', '', ''];
      const b = i === 0 ? ['类别码', '类别名称', '点检模块', '检查项数'] : (cats[i - 1] || ['', '', '', '']);
      const c = dict[i] || ['', '', '', '', ''];
      /* 前 17 列与现行三表版一致；R 列起为共享清单块（建筑/分区/大类/5 大类各自类别清单） */
      const row = a.concat(['', '']).concat(b).concat(['', '']).concat(c);
      lists.items.forEach(function (it) {
        while (row.length < it.col) row.push('');
        row[it.col] = i === 0 ? it.header : (it.values[i - 1] || '');
      });
      baseRows.push(row);
    }
    const entryRows = [['园区', '大类', '类别', '建筑', '分区', '序号', '责任人']];
    e.pairs.forEach(function (p) {
      ['01', '02', '03'].forEach(function (s) {
        entryRows.push([e.parkName, '', '', p.buildingName, p.zoneName, s, '']);
      });
    });
    const last = entryRows.length;
    /* 消防规格与台账：蔡甸带出 277 条存量点位供核对回填，其余园区出空表待填 */
    const isCD = String(parkCode || '').trim().toUpperCase() === 'CD';
    const attrRows = isCD
      ? attrSchema.fireAttrRows(fireSeed.buildFireAreas())
      : [attrSchema.FIRE_HEADERS.slice()];
    const targetRows = isCD ? 300 : 101;   // 预留可续填行，下拉同步覆盖
    while (attrRows.length < targetRows) attrRows.push(attrSchema.FIRE_HEADERS.map(function () { return ''; }));
    const linked = tool.linkedCatValidations({
      building: e.buildings.length ? 'D' : '', zone: e.zones.length ? 'E' : '', big: 'B', cat: 'C'
    }, last);
    return {
      definedNames: lists.definedNames,
      sheets: [
        { name: '基础', rows: baseRows },
        {
          name: '统一输入导出', rows: entryRows,
          validations: [{ range: 'A2:A' + last, list: [e.parkName] }]
            .concat(linked)
            .concat([{ range: 'F2:F' + last, list: e.serials }])
        },
        {
          name: attrSchema.FIRE_SHEET_NAME, rows: attrRows,
          validations: attrSchema.fireValidations(targetRows)
        }
      ]
    };
  },
  /* 两表版空表的下拉/清单/定义名统一由 utils/point-tool.buildBlankWorkbook 生成
     （表1 基础表存建筑分区对照 + 16 类大类字典 + 各清单，表2 空表下拉全部来自表1），
     页面至此只负责下发工作簿，不再内联维护一份下拉口径（2026-12-28 抽离，避免两处漂移）。 */
  /* 园区码→云端 parkId：多园区身份下 qrpdf.resolvePark 要求显式 parkId，否则报 PARK_AMBIGUOUS。
     仅用于显式指定当前页面园区，云端仍按 OpenidRegistry→RoleMatrix.parkIds 复核归属，不放宽准入。 */
  _parkIdOf: function () {
    const code = String(this.data.park || '').trim().toUpperCase();
    const parks = baseData.PARKS || [];
    for (let i = 0; i < parks.length; i++) {
      if (String(parks[i].code || '').toUpperCase() === code) return parks[i].parkId;
    }
    return baseData.CURRENT_PARK_ID;
  },
  /* 全 Excel 闭环：结构化工作表交 qrpdf 云端生成带下拉的 .xlsx，下载后转发。
     definedNames（可选，2026-12-28）：两表版空表的跨表清单/大类联动定义名，随 sheets 一并下发。 */
  _shareXlsx: function (sheets, fileName, parkId, definedNames) {
    const self = this;
    if (!wx.cloud || !wx.cloud.callFunction) { this.toast('云开发未初始化，无法生成 Excel'); return; }
    const payload = { action: 'makeXlsx', parkId: parkId || this._parkIdOf(), sheets: sheets, fileName: fileName };
    if (definedNames && definedNames.length) payload.definedNames = definedNames;
    wx.cloud.callFunction({
      name: 'qrpdf',
      data: payload,
      success: function (res) {
        const r = (res && res.result) || {};
        if (!r.ok || !r.fileID) { self.toast('Excel 生成失败：' + (r.error || '未知错误')); return; }
        wx.cloud.downloadFile({
          fileID: r.fileID,
          success: function (d) { self._deliverFile(d.tempFilePath, fileName); },
          fail: function () { self.toast('Excel 下载失败，请重试'); }
        });
      },
      fail: function () { self.toast('云端表格服务未就绪，请先部署 qrpdf 云函数'); }
    });
  },
  /* 文件去向选择（2026-12-28 用户口径：下载后提供选择——保存到文件夹 / 通过微信转发）：
     · PC 微信：『保存到文件夹』走 wx.saveFileToDisk（官方文档：仅 PC 端支持），另可『通过微信转发』；
     · 手机微信：微信未开放写文件夹接口，只留『通过微信转发』（发文件传输助手后可在聊天里保存）。
     下载是异步回调，wx.shareFileMessage 官方限「仅在点击行为时调用」，故不在下载回调里直接转发，
     改为用户在系统选项面板点选后再调用（选项回调属点击行为）。 */
  _deliverFile: function (filePath, fileName) {
    const self = this;
    const canDisk = typeof wx.saveFileToDisk === 'function';
    const items = canDisk ? ['保存到文件夹', '通过微信转发'] : ['通过微信转发'];
    function share() {
      if (!wx.shareFileMessage) { self.toast('当前微信版本不支持转发文件，请升级微信后重试'); return; }
      wx.shareFileMessage({
        filePath: filePath, fileName: fileName,
        fail: function () { self.toast('未发送，可重新下载后再选'); }
      });
    }
    wx.showActionSheet({
      itemList: items,
      success: function (r) {
        if (canDisk && r.tapIndex === 0) {
          wx.saveFileToDisk({
            filePath: filePath,
            success: function () { self.toast('已保存到你选择的文件夹'); },
            fail: function () { self.toast('未保存，可重新下载后再选'); }
          });
        } else { share(); }
      },
      fail: function () { self.toast('已取消，可重新下载'); }
    });
  },
  /* CSV 落盘 + 去向选择（兼容保留） */
  _shareCSV: function (csv, path, fileName) {
    try { wx.getFileSystemManager().writeFileSync(path, csv, 'utf8'); }
    catch (e) { this.toast('文件写入失败，请重试'); return; }
    this._deliverFile(path, fileName);
  },

  // 批量：确认后直接写入云端点位库，成功后刷新清单；失败不产生任何点位。
  importBatch: function () {
    const add = this.data.preview.slice();
    if (!add.length) { this.toast('请先解析预览'); return; }
    this._confirmAndImport(add);
  },

  // 单条补录：校验后直接入云。
  addDraft: function () {
    const cat = this.data.cats[this.data.catIndex];
    const p = {
      park: String(this.data.park || '').toUpperCase(), building: String(this.data.building || ''),
      zone: String(this.data.zone || '').toUpperCase(), cat: cat ? cat.code : '', catName: cat ? cat.name : '',
      serial: String(this.data.serial || ''),
      name: this.data.name || ((cat ? cat.name : '') + ' ' + this.data.zone + '区 ' + this.data.serial)
    };
    const code = tool.buildCode(p);
    if (!code) { this.toast('请填全 园区/建筑/分区/类别/序号'); return; }
    if (tool.exists(code, this.cloudCodes())) { this.toast('云端已存在该编号：' + code); return; }
    p.code = code;
    p.owner = this._ownerName();
    this._confirmAndImport([p], function () { this.setData({ name: '' }); this.suggestSerial(); });
  },
  suggestSerial: function () {
    const cat = this.data.cats[this.data.catIndex];
    const next = tool.suggestSerial(this.cloudCodes(), {
      park: this.data.park, building: this.data.building, zone: this.data.zone, cat: cat ? cat.code : ''
    });
    this.setData({ serial: String(next) });
  },

  // ---- 入云闭环：管理员确认 → datahub.importPoints 写入 pp_areas → 刷新云端清单 ----
  // parkId 不信任客户端：编号前缀 CD 只用于生成点位码，园区隔离键由 datahub 从云端身份解析。
  _confirmAndImport: function (rows, onDone) {
    const self = this;
    if (!wx.cloud || !wx.cloud.callFunction) {
      wx.showModal({ title: '云端未就绪', content: '录入即入云，需要云开发支持。请联系管理员开通云开发并部署 datahub 云函数。', showCancel: false });
      return;
    }
    wx.showModal({
      title: '确认入云',
      content: '将把 ' + rows.length + ' 条点位直接写入云端点位库（本机不留副本）' +
        (this.data.attachRows && this.data.attachRows.length ? '，并按附表补齐已有点位的规格与台账空字段' : '') +
        '。导入失败不会产生点位，已投用的编码不会被覆盖。是否继续？',
      success: function (m) {
        if (!m.confirm) return;
        const importRows = rows.map(function (r) {
          return {
            pointCode: r.code, categoryCode: r.cat, deviceName: r.name,
            area: r.building, building: r.building, zone: r.zone,
            biz: tool.bizOf(r.cat), owner: r.owner || '', place: r.name
          };
        });
        const payload = { action: 'importPoints', rows: importRows };
        if (self.data.attachRows && self.data.attachRows.length) {
          payload.attach = { sheet: self.data.attachSheet, rows: self.data.attachRows };
        }
        wx.showLoading({ title: '写入云端…', mask: true });
        wx.cloud.callFunction({
          name: 'datahub',
          data: payload,
          success: function (res) {
            wx.hideLoading();
            const x = (res && res.result) || {};
            if (!x.ok) {
              const detail = (x.errors && x.errors.length) ? ('\n' + x.errors.slice(0, 3).join('\n')) : '';
              wx.showModal({ title: '入云失败', content: (x.error || '导入被拒绝') + detail + '\n本机未产生任何点位。', showCancel: false });
              return;
            }
            self.setData({ batchText: '', preview: [], previewErrors: [], attachRows: [], attachSheet: '' });
            if (typeof onDone === 'function') onDone.call(self);
            self.loadCloudPoints();
            self.toast('已入云 ' + x.written + ' 条' + (x.patched ? '，补齐属性 ' + x.patched + ' 条' : ''));
          },
          fail: function (err) {
            wx.hideLoading();
            const msg = String((err && err.errMsg) || '');
            if (msg.indexOf('not found') >= 0) {
              wx.showModal({ title: '云函数未部署', content: 'datahub 云函数还没部署。请让小安在开发者工具里上传部署 datahub 后再试。', showCancel: false });
            } else {
              self.toast('入云服务失败：' + (msg || '网络异常'));
            }
          }
        });
      }
    });
  },

  // ---- 二维码预览（canvas 绘制，仅用于现场快速查看/打印，不改变云端数据） ----
  showQR: function (e) {
    const code = e.currentTarget.dataset.code;
    if (!code) return;
    const self = this;
    wx.createSelectorQuery().in(this).select('#qrCanvas').fields({ node: true, size: true }).exec(function (res) {
      if (!res || !res[0] || !res[0].node) { self.toast('画布未就绪，请重试'); return; }
      const canvas = res[0].node;
      const ctx = canvas.getContext('2d');
      const dpr = (wx.getSystemInfoSync().pixelRatio) || 2;
      const size = self.data.qrSize;
      canvas.width = size * dpr; canvas.height = size * dpr;
      ctx.scale(dpr, dpr);
      const r = qrcode.generate(code);
      const quiet = 4, total = r.size + quiet * 2;
      const cell = Math.max(1, Math.floor(size / total));
      const side = cell * total;
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, side, side);
      ctx.fillStyle = '#000000';
      for (let y = 0; y < r.size; y++) for (let x = 0; x < r.size; x++) {
        if (r.modules[y][x]) ctx.fillRect((x + quiet) * cell, (y + quiet) * cell, cell, cell);
      }
      wx.canvasToTempFilePath({
        canvas: canvas, x: 0, y: 0, width: side, height: side,
        destWidth: side * 2, destHeight: side * 2, fileType: 'png',
        success: function (r2) { self.setData({ qr: { show: true, code: code, img: r2.tempFilePath } }); },
        fail: function () { self.toast('二维码图片生成失败'); }
      });
    });
  },
  closeQR: function () { this.setData({ qr: { show: false, code: '', img: '' } }); },
  saveQR: function () {
    const img = this.data.qr.img;
    if (!img) { this.toast('图片还没生成好'); return; }
    wx.saveImageToPhotosAlbum({
      filePath: img,
      success: function () { wx.showToast({ title: '已存相册', icon: 'success' }); },
      fail: function (err) {
        if (String(err.errMsg || '').indexOf('auth') >= 0) {
          wx.showModal({ title: '需要相册权限', content: '请在设置里允许保存到相册', success: function (r) { if (r.confirm) wx.openSetting(); } });
        } else { wx.showToast({ title: '保存失败', icon: 'none' }); }
      }
    });
  },

  // ---- Excel：基于云端清单导出到本机（仅导出，不改云端数据） ----
  exportCSV: function () {
    const scope = this._scopePoints();
    if (!scope.length) { this.toast('所选范围内没有点位'); return; }
    const rows = scope.map(function (p) {
      return {
        park: (p.code || '').split('-')[0], building: p.areaKey || (p.code || '').split('-')[1],
        zone: p.zone, catName: p.category, cat: p.categoryCode, code: p.code, name: p.name
      };
    });
    this._shareXlsx([{ name: '云端点位清单', rows: tool.csvToRows(tool.toCSV(rows)) }], '云端点位清单.xlsx');
  },

  // ---- 云端批量出码 PDF：基于云端清单，qrpdf 服务端按身份限域生成标牌 ----
  exportPDF: function () {
    const self = this;
    const rows = this._scopePoints();
    if (!rows.length) { this.toast('所选范围内没有点位'); return; }
    if (!wx.cloud || !wx.cloud.callFunction) {
      wx.showModal({ title: '云端未就绪', content: '云开发未初始化，云端出码需要 qrpdf 云函数。', showCancel: false });
      return;
    }
    // 清单来自当前身份可见园区；单园区直接带 parkId，多园区混合清单交给 qrpdf 按身份解析（服务端复核）。
    const parkIds = (this.data.points || []).map(function (r) { return r.parkId; }).filter(function (x) { return !!x; });
    const uniq = parkIds.filter(function (x, i) { return parkIds.indexOf(x) === i; });
    const parkId = uniq.length === 1 ? uniq[0] : '';
    wx.showLoading({ title: '云端生成中…', mask: true });
    wx.cloud.callFunction({
      name: 'qrpdf',
      data: { action: 'makePdf', parkId: parkId, rows: rows.map(function (r) { return { code: r.code, name: r.name }; }) },
      success: function (res) {
        wx.hideLoading();
        const x = (res && res.result) || {};
        if (!x.ok || !x.fileID) {
          wx.showModal({ title: '标牌生成失败', content: x.error || '未知错误', showCancel: false });
          return;
        }
        wx.cloud.downloadFile({
          fileID: x.fileID,
          success: function (d) {
            wx.openDocument({
              filePath: d.tempFilePath, fileType: 'pdf', showMenu: true,
              fail: function () { self.toast('文件已下载，暂无法预览'); }
            });
          },
          fail: function () { self.toast('下载失败，请检查网络或稍后重试'); }
        });
      },
      fail: function (err) {
        wx.hideLoading();
        const msg = String((err && err.errMsg) || '');
        if (msg.indexOf('not found') >= 0) {
          wx.showModal({ title: '云函数未部署', content: 'qrpdf 云函数还没部署。请让小安在开发者工具里上传部署 qrpdf 后再试。', showCancel: false });
        } else {
          self.toast('出码服务失败：' + (msg || '网络异常'));
        }
      }
    });
  }
});
