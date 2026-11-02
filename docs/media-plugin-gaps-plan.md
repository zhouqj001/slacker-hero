# 媒体工作台补全开发计划（v2）

> 基于 2026-10-13 的功能审计。目标：把「有数据结构但没动作」「原方案有但没写」的缺口补齐。
> 原则：**先做纯本地可验证的，再做依赖 LLM / 浏览器（本机受限但逻辑要正确的）**；每项独立构建 → 部署 → 验证。
>
> **进度（2026-10-13）**：G1–G8 全部 ✅（G3 无 key 以错误路径验收；G5/G8 用真实浏览器探测验收；真实发布与生图仍需凭据）。

## 审计结论回顾

- ✅ 纯本地运营闭环已完整（账号/人设/热点手动/文章 CRUD/计划审核/降级/复盘手动/统计/feed/落盘/素材上传）。
- ❌ 缺口分三类：
  - **A 完全没写**：定时发布、多平台改写、按需封面、文章审批、热榜 fetchers 可用性、视频、小红书/抖音。
  - **B 有代码但环境跑不通**：LLM 全线（缺 key）、发布线（缺 Edge/登录/GUI）、AI 生图（缺 key/入口）。
  - **C 与方案缩水**：模板封面出 SVG 非 PNG；ImageGenAdapter 未抽象。

## 里程碑（按实施顺序）

### G1 · 封面按需生成 ✅可本地验证
- 后端：`POST /api/media/asset/generate` `{ articleId, kind?: 'cover' }`
  - 复用 `assets.ts#illustrateArticle`（siliconflow 或 SVG 模板兜底）；已设置工作文件夹才可写。
  - 覆盖旧封面（同名 `cover.svg`/`cover.png`）；正文未引用该封面时前置 `![封面](url)`。
- 前端：文章编辑器加「生成封面」按钮；生成后即时刷新预览与素材库。
- 验收：无需任何 key，点按钮生成 SVG 封面并显示；`GET /api/media/assets` 能看到。

### G2 · 文章审批闭环 ✅可本地验证
- 后端：`POST /api/media/article/approve` `{ id, approved }` → 置 `status='approved'` / `false` 回 `editing`。
- 前端：文章列表/编辑器显示审批状态与「通过审批」按钮。
- 验收：状态流转可见，列表筛选/徽章更新。

### G3 · 多平台改写 ⚠️依赖 LLM
- 后端：`POST /api/media/article/rewrite` `{ id, platform }` → LLM 生成平台版本写 `platformVersions[platform]`，一次性返回（非 SSE）。
- 前端：编辑器按平台 Tab，「改写为 X 平台」按钮；无版本时回退原文。
- 验收：无 key 时返回明确 `MISSING_CREDENTIAL/NO_ADAPTER` 文案且不崩；有 key 时写入平台版本。

### G4 · 定时发布调度器 ✅运行期可开关
- 后端：`plan/run` 执行体抽成 `runPlanCore(domain, config, planId)`（路由与调度器共用）；`apply()` 起 15s 基础轮询，按有效 `tickSeconds` 节流，扫 `state='approved' && scheduledAt<=now`。
- 开关：**运行期可切换**（存 media domain global，因为壳每次启动会覆盖 profile 配置文件）；`GET /api/media/scheduler` + `POST /api/media/scheduler/save`。
- 风控：日限额（`runPlanCore` 内）、登录失效即停、`minGapMinutes` 逐条最小间隔（调度器内，跳过未到间隔的账号）。
- **防炸窗口三道闸**（巡检会为每条到期计划开一次浏览器核验登录态，多条计划就会反复开窗）：
  1. 账号状态非「正常」直接跳过，**不开浏览器**（它本来也发不出去）；
  2. 单轮最多执行 `MAX_PLANS_PER_TICK=5` 条，超出留到下一轮；
  3. 设置页「预览将发布什么」先 `dryRun`（只回报、不执行、不开浏览器），用户确认后才「立即执行巡检」。
- 可观测：每次巡检写回 `scheduler:lastRunAt` / `scheduler:lastResult`，设置页显示「上次巡检」。
- 前端：设置页「定时发布」区（开关 + 轮询间隔 + 上次巡检）。
- 验收：`plan/run` 抽取后行为不变（`DAILY_LIMIT` 路径已验）；开关读写生效；调度器触发会写回巡检结果。

