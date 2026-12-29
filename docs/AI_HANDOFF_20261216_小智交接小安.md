# 交接小安｜小智本轮代码交付与版本说明｜2026-12-16

> 交付方：小智（B 机 WorkBuddy，工程目录 `D:/AI共同资料库/05衡智安小程序/park-patrol-upload`）
> 接收方：小安（A 机，工程目录 `D:/park-patrol-git`）
> 审查：小衡（桌面端 GPT）　裁定：老板
> 性质：**代码交接说明，不是部署授权书**。文中「待部署」项均须老板逐次下指令，小安才可执行。
> 事实口径：文中「已验证」均为本机命令回读结果；真实云端 / 真机部分单独标为「未验证」，不写成结论。

---

## 一、现在是什么版本（先看这一节）

| 项 | 当前值 | 依据 |
|---|---|---|
| **代码版本号** | **0.4.7.20** | `utils/store.js:31` `VERSION = '0.4.7.20'`（本轮**未改**） |
| 数据基线版本 | 0.3.6 | `utils/store.js:32` `BASE_VERSION` |
| 本地分支 | `feature/base-0.4.7.20-20261216` | `git branch --show-current` |
| 基线提交 | `a1d4148`（0.4.7.20） | `git log`，切自 A 机 Gitee `feature/module-c-4e31f81-20261215` |
| **线上体验版** | **0.4.7.20** | 小安今日上传，描述 `0.4.7.20-roster-wiring-switches-off`，回执 `√ upload` |
| 云开发环境 | `park-patrol-dev-d9f7nsc39e998f0e` | `app.js` `CLOUD_ENV` |
| **云端现有函数** | **7 个**：`dbinit`/`register`/`sync`/`template`/`whoami`/`roster`/`guest` | A 机交接文档 `AI_HANDOFF_20261216_A机上传部署.md` |
| **本轮改动性质** | **基于 0.4.7.20 的未提交工作区增量，未形成新版本号** | `git status`：6 改 + 8 组未跟踪 |
| 生产数据 | 蔡甸试点 277 条消防点位归属口径 = **P001**（老板已拍板），**生产库未写入** | 老板 2026-12-16 指令 |

**一句话结论**：版本号仍是 0.4.7.20，线上体验版也是 0.4.7.20，两者对齐；本轮只是**在 0.4.7.20 之上新增/改写了代码，尚未提交、尚未部署、尚未上传**，所以云端和真机看到的仍然是旧的 0.4.7.20，不含本轮任何新能力。

---

## 二、本轮全部改动清单

合计 **6 个已跟踪文件修改 + 8 组新增文件/目录**。以下路径均为仓库相对路径（A 机 `D:/park-patrol-git` 下同）。

### A 组｜手机端「数据」页（页面改造，非新页面）

| 文件 | 行数 | 动作 | 作用 |
|---|---|---|---|
| `pages/points/points.js` | 211 | 重写 +229/−? | 由点位台账展示改为「数据 · 输入输出」工作区；含 `parseBatch`/`importBatch`/`exportCSV`/`exportPDF`/`showQR`/`saveQR` 等 19 个方法；数据只存本地 `pp_field_point_drafts` |
| `pages/points/points.wxml` | 89 | 重写 | 批量输入卡、解析预览、错误提示、工作区清单、二维码弹层、常驻隐藏 canvas、云端批量出码 PDF 按钮 |
| `pages/points/points.wxss` | 49 | 重写 | 数据工作区样式 |
| `pages/points/points.json` | 4 | 改 | 标题改为「数据 · 输入输出」 |

要点：`人员与点位` 按键内改为数据的输入输出界面，原有人员/点位展示清除；**整表粘贴批量导入**（不是一条条录），自动修订错别字、自动接流水号、重复码跳过；单条补录只是辅助入口。

### B 组｜本地工具层（纯 JS，无第三方依赖）

