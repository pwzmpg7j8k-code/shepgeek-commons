# 衡智安小程序 · 模块映射清单（MODULE_MAP）

> 生成日期：2026-12-15　基线：`fe0a4a8`　分支：`feature/p0-stability-20261215`
> 用途：模块化修订的“现有结构 → 目标模块 → 文件/接口映射”清单。
> 本文件为设计文档，不改变运行时行为；所有结论来自对当前源码的只读核对。

---

## 1. 现有结构总览

| 层 | 目录/文件 | 规模 | 职责 |
|---|---|---|---|
| 入口 | `app.js` / `app.json` | 162 / 56 行 | 启动、身份装载、页面注册、AI 独立分包、`lazyCodeLoading` |
| 页面 | `pages/` 20 页 | — | 全部业务界面，见 §3 逐页映射 |
| 分包 | `pkg/ai/` | 4+ 文件 | 独立分包 `patrolSkill`（只读统计口径），不随主包加载 |
| 业务内核 | `utils/store.js` | 约 2200 行 | 身份/权限/状态机/台账/隐患/作业备案/交底/同步契约，事实上的“本地服务端” |
| 静态数据 | `utils/biz-data.js` | 582 行 | 12 类检查项、法规、告知书、交底模板 |
| 点位数据 | `utils/fire-points-seed.js` | 301 行（129KB） | P001 蔡甸园区 277 条消防点位种子 |
| 基础数据 | `utils/base-data.js` | 新增 | 企业/**园区清单 PARKS**/人员/编码/原因字典（本轮切片 A 抽离；园区清单 2026-12-17 定稿） |
| 公共能力 | `utils/cloud-sync.js` / `ui.js` / `stats.js` / `camera.js` | 218/126/130/102 行 | 云同步、通用 UI、统计、拍照与识别 |
| 云端点位查询（接线板） | `utils/cloud-point.js` / `utils/cloud-point-config.js` | 新增（2026-12-17） | 任务2：扫码时本地未命中才兜底查云端 `datahub`（按身份 `parkIds` 限域）；开关 `CLOUD_QUERY` 默认 true，关闭即完全退回纯本地点位行为（线上止血旋钮）；云端点位只在内存挂载，不写本地台账 |
| 云函数 | `cloudfunctions/{sync,whoami,register,dbinit,template}` | 5 个 | 同步、身份、登记、库初始化、模板导出；各带一份 `roster.js` |

## 2. 依赖关系（已核：`require` 图无环）

```
app.js ──> store.js ──> base-data.js（本轮新增）
                   ├──> biz-data.js
                   └──> fire-points-seed.js

ui.js ──> store.js
stats.js ──> store.js
cloud-sync.js ──> store.js
camera.js ──> （独立，无 store 依赖）

页面 ──> store.js（全部 20 页）
       ├──> ui.js（16 页）
       ├──> cloud-sync.js（8 页：index/assign/tasks/check/message/verify/stats/report）
       ├──> camera.js（3 页：check/verify/report）
       └──> stats.js（2 页：mine/stats）

云函数 roster.js × 5：内容一致（源出 tools/roster.template.js），权威源为云端 RoleMatrix 集合
```

要点：页面与多数公共能力依赖 `store.js`；`store.js` 依赖 `base-data.js`、`biz-data.js`、`fire-points-seed.js` 三个数据模块，当前 `require` 图无循环依赖；`camera.js` 与 `pkg/ai` 独立且不反向依赖主包。`store.js` 仍是单点上枢，后续解耦重点是逐步拆出它的职责。

## 3. 页面 → 目标模块映射

