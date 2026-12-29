# 交接小衡｜云端上线 0.4.7.21｜2026-12-17

> 执行方：小安（A 机，`D:/park-patrol-git`）。本件记录「取消本地工作区·全部云端」与「出码算法定标」两批改动的实际上线状态。
>
> 事实与推测分栏：正文「已执行」均为本次命令回读确认的可验证事实；「待确认」为尚未验证的推断，已单独标注。

## 一、已执行（可验证事实）

### 1. 云函数部署成功（2 个）

环境 `park-patrol-dev-d9f7nsc39e998f0e`，部署命令：

```
cli cloud functions deploy --env park-patrol-dev-d9f7nsc39e998f0e \
  --names <fn> --project /d/park-patrol-git --remote-npm-install
```

| 云函数 | 结果 | 包 |
|---|---|---|
| `datahub` | ✅ success=true | 3 文件 / 9.6 KB |
| `qrpdf` | ✅ success=true | 4 文件 / 12.2 KB |

> 首次部署报 `FailedOperation.UpdateFunctionCode: 当前函数处于 Creating 状态`——这是**首次创建函数**时的正常现象，重跑一次即成功（函数已存在 → 走 update 分支 → 成功）。非故障。

部署后 `cloud functions list` 回读，当前云端共 **9 个云函数**：
`datahub` / `dbinit` / `guest` / `qrpdf` / `register` / `roster` / `sync` / `template` / `whoami`

> 与 0.4.7.20 相比新增 `datahub`、`qrpdf` 两个。此前「扫码查云端点位」依赖的 `datahub` 其实**从未部署过**，92cd880 那批「取消本地、全部云端」改动此前线上完全未生效；本轮起才算真正上线。

### 2. 小程序体验版上传成功

版本 `0.4.7.21`，描述 `0.4.7.21-云端点位库+出码算法定标(datahub/qrpdf已部署)`。
上传回执 `√ upload`：

| 包 | 体积 |
|---|---|
| 主包 | 574.9 KB（588659 字节） |
| `/pkg/ai/` 分包 | 11.9 KB（12233 字节） |
| 合计 | 586.8 KB（600892 字节） |

> 相比 0.4.7.20 的 500.1 KB 主包，增加约 75 KB——来自 `pages/points` 页面重构与 `utils/qrcode.js` 升级（9.3 KB → 13.6 KB）。仍在 2 MB 限额内。

### 3. 代码推送到 Gitee

远端 `origin`（`https://gitee.com/liu-ke20261008/liuke.git`），分支 `feature/base-0.4.7.20-20261216`。

本轮推出 4 个提交：

| 提交 | 内容 |
|---|---|
| `a409b7c` | 数据交换中心闭环-任务1/3/4/5（points入云后出码 / qrpdf身份权限 / 拒绝缺parkId / 分页不漏） |
| `92cd880` | 取消本地工作区-全部云端（录入即入云 / 云端点位库 / 老标牌版式） |
| `d11d99d` | 出码算法定标：Q级+字母数字模式，删除硬编码老码图查表 |
| `6280b9f` | 版本号 0.4.7.20 → 0.4.7.21 |

推送后本地与远端一致（`b4c0f1a..6280b9f`），工作区干净。

### 4. 出码算法定标（本轮最实质的改动）

**背景**：老标牌二维码的实际参数是「纠错 Q 级 + 字母数字模式」，而工程 `qrcode.js` 原用「M 级 + 字节模式」——参数不一致，才被迫用 40.9 KB 硬编码表（`legacy-qr.js`）查表兜底。

**改动**：
- `qrcode.js`（`cloudfunctions/qrpdf/` 与 `utils/` 两份副本逐字同步）：纠错 M→Q、字节→字母数字模式、块数表按 Q 级修正、掩码罚分改为 QR 标准 4 条规则；非 alnum 字符自动回退字节模式
- `pdf.js`：移除 legacy 查表分支，统一走工程算法
- 删除 `legacy-qr.js`（-40.9 KB），云函数包 77 KB → 37 KB
- `tools/selftest.js`：老码图断言改为基于 `fire-points-seed.js` 的 277 条编号全量自解码校验