### G5 · 发布浏览器 channel 自适应 ✅已验证
- `platforms/browser.ts`：`channel` 不可用时按 `配置值 → chrome → msedge → chromium` 顺序回退；全部失败时汇总每个渠道的报错。
- 验收：headless 探测本机 `msedge` 缺失（`/opt/microsoft/msedge/msedge` 不存在）、`chrome` 与 `chromium` 均可 `launchPersistentContext` 成功 → 默认配置 `msedge` 会自动落到 `chrome`。真实登录页需 GUI + 账号扫码，留给人工。

### G6 · 热榜抓取源运行期可配 ✅已验证
- 存储：domain global `hotspot:fetchers`（运行期可改，不依赖会被壳覆盖的配置文件）；清空保存=回落 `config.hotspot.fetchers`。
- 后端：`GET /api/media/hotspot/fetchers`、`POST /api/media/hotspot/fetchers/save`（校验：名称非空 + URL 必须 `http(s)://`）；`hotspot/refresh` 改用「生效源」。
- 前端：设置页「热榜抓取源」区（逐行增删 名称/URL + 保存）。
- 验收：本地 mock 源实抓入库 2 条、重复抓取去重 `added=0`；非法 URL / 空名均被拒；清空后 `overridden=false`。

### G8 · 登录态打通 ✅机制已验证（待人工扫码）
- **前置探测**：本机有头 Chrome 正常，三家扫码页均可达并渲染（`msedge` 缺失→自动回落 `chrome`，profile 按账号隔离落在 `$DSH_HOME/media/browser/<accountId>/`）。
- **判定修正**（`platforms/login.ts`）：统一「URL 跳转优先、DOM 文案补充」。
  - 修掉知乎误判：未登录会 302 到 `/signin`，该页没有首页那个「登录」链接，旧逻辑只看 DOM 会把**未登录判成已登录**，调度器据此直接进入发布、最后以莫名 `DOM_CHANGED` 收场。
  - 头条判据对齐真实跳转 `/auth/page/login`；公众号补「多账号选择页」识别（需人工点一下账号）。
  - 探测结果带 `reason`（在等什么），供进度回显。
- **可见可控**（`POST /api/media/account/login/stream` SSE + `/login/cancel`）：原实现是最长阻塞 180s 的黑盒、且无法取消。现实时回显 `launching → opened（带当前 URL）→ waiting（原因+已等待秒数，5s 心跳）→ verifying → done/error`，随时可取消；取消会连带关闭该账号的托管浏览器（否则窗口挂到 10 分钟空闲回收）。
- **登录后二次复核**：扫码成功后重新 `checkLogin` 确认登录态真落盘，否则报 `LOGIN_NOT_PERSISTED` 而不是假装成功。
- **取消不等于失效**：只有等超时才置 `expired`；用户主动取消保持原状态。
- **状态诚实化**：新建账号默认 `expired`（原先默认 `active`＝「建号就算已登录」，会让调度器误以为可直接发）；账号页加「检测全部登录态」。
- 验收：登录流四阶段帧序列正确、秒数递增、取消返回 `LOGIN_CANCELLED` 且不留残留 Chrome、账号状态不被误改；四个账号真检后全部正确返回 `loggedIn:false`。
- **剩余人工步骤**：账号页点「重新登录」→ 浏览器窗口弹出 → 扫码 → 进度条走完 → 账号转「正常」。三家各有差异：公众号需微信「扫一扫」（多账号时还要点选账号），头条/知乎可扫码或验证码。

### G7 · 小红书 / 抖音 / 视频 ✅已验证
- 小红书、抖音（`platforms/social.ts`）：按决策「先做草稿导出」——`platform: 'xiaohongshu' | 'douyin'`，
  - `draftExport` 纯本地产出草稿包：`title / bodyMd / bodyHtml / topics（从标题提词）/ openUrl / hint`；
  - `publish` 明确抛 `PUBLISH_FAILED`（风控强、无稳定接口）→ 走既有降级链，回执卡直接展示草稿包 + 「打开后台」+「复制正文+话题」；
  - 新增 `PublishAdapter.autoPublish=false`：草稿优先平台跳过登录校验，避免无谓拉起浏览器。