| 文件 | 行数 | 动作 | 作用 |
|---|---|---|---|
| `utils/qrcode.js` | 251 | 新增 | 纯 JS 二维码生成器（Byte 模式 / 纠错 M / 版本 1–10），`generate(text)` → `{size, version, mask, modules}` |
| `utils/point-tool.js` | 183 | 新增 | `buildCode`/`suggestSerial`/`exists`/`toCSV`/`normalizeCat`/`parseTable`；类别别名容错（消防栓→消火栓、水炮面板→水炮控制面板） |
| `utils/data-hub.js` | 260 | 新增 | 数据交换中心纯数据层（详见 §五口径）：`rowsToAreas`/`withParkSeed`/`flattenAreas`/`mapFilings`/`validateImport`/`filterByPark`/`filterForMember` 等 18 项导出；**零云端依赖、不写库** |

### C 组｜云函数 `qrpdf`（待部署，零第三方依赖）

| 文件 | 行数 | 作用 |
|---|---|---|
| `cloudfunctions/qrpdf/index.js` | 103 | 两个 action：`makePdf`（点位清单→A4 多页二维码标牌 PDF→云存储→回 fileID + 临时链接）、`makeCsv`（带 BOM 的清单 CSV）。**不写业务库** |
| `cloudfunctions/qrpdf/pdf.js` | 154 | 纯 JS 手写 PDF；中文用 PDF 内置 Adobe-GB1 字体（不塞字体文件），二维码矢量矩形绘制，默认每页 2×4=8 个码 |
| `cloudfunctions/qrpdf/qrcode.js` | 252 | `utils/qrcode.js` 同源副本（云函数上传只带本目录，不能 require 外部） |
| `cloudfunctions/qrpdf/package.json` | 9 | 声明 `wx-server-sdk`，**无其它依赖** |

### D 组｜云函数 `datahub`（待部署，零第三方依赖）

| 文件 | 行数 | 作用 |
|---|---|---|
| `cloudfunctions/datahub/index.js` | 216 | 两个 action：**`importPoints`**（点位入云）、**`queryPointByCode`**（扫码按云端点位查询）；身份解析前置到 action 分发之前 |
| `cloudfunctions/datahub/data-hub.js` | 260 | `utils/data-hub.js` 副本，**md5 与源一致**（已核对） |
| `cloudfunctions/datahub/package.json` | 9 | 声明 `wx-server-sdk` |

`datahub` 关键行为（部署前请小安留意）：
- 身份从云端 `OpenidRegistry → RoleMatrix` 解析，**不接受客户端传来的 parkId**（客户端可伪造，云端重新取得并覆盖）。
- `importPoints` 仅 `admin`；全量校验通过才按库整片合并写 `pp_areas`，并记一条 `pp_import_batches` 批次；**校验失败一行都不落库**。错误码：`ROLE_DENIED`/`NO_PARK_BINDING`/`PARK_DENIED`/`VALIDATION_FAIL`/`CONVERT_FAIL`/`CODE_IN_USE`/`WRITE_FAIL`。
- `queryPointByCode` 按身份 `parkIds` 限域，二次校验记录归属防跨园泄露；返回 `enabled`/`canCheck`，停用点位禁止正常点检。
- 只读 `RoleMatrix`，**没有动 roster 的 5 份副本**（避免破坏 md5 同步约定）。

### E 组｜测试与自检

| 文件 | 行数 | 动作 | 作用 |
|---|---|---|---|
| `tools/selftest.js` | 338 | 改 +187/−? | 新增 5 个断言组：现场点位工具与二维码、qrpdf、数据交换中心数据层、datahub 异步 e2e；输出段抽成 `finish()` 以等异步组 |
| `tools/datahub-e2e-test.js` | 145 | 新增 | **真实云函数代码 + 内存版 wx-server-sdk** 的 15 条端到端链路测试 |
| `tools/module-journey.js` | 90 | 改 4 行 | 旧断言 `device.data.total > 0`（验证旧页显示 seed 台账）语义过时，改为验证 B03 门禁 `entered` 与工作区能力 `parseBatch`/`importBatch` |