| 目标模块 | 现有页面 | 主要依赖 | 归属说明 |
|---|---|---|---|
| **① 基础数据管理** | `pages/points`（点位台账）、`pages/park`（园区综合主页，负责人视图） | store, ui | 企业/园区/组织/人员/区域/点位/设备。数据实体现散在 store 与三个数据文件中；本轮先抽基础常量 |
| **② 消防点检** | `pages/check`（扫码/点检/拍照）、`pages/index`（宫格入口/首页）、`pages/ledger`（点检台账查证） | store, ui, cloud-sync, camera | 保持现有扫码+检查+拍照能力不变。隐患上报弹层仍由 check 承载（按已确认业务决定） |
| **③ 安全检查（独立业务模块）** | `pages/assign`、`pages/tasks`、`pages/verify`（验收销项/复检） | store, ui, cloud-sync, camera | 复用统一基础数据与检查能力；验收销项为独立处理环节 |
| **④ 设备管理** | 关联数据当前在点位/台账中，尚无独立页 | store | 目标：设备台账 + 园区/区域/点位/责任人关联。当前为映射空缺，后续专项 |
| **⑤ 隐患治理** | `pages/report`（访客上报）、`pages/message`（消息/处理指派）、`pages/hazop`（危险作业备案）、`pages/notice`（安全告知签署）、`pages/briefing`（安全交底签署） | store, ui, cloud-sync, camera | 上报→定级→处理/指派→复检闭环。作业备案/告知/交底与隐患治理相邻，暂归此模块 |
| **⑥ 公共能力** | `pages/mine`、`pages/stats`、`pages/profile`、`pages/register`、`pages/tpl`、`pages/flow` | store, ui, stats, cloud-sync | 身份、任务、消息、文件/照片、统计、同步、审计、模板。`flow`（巡检日报/流程闭环）为展示页，不进新园区模板；`demo` 层级选择演示页已于 0.4.7.18 删除 |

> 说明：模块边界按已确认业务决定（基础数据/消防点检/安全检查/设备管理/隐患治理/公共能力）。
> 页面归属为“当前最接近的模块”，非强制搬迁；本轮不做页面搬家或路径改造。

## 4. 接口清单（store.js 对外导出，共 114 项）

按职责分组（存在 `module.exports`，行号以基线 fe0a4a8 为准）：

| 组 | 代表接口 | 说明 |
|---|---|---|
| 基础数据（本轮外置） | `PARK_PROFILE` `CORP` `RISK_MIX` `ROLE` `ACCOUNTS` `LIB_NAME` `CODE_DICT` `REASON_DICT` | 8 个常量已迁至 `base-data.js`；`PEOPLE` 仍由 `store.js` 根据 `ACCOUNTS` 派生；导出不变 |
| 业务静态数据（既有） | `TEMPLATES` `TEMPLATE_NAMES` `LAW_REF` `CHECK_ITEMS` 等 | 仍来自 `biz-data.js`，不计入本轮基础数据外置 |
| 身份权限 | `applyIdentity` `roleOf` `isGuest` `isAdminRole` `isLeaderRole` `isManagerRole` `titleOf` `setDemoRole` `exitDemo` `isDemo` | 角色规则函数仍留 store（规则归内核） |
| 台账/点位 | `findArea` `findPoint` `load` `save` `reset` `migrate` | 点位种子来自 fire-points-seed.js |
| 点检 | `scan` `scanValid` `checklist` `submitCheck` `assignWhole` `assignSingle` `remind` `acceptTask` | 消防点检主流程 |
| 隐患治理 | `reportHazard` `reportGuest` `verifyPass` `verifyBack` `reReport` `hazardWait` `closeRate` `myMessages` | 状态机 `HZ_FLOW` + 等级 `HAZARD_LEVEL` |
| 作业/告知/交底 | `notice*` 系列、`addFiling`、`briefing*` 系列 | 危险作业备案、安全告知、安全交底 |
| 统计 | `myAreas` `doneRate` `overdueCount` `unassigned` `todayStat` `monthEnd` | 统计口径另见 utils/stats.js |
| 同步契约 | `list` `get` `upsert` `upsertMany` `remove` `pull` `pushPending` `syncGate` `mergeDecision` `SYNC_ENTITIES` | 与 cloudfunctions/sync 镜像；水位 `crev` 云端自增 |
| 自检 | `selfTest` `demoRun` | 供 tools/selftest.js 调用 |