**验证**（全部用外部真解码器，非自证）：
- `zxing-cpp`（工业级解码器，手机扫码器同源）扫工程产物：**277/277 全部解出编号原文**
- 与老码图扫出内容**逐条一致**，同为 21×21 版本 1
- 端到端：云函数出码 → PDF → 渲染成图 → 解码，**4/4 通过**
- `selftest` 全绿（业务 21/21、点位工具 9/9、qrpdf 9/9、datahub 27/27、组合 20 页×16 组合）
- 模块三件套（`module-config.js` / `module-registry.js` / `module-policy.js`）**零改动**

**效果**：新增点位编号从「改代码 → 重部署 `qrpdf` 云函数」变成「插一条数据」。

**已知差异**：新码图与老码图**未做到逐位一模一样**——老码图的掩码选择规则无法复刻（试了 11 种罚分组合 × 格式位绘制时机 × 平局处理，最好命中 91/277）。但新旧同为 Q 级 alnum、同为 21×21、扫出内容完全一致，且**现场标牌尚未张贴**，无过渡影响。真正重要的是「以后所有码出自同一套标准」。

## 二、工具环境问题（与代码无关，需留意）

本轮上传连续失败 5 次，最终定位为**开发者工具环境问题**，非工程代码问题。

**决定性对照实验**：建了一个最小空项目（3 个文件：`app.json` + 1 个页面），`cli preview` 报**完全相同**的错：

```
backend stopped before ready (reason=exit, exitCode=5)
```

→ 证明与本工程代码无关，是 IDE 侧问题。

**根因线索**：
- 渲染进程崩溃：`webcontents-render-process-gone { reason: 'crashed', exitCode: 5 }`
- 工具内部 IPC 超时：`[messageCenter] __invoke__ timeout after 300000ms`，卡在 `DISPATCH_STORE_ACTION(40)`
- **C 盘可用空间仅 6.3 GB（已用 94%）**；内存 free 约 1.4 GB
- IDE 缓存占用 1.4 GB（`WeappCache` 407 MB、`WeappPlugin` 283 MB、`Crashpad` 112 MB）

**有效解法**（按顺序）：
1. `taskkill /F /IM "微信开发者工具.exe"` 强制结束所有 IDE 进程（含 `WeChatAppEx.exe`）
2. **换端口冷启动**：`--port 62300`（避开已损坏的 62190 端口实例）——**这是决定性的一步**
3. 命令放后台跑，不设超时打断（上传本身需要 1~2 分钟）

**失败方案（勿重复）**：`cache --clean compile` 单独使用无效；`--disable-gpu` 无效；先 `open` 预热再上传无效（`open` 会挂起等待，9 分钟未返回）。

## 三、待确认 / 未做

1. **云端库数据仍为空** —— `pp_areas` 尚无园区与点位数据。需要人员名单与 `parkIds` 绑定后才能写入。**园区清单已由老板 2026-12-17 确认**（见下），写入前只须确认：
   - 人员名单、职务与对应 `parkIds`
   - ~~5 个园区的编号与名称~~ → **已确认，见「园区清单（2026-12-17 老板确认）」**
2. **任务2「扫码接云端查询」小程序端仍未接线** —— 云函数端 `queryPointByCode` 已就绪（27 条断言覆盖），但 `pages/check/check.js` 与 `pages/tasks/tasks.js` 的扫码入口还没调它。此前挂起是怕动点检主链路；现可拆开做：只加「扫码后查云端点位做校验」，不改变原有流程分支。
3. **容量三风险**（迟早要处理，非当前）：
   - 照片约 399 KB/张，5 园区约 1.1 GB/月
   - PDF 存云后**永不清理**（`qrpdf/index.js` 的 `saveFile` 只写不删）
   - 套餐 **2027-01-01 到期**
   - 二维码侧现在更省了（表删了、云函数包减半），二维码空间从来不是瓶颈
4. **`sync` 云函数仍是 0.4.7.12 口径**，dev 按 worker 处理 —— 自 12-16 挂起，属已知遗留，建议单独立项。
5. **真机验证尚未做**：扫码 → 云端查点位 → 点检闭环，待第 1 项数据入库后进行。

## 四、模块化影响

**无**。本轮全部改动未触碰三件套（`utils/module-config.js` / `utils/module-registry.js` / `utils/module-policy.js`），模块开关、能力注册、策略准入均未变动；`pages/points` 的页面重构是既有模块内的页面级改动，不改变模块边界。