### F 组｜非源码产物（**不需要部署，仅供查看**）

| 文件 | 说明 |
|---|---|
| `output/点位二维码标牌_样例.pdf`（68768 B，2 页/10 码） | 云端 PDF 生成器的样例输出 |
| `output/点位清单_样例.csv`（576 B） | 对应清单，6 列带 BOM |
| `docs/DATA_HUB_DESIGN_20261216.md`（221 行） | **之前讨论的留档，与本次手机端代码是两码事**；已冻结，本轮未改，不写入实现内容 |

---

## 三、给小安的部署清单（须老板逐次下指令后才执行）

**当前云端 7 个函数 → 部署后 9 个**（新增 `qrpdf`、`datahub`）。两者都是独立部署单元，不影响已上线的 `sync`（线上 sync 仍是 0.4.7.12 口径，此项保留专项）。

1. **部署 `cloudfunctions/qrpdf`** — 开发者工具右键「上传并部署：云端安装依赖」即可（零依赖，上传即可）。
2. **部署 `cloudfunctions/datahub`** — 同上。环境沿用 `park-patrol-dev-d9f7nsc39e998f0e`，`app.js` 的 `CLOUD_ENV` 不用改。
3. **部署后先做三项确认**（本机无法代验，这是本轮唯一没实测的环节）：
   - 云存储 `qrpdf/` 目录下确实生成了文件（`cloud.uploadFile` 是本项目第一次用）；
   - `pp_areas` 是否写入 P001 点位、`pp_import_batches` 是否有导入留痕；
   - 「数据」页点「云端批量出码 PDF」能否 `wx.openDocument` 打开、转发、打印。
4. **前端入口**：`pages/points` 仍受 B03 `equipment` 模块开关 + `admin` 角色门禁；若现场 B03 未开或非 admin，进不去「数据」页。
5. **worker 的 parkIds**：扫码查询要求所有在册身份都从 `RoleMatrix` 取 `parkIds`，缺省 `[]` 一律拒绝。第一阶段 worker 的绑定同样须老板确认、小安按一次性授权写入，否则现场网格员扫码会查不到点位。

---

## 四、已验证 / 未验证（证据分级）

**本机已验证**（`node tools/selftest.js`，退出码 0，全部通过）：

| 检查组 | 结果 |
|---|---|
| JS 语法 / JSON 解析 / 页面四件套 / 页面跳转路径 | 72 个 JS、33 个 JSON、19 页四件套、16 处跳转全通过 |
| 云函数完整性 | **9 个云函数**入口与 package.json 完整 |
| 业务规则反例断言 | 21/21 |
| 现场点位工具与二维码 | 9/9 |
| 云端出码出表 qrpdf | 5/5（含从 PDF 内容流逐点反推 25×25 二维码矩阵，与源矩阵一致，方向未画反） |
| 数据交换中心数据层 | 16/16（含 P001/P002 隔离、身份来源契约、无扩园区写接口） |
| 核心模块独立与组合运行 | 20 页 × 16 组合 |
| 云端点位入云与扫码查询 datahub | **15/15** |

另有：生成的 PDF 用独立解析器（pypdf）成功打开，中文标题与点位名正确提取；页面 19 个事件绑定零缺失；`exportPDF` 四条分支（空数据 / 云函数未部署 / 成功 / 云端报错）运行时模拟全部符合预期；端到端离线链路「粘贴表格→解析→云函数→PDF→模拟云存储→独立解析」跑通。

**未验证（不得宣称已通过）**：真实云函数部署、`cloud.uploadFile` 真写云存储、真机扫码、`wx.openDocument` 预览与打印、上传体验版。本机连不上真实云环境、微信开发者工具 GUI 服务端口未开且在沙箱启动即退出，故以上须 A 机执行。**Node 自检通过不等于现场通过。**

---

## 五、关键口径速查（避免踩坑）