## 5. 云函数与数据模型映射

| 云函数 | 依赖 | 集合/数据 | 备注 |
|---|---|---|---|
| `sync` | roster | `pp_{checks,messages,logs,hazards,notices,filings,briefings,areas}` + `pp_meta` | 8 实体增量同步；`crev` 事务水位；实体级权限（PUSH/PULL_ALLOW） |
| `whoami` | roster | `OpenidRegistry` | 身份核验，返回角色 |
| `register` | roster | `OpenidRegistry` | 名单校验 + openid 入库 |
| `dbinit` | roster | 21 个集合声明 | 声明与实际 8 个 `pp_*` 集合存在口径差异（已知问题，P2，本轮不动） |
| `template` | roster, xlsx | 模板导出 | 管理权由 roster.isAdmin 判定 |

## 6. 本轮切片与边界

**已完成（切片 A）**：将 `store.js` 内 8 项静态基础数据常量抽到 `utils/base-data.js`，以同名 const 引用，导出与取值零变化；`PEOPLE` 为 `store.js` 内的派生数组，不计入外置项。
**已产出（切片 B）**：本文件（模块映射清单）。

**本轮不做**（遵守 New Instruction 的安全边界）：
- 不搬迁页面、不改页面路径、不重构 `store.js` 的职责拆分（仅做基础数据常量外置这一最小切片）。
- 不做全面 P0 安全修复；已知权限风险仅登记为约束（见 §7），列后续专项。
- 不部署云函数、不写生产库、不改数据结构、不改云端接口、不改历史。

## 7. 已知约束/风险登记（不在本轮修复，供模块设计参考）

| 编号 | 约束/风险 | 归属模块 | 处理方向 |
|---|---|---|---|
| R1 | `sync` 仅实体级放行，缺记录级归属校验 | 公共能力-同步 | 后续安全专项；模块化时同步接口应保持可插入归属校验的位置 |
| R2 | `PULL_ALLOW` 全角色放开全部 8 实体，含手机号字段（notices/filings/briefings） | 公共能力-同步 | 同上；字段脱敏另议 |
| R3 | 状态机/签字规则仅前端判定，可绕过 | 隐患治理/公共能力 | 规则归内核的原则下，后续上移到云函数复核 |
| R4 | `dev` 角色前后端定义口径不一 | 公共能力-身份 | 统一角色模型时处理 |
| R5 | 区域/点位主键口径不统一；`dbinit` 21 集合 vs 实际 8 集合 | 基础数据 | 基础数据模块统一模型时处理 |
| R6 | `flow` 为流程展示页，不进新园区模板；`demo` 演示页已删除 | 公共能力 | 模板裁剪时排除 |

---

## 8. 换园区复用指引（目标态，未在本轮实现）

新园区复制单元 = “园区管理应用模块基座 + 按需启用的业务模块”。
- 当前已识别的主要数据文件：`utils/base-data.js`（企业/**园区清单 PARKS**/人员/编码）、`utils/fire-points-seed.js`（点位）、`utils/biz-data.js`（检查项/模板）。这三份不是完整替换清单。
- **园区清单已先行落地（2026-12-17）**：`base-data.js` 的 `PARKS` 是园区唯一权威源（P001 蔡甸 / P002 东西湖 / P003 咸宁公路港，均为工商全称），页面一律通过 `store.currentPark().short` / `store.parkOf(id)` 取名，不再硬写园区名；`utils/data-hub.js` 与 `cloudfunctions/datahub/data-hub.js` 各自带一份同口径清单（两份必须同步）。新增园区＝加一行，不改规则层。
- 仍需专项盘点/适配：`store.js` 中的编码前缀与迁移逻辑（现仅 P001 的 `CD` 前缀迁移）、库区名称、演示默认账号、自检夹具，以及任何园区特化的测试数据。
- 规则层（`store.js` 的状态机、权限函数、同步契约）原则上保持不动 —— 改配置 = 定置，改规则 = 开发；客户端配置仅作展示/离线兜底，云端 `RoleMatrix` 才是权限权威。
- `base-data.js` 导出的对象和数组按只读配置使用，禁止运行时就地修改；如需强边界，另立冻结/深拷贝/校验专项并补兼容测试。
- 流程展示页 `flow` 不纳入模板（`demo` 演示页已删除）；模块按园区实际启停。

