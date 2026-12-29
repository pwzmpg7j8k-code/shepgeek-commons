# 交接：0.4.7.47 升版（消防子模板 / 蔡甸基础表 / 全 Excel 闭环 / 三表版属性附表）

> 编制方：小安（A 机）｜日期：2026-12-25 12:26
> 同步对象：小智（B 机，Git pull 可见）、小衡（桌面端方案审查，项目根可查）
> 性质：**当日工作交接**，含一次升版与体验版上传（用户「按照升版 将上午所有的修改执行完成」「按照流程执行完」授权）。四值口径依 `docs/版本号与协作交接规范.md`；事实为本机命令回读，真机/云端单列未验证。

---

## 一、现在是什么版本（四值全报）

| 项 | 当前值 | 依据 |
|---|---|---|
| 代码版本号 | **0.4.7.47** | `utils/store.js` `VERSION`（0.4.7.46 → 0.4.7.47） |
| 基线版本 | 0.3.6 | `BASE_VERSION`，本轮未动 |
| 线上体验版 | **0.4.7.47** | 12:14 上传成功，790.1 KB（809070 字节；main 778.2 KB + /pkg/ai/ 11.9 KB），端口 62327 |
| 数据基线版本 | 0.3.6 | 云端 `pp_areas` 9 文档 278 点位，277 条消防点位 `spec`/台账与权威种子 0 差异，无需回填（见第六节） |
| feature 分支 | `ad23ef0` | 本地 = Gitee `origin/feature/base-0.4.7.20-20261216`，推送成功 |
| master | 未动（仍落后 feature） | 本轮未合并，按约定须老板同意后合 |

**一句话**：代码 / commit / Gitee / 体验版 / `datahub` / `qrpdf` 六项对齐 **0.4.7.47 + 264ad62**，277 条消防点位属性已在库且与种子一致、无需写库；真机验证待用户本人。

## 二、本轮改了什么（0.4.7.46 → 0.4.7.47，27 文件 1787 增 134 删）

1. **消防 403 / 406 点检项按 `std` 分域**（`utils/biz-data.js`、`utils/inspection.js`、`utils/store.js`、`pages/check/check.js`、`pages/ledger/ledger.js`）：新增 `EXTINGUISHER_CHECK_ITEMS` m1–m6 与 `WATER_CANNON_PANEL_CHECK_ITEMS` p1–p6，配套异常标签与法规表；402 保留 c1–c5，缺省调用向后兼容。保持 `biz='fire'` 一个模块，**未动 B01–B04 开关、能力注册、策略准入**。
2. **空表下载与模板清单同步**（`pages/points/points.js`、`pages/tpl/tpl.js`、`pages/tpl/tpl.wxml`）：消防按 402/403/406 三类别分表，模板页新增「消防设施」月检类三张只读卡片（80 项）；`store.itemsFor` 导出原始模板保留 `g` 检查组字段。
3. **蔡甸建筑·分区码基础表**（新增 `utils/park-layout.js`）：建筑 01–08、分区 A–D/M/K/O 共 23 组合法配对（05 无 D，08车棚 C=单体）；`utils/point-tool.js` 增加全汉字反查与严格对照校验；规则库 `park-patrol-rules/references/numbering.md` 与 `SKILL.md` 已回写现行五段口径。
4. **导出导入全 Excel 闭环**（新增 `cloudfunctions/qrpdf/xlsx.js` 零依赖 OOXML+ZIP 生成器；`cloudfunctions/qrpdf/index.js` 新增 `makeXlsx`；`cloudfunctions/datahub/index.js` + `package.json` 新增 `parseXlsx` 与 `xlsx@0.18.5`；`pages/points/points.js` / `points.wxml`）：下载栏第一项两表版，14 类空表与云端清单全 xlsx，导入开放 xlsx，5 组全汉字 `stop` 下拉，单元格全写文本保 `'01'` 前导零。
5. **三表版类别属性附表**（新增 `utils/attr-schema.js`、`cloudfunctions/datahub/attr-schema.js`；`pages/points/points.js`、`cloudfunctions/datahub/index.js`）：导出栏第一项升级「基础（18 列，含消防规格属性字典）＋统一输入导出（7 列 70 行，主干逐字未动）＋消防规格与台账（18 列，277 条真实消防点位，6 组下拉）」；导入端按二维码编号关联附表，新点位并入 `spec`/台账字段，已有点位只补空不覆盖；`listPoints` 只读回传 `spec` 与台账字段支撑后台统计。
6. **合并 12-23 未发布本地改动**（`app.json`、`pages/verify` 三件套、新增 `pages/hazard-notice/` 四件套）：B04 验收页改「人员在前、月/周在后」单行筛选与点单条展开三格照片；顶部新增「隐患通知」按键与隐患整改通知书页（仅域管理员下达/签收，会话内录入不持久化）。
7. **自检补强**（`tools/selftest.js`、`tools/datahub-e2e-test.js`）：新增消防子模板、基础表、汉字反查、全 Excel、三表版与附表回填断言。