- 视频生成适配位（`videogen.ts`）：与生图同构的 `VideoGenAdapter`；当前只注册 `none` 占位，
  `resolveVideoAdapter()` 返回 null 时路由明确 `501 VIDEO_NOT_CONFIGURED`，**不产出占位视频**。接入供应商只需注册即可。

### 附带收口（C 类：ImageGenAdapter 未抽象）
- `imagegen.ts`：`ImageGenAdapter` + 注册表（`template` / `siliconflow`）+ `resolveImageAdapter()`；assets.ts 不再感知供应商，失败统一回落模板封面。
- 设置页「封面生图」区：**供应商 / API 端点(baseUrl) / 模型(model) / API Key 四项**均可运行期配置（存 domain global、不回显）→ 四项齐全才真正调 AI 生图，否则回落 SVG 模板封面。校验：端点须 `http(s)://`、模型非空、供应商须已注册。
- `GET/POST /api/media/imagegen`、`GET /api/media/videogen`、`POST /api/media/video/generate`。
- 顺带修 `platforms/markdown.ts`：`![alt](src)` 之前被当成链接、留下裸 `!`（草稿包/公众号粘贴的图全坏），现按图片处理且独占行不套 `<p>`；回执复制正文时把相对素材 URL 补全 origin。

## 依赖与风险

| 风险 | 对策 |
|---|---|
| 无 DeepSeek key | LLM 项（G3）以错误路径验收为准；逻辑正确即可 |
| 无 Edge / GUI | G5 做 channel 回退；发布/G4 用 dry-run 或 mock 验收 |
| 壳覆盖 profile 配置 | 不写配置文件：G4 开关存 domain global、G6 热榜源存 domain global，均运行期可改 |
| 部署链每次改前端都要打包重启 | 每完成一项统一走：`tsdown → pack-runtime --tgz-only → cp tgz → pnpm install --force → 重启单实例` |

### 部署链的两个坑（都实测踩过）

1. **`pnpm install` 必须带 `--force`。** 插件依赖是 `file:./deps/slacker-media-0.1.0.tgz`，
   手动 `rm -rf node_modules/@slacker/media` 之后，普通 `pnpm install` 会输出
   `Already up to date` 并**不再解包**——目录就此缺失，插件静默不挂载，
   所有 `/api/media/*` 路由返回 `404 not found`，而 dsh 日志里**一行错误都没有**。
   症状与「代码写错了」极像，实际是包没装。判断方法：`ls node_modules/@slacker/media/lib`。

2. **`pack-runtime.cjs` 必须在 `shell/` 目录下跑。** 在仓库根跑会静默 `unchanged`
   然后 `cp` 找不到 tgz。

### dsh 多副本 hotfix（`shell/scripts/sync-dsh-hotfix.sh` + `lib.rs#sync_dsh_hotfix`）

同一份 dsh 0.2.0-rc.2 在磁盘上有 4 份（vendor、profile、resources、target/debug）。
`reconcileProfilePatches()` 用**模块级 WeakMap** 记 root Include 行，只有
`mountRootInclude()`（同一模块实例）写过。设置页保存模型配置走
`dsh-config-editor` → 从 **profile 依赖树**解析 `dsh-app-boot` → 那份的 WeakMap
是空的 → 抛 `profile reload requires the root Include entry`。

- 补丁（`ctx → ctx.root → loader` 三级兜底）只手工打到过 vendor 一份，其余是原版。
- **任何 pnpm 操作都会把 profile 那份还原成 tarball 原版**（应用内装插件、
  dshmarket 升级、`pnpm add -w` 都算）。所以同步必须每次启动都跑：
  `lib.rs` 里 `sync_dsh_hotfix()`（启动时、spawn dsh 之前），手工兜底用
  `shell/scripts/sync-dsh-hotfix.sh`（带前置校验：vendor 无兜底则拒绝同步）。

### dev 下插件安装报 `spawn pnpm ENOENT`

dev 没有全局 pnpm；vendored pnpm 的 POSIX shim 又 `exec` 自己的
`../node/linux-x64/bin/node`，而 dev 只打包了 win32-x64 的 node → shim 必挂。
`lib.rs#dev_pnpm_shim()` 在 `DSH_HOME/bin/pnpm` 生成一个用**系统 node** 跑
`pnpm.mjs` 的 shim，并把该目录放进 dsh 子进程的 PATH。PATH 注入原先被
`rt.node.is_absolute()` 挡住（dev 下 node 是裸 `"node"`），已解耦。