## 9. 当前结构与目标结构对照

| 维度 | 当前结构（已核实） | 目标结构（讨论稿） | 当前差距/下一步 |
|---|---|---|---|
| 应用装配 | `app.js` + 固定 `app.json` 页面注册 | 应用基座读取模块注册表，按企业/园区启用模块 | 先定义注册字段和权威来源，不立即改路由 |
| 业务内核 | `store.js` 约 2200 行，混合数据、规则、状态机、同步契约 | 共享内核 + 平台 Facade + 独立领域服务 | 保留旧导出，分批抽取并逐批回归 |
| 基础数据 | 8 项常量已外置；点位和业务模板仍分散 | 企业/园区/组织/人员/区域/点位/设备统一数据契约 | 待定主键、归属字段和设备模型 |
| 业务模块 | 页面和 `store.js` 交叉依赖 | 消防点检、安全检查、设备管理、隐患治理独立边界 | 先画接口，再迁函数和页面调用 |
| 公共能力 | `cloud-sync`、`ui`、`stats`、`camera` 与 `store` 组合 | 身份、任务、消息、文件、统计、同步、审计平台服务 | 先统一接口和错误码 |
| 云端数据 | 8 个 `pp_*` 实体、`pp_meta`，权限以实体级为主 | 平台域/基础数据域/业务域统一归属和索引 | 记录级校验、索引和迁移待讨论 |
| 租户隔离 | 云端名册权威，但记录级归属校验未完成 | 企业→园区→组织→记录逐层收窄 | P-001~P-005 专项，禁止本轮生产改造 |
| 离线同步 | 本地分片、待传队列、水位和冲突逻辑分散在现有实现 | 统一缓存、队列、水位、冲突和文件状态契约 | 先补测试和契约，再考虑拆分实现 |
| 升级机制 | Git 提交和应用版本为主，模块版本未独立 | 应用/模块/数据结构三层版本和可回滚升级 | 明日确定版本命名与兼容窗口 |

## 10. 公共基础能力清单

目标公共能力包括：应用启动与模块注册、身份和角色核验、企业/园区上下文、权限与数据范围、任务与消息、文件和照片、统一数据访问、缓存与离线队列、增量同步与冲突、审计日志、错误码、统计口径、模板与配置、版本和迁移。当前实现分散在 `app.js`、`store.js`、`cloud-sync.js`、`ui.js`、`stats.js`、`camera.js` 与 9 个云函数中，尚未形成独立平台 Facade。

## 11. 目标结构依赖规则

```text
页面/应用壳
  → 业务模块 Facade
  → 公共平台接口 / 共享内核规则
  → 数据适配层
  → 本地缓存、云函数、云数据库、文件存储
```

业务模块之间不得直接读取彼此私有缓存或调用彼此页面；所有跨模块协作通过公开 Facade、事件或共享数据契约完成。现有 `store.js` 作为兼容门面保留，目标是逐步减少页面对其内部实现的依赖。

## 12. 设计状态

本文件与《衡智安模块化总体架构设计方案 V1.0（讨论稿）》共同构成今晚的讨论基线。模块注册权威来源、统一主键和归属字段、设备模型、同步冲突策略、索引、历史数据迁移和版本兼容窗口均为待讨论事项，不作为当前代码事实。