## 三、已验证 / 未验证分栏

### 已验证（本机命令回读）

| 项 | 方式 | 结果 |
|---|---|---|
| 版本与提交 | `utils/store.js` + `git log` + `git push` | 0.4.7.47 + `264ad62`，本地=远端，工作区干净 |
| 全量自检 | `node tools/selftest.js` | 全绿退出码 0：84 JS、34 JSON、21 页四件套、25/25 业务反例、9/9 点位工具、11/11 qrpdf、28/28 datahub 数据层、15/15 准入、78/78 扫码、13/13 消防子模板、35/35 datahub 端到端 |
| 工程实际导出烟测 | 离线调用 `_entrySheets` + `buildXlsx` + openpyxl 实读 | 3 表 397 行（基础 27×18、主表 70×7、附表 300×18 含 277 条真实点位），11 组 `stop` 下拉，`'01'` 文本保前导零 |
| 体验版上传 | `cli.bat upload --port 62327` | `√ upload`，TOTAL 790.1 KB / 809070 字节 |
| `datahub`/`qrpdf` 部署 | `--dir` + `--deployMode zip` + invoke + `fn code download` 逐文件 MD5 | 两函数 Nodejs20.19、invoke 进业务代码返回 `NO_OPENID`、10 个本地文件 MD5 全部一致、`datahub` 云端已装 `xlsx@0.18.5` |
| 277 条存量属性核验 | `tcb db nosql dump pp_areas` 只读导出 + 逐条比对权威种子 | 277 条 `spec`（g35/g4/w3/gun）与 10 个台账字段 **0 差异**；云端 278 点位中另 1 条为培训点位 `CD-90-A-902-001`（无 spec 属正常） |

### 未验证（不写成结论）

| 项 | 说明 |
|---|---|
| 真机体验 | 0.4.7.47 的消防子模板、Excel 下载/导入、三表版附表、B04 筛选与隐患通知页待用户本人真机确认 |

## 四、自检结果

`node tools/selftest.js` 全绿（退出码 0），详见第三节表格。

## 五、提交号

- 源码仓库：`264ad62`（0.4.7.47，已 push Gitee feature 分支）；上一版 `db21ff9`（0.4.7.46）。
- 分支：`feature/base-0.4.7.20-20261216`。
- 本件为交接记录，不含新的发布授权。

## 六、云端执行与存量核验（12:20 用户完成设备码授权后）

1. **部署完成**：`tcb fn deploy datahub` 与 `qrpdf` 均用 `--dir "D:/park-patrol-git/cloudfunctions/<name>" --deployMode zip` 成功；`fn invoke` 两函数均 4–5ms 进业务代码返回 `NO_OPENID`（框架与依赖正常）；`fn code download` 后逐文件 MD5 比对 10 个文件全部一致（含新增 `datahub/attr-schema.js`、`qrpdf/xlsx.js`），`datahub` 云端 `node_modules/xlsx` 版本 0.18.5。防范了 12-22「报成功但云端未更新」的偏差。
2. **277 条存量属性核验：无需写库**。只读 `tcb db nosql dump pp_areas` 导出 9 文档 278 点位：277 条消防点位的 `spec`（g35/g4/w3/gun）与 `stamp/prod/nextDue/pressure/body/seal/blocked/conclusion/photo/remark` 十个字段与 `utils/fire-points-seed.js` 权威种子**逐条 0 差异**；云端多出的 1 条为培训点位 `CD-90-A-902-001`（`biz=training`，无 spec 属正常）。此前缺的不是数据而是导入与回传链路，本次部署已打通。**未执行任何生产库写入**，避免覆盖云端已有责任人指派（`owner`/`assignRev`）与运行时数据。

## 七、下一步

1. 用户本人真机验证 0.4.7.47：消防 403/406 子模板、Excel 下载/导入与三表版附表、B04 月/周筛选与隐患通知页。
2. master 未合并，按约定须老板同意后合入。

## 八、提交号

- 源码仓库：`264ad62`（0.4.7.47 升版代码）+ `ad23ef0`（交接文档），均已 push Gitee feature 分支；上一版 `db21ff9`（0.4.7.46）。
- 分支：`feature/base-0.4.7.20-20261216`。

> 本件不是新的部署授权书；后续云函数部署与生产库写入仍以用户逐次明确指令为准。