- **点位主表沿用 `pp_areas`，不新建 `points`**：按「库」整片存，主键 `key`=库名，`points` 内嵌数组。`rowsToAreas` 产出该结构，避免两套主表。
- **二维码编码**：`[园区码]-[建筑]-[分区]-[类别]-[序号]`，如 `CD-02-A-402-002`；B01–B04 是内部业务模块标签，**不印在二维码里**；园区码由各园区自定（CD/YY/CD1 均可），只有类别码统一（402 消火栓、403 灭火器、406 水炮控制面板）。
- **园区隔离**：`parkId` 是主键，不可改；`parkCode` 只是显示码、不参与隔离。映射放 `RoleMatrix.parkIds`（`string[]`），缺省 `[]` 默认拒绝。
- **权限判断**：按当前登录身份对应的 `parkIds`，身份须由云端解析，不接受客户端传来的 parkId。
- **谁能改映射**：第一阶段老板确认、小安按一次性明确授权写入；域管理员只读，不得自行扩展到其他园区；后续交「平台超级管理员」（当前项目还没有该角色）。初始绑定样例：蔡甸分公司→P001、刘伟→P001。（园区全称与清单已于 2026-12-17 定稿，见 `AI_HANDOFF_20261217_园区清单定稿与命名统一0.4.7.22.md`）
- **filings 采用新套字段**：`filingNo/crew/status` 一套（旧套 `no/type/workers` 被覆盖、不导出）。
- **角色用词**：`admin` 域管理员 / `leader` 园区负责人 / `worker` 网格员 / `dev` 开发者；没有「访客」云端角色，dev 在生产按 worker 看待。
- **特意保留、本轮一律未动**：5 份 `roster.js` 副本 + `tools/roster.template.js`（md5 同步约定）、`pages/{assign,flow,message,points}/*.wxss` 占位文件、`pkg/ai/patrolSkill/` 分包、`tools/selftest.js` 检查项只增不减、`.workbuddy/`。

---

## 六、红线与状态边界（本轮严格遵守）

- **未提交 Git、未推送**：所有改动只在本机工作区，A 机 `git pull` 目前拿不到本轮代码。
- **未部署云函数**（云端仍 7 个）、**未上传体验版**（线上仍 0.4.7.20）、**未写生产数据库**。
- 生产库 277 条点位**未改**、未正式写成 P001；`withParkSeed` 只在内存/测试里补 P001，不改种子源文件。
- 园区映射结构（`parks` / `RoleMatrix.parkIds`）**仅设计，未部署**。
- 未删/移/重命名/覆盖任何文件；未在 `park-patrol-upload/` 内放备份、压缩包或截图（`output/` 为样例产物，非备份）。
- 未写密钥、令牌、AppID 明文进任何文件。

---

## 七、待老板拍板 / 下一步

| # | 事项 | 谁执行 |
|---|---|---|
| 1 | 是否授权小智**提交并推送 Git**（A 机 pull 到本轮代码的前提） | 老板下令 → 小智 |
| 2 | 生产库 277 条消防点位正式写成 P001 | 老板下令 → 小安 |
| 3 | 部署 `qrpdf` / `datahub` 两个云函数 | 老板逐次下令 → 小安 |
| 4 | 部署园区映射结构、写入管理员↔园区绑定及 worker 的 parkIds | 老板确认 → 小安 |
| 5 | 上传体验版、真机扫码与打印验收 | 老板逐次下令 → 小安 |
| 6 | 执行单第三~六步（页面入口、云端按 parkId 入库、台账出口） | 老板给方向 → 小智写代码 |

---

## 附：本轮工作留痕

- 完整自检：`node tools/selftest.js`（退出码 0）
- 端到端测试：`tools/datahub-e2e-test.js`（可由自检异步组自动调用）
- 数据层副本一致性：`md5sum utils/data-hub.js cloudfunctions/datahub/data-hub.js`（一致）
- 本轮工作日志：`D:/AI共同资料库/05衡智安小程序/.workbuddy/memory/2026-12-16.md`

小智（B 机 WorkBuddy）｜2026-12-16
