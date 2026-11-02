# @slacker/media 自媒体插件 · 完整闭环方案

> 版本 v1.0（2026-10-04）。基于 dsh 0.2.0-rc.2 实测 API 面定稿（llm / client-connection / storage-domain / home-paths 的 d.ts 均已逐条核对）。
> 定位：slacker-hero 壳内的自媒体工作台——从选题到发布到复盘的完整闭环，LLM 一律走 dsh 的 `ctx.llm`。

---

## 0. 一页总览

### 0.1 闭环全景

```
① 选题                      ② 创作                    ③ 配图
热点抓取 / 常青库 / 手动录入   DeepSeek 流式生成文章      封面 AI 生成
        │                    │                        模板兜底（SVG→Edge 截图）
        ▼ personaFit 闸门     ▼                        │
   评分 ≥ 阈值才推荐 ────────► 编辑定稿 ◄───────────────┘
        │（低分不硬拦，可手动采纳）│
        │                      ▼
        │               ④ 送审（可跳过，配置/单条均可跳）
        │                      ▼
        │               ⑤ 排期（平台 × 账号 × 时间）
        │                      ▼
        │               ⑥ 发布（托管 Edge 自动化）
        │                ├─ 成功 → 回填链接
        │                ├─ 降级 → 草稿包 + 粘贴引导 → 人工回填
        │                └─ 登录失效 → 停队列 + 通知
        │                      ▼
        │               ⑦ 复盘（数据回流 + 统计）
        │                ├─ 追热点 vs 常青 表现对比
        │                └─ 平台/账号 维度聚合
        └────────── 统计结果反哺选题 prompt 与人设调优 ◄┘
```

### 0.2 需求映射（9 项全覆盖）

| # | 原始需求 | 承载模块 | 里程碑 |
|---|---------|---------|--------|
| 1 | 每日复盘 | `review` 表 + `/review/sync` + 复盘视图 | M3 |
| 2 | 每日发布计划 | `plan` 表 + 周视图 + 定时/手动执行 | M3 |
| 3 | 热点 | 热榜抓取 + 手动录入 + `hotspot` 表 | M3 |
| 4 | 账号人设 | `persona` 表 + 人设编辑器 | M3 |
| 5 | 同平台多账号 | `account` 表多行 + 浏览器 profile 按账号隔离 | M4 |
| 6 | 文章生成 | `article` 表 + `ctx.llm.stream` SSE | M2 |
| 7 | 文章→图片/视频 | `asset` 表 + ImageGenAdapter（视频后置） | M6 |
| 8 | 自动发布 | PublishAdapter（playwright-core + 系统 Edge） | M4/M5 |
| 9 | 可跳过的发布前审核 | plan 状态机 `pending-review` + 全局/单条跳过 | M3 |

### 0.3 平台矩阵

| 平台 | 阶段 | 方式 |
|------|------|------|
| 微信公众号 | M4 | 托管浏览器：自动填草稿 + 封面，默认人工确认群发（配置可开直发） |
| 今日头条 | M5 | 托管浏览器：直接发布（可配置先存草稿） |
| 知乎专栏 | M5 | 托管浏览器：直接发布 |
| 小红书 | M7（后置） | 草稿导出 + 粘贴引导优先 |
| 抖音 | M7（后置） | 同上 |

---

## 1. 架构

### 1.1 双面插件（照 novel 范式）

```
shell/plugins/media/
├── package.json          # exports: . / ./client ；dsh.client = { platform: 'web' }
├── tsdown.config.ts      # 产出 lib/index.mjs + lib/client.js
├── tsconfig.json
└── src/
    ├── index.ts          # Node 半侧：apply(ctx, config) + inject + Config(zod)
    ├── config.ts         # zod Config schema
    ├── domain.ts         # defineDomain / domainTable（8 tables + global 槽）
    ├── llm.ts            # streamToText / 错误码路由 / prompt 资产
    ├── api.ts            # ctx.connection.fetch.register 路由表
    ├── topics.ts         # 热点抓取 + personaFit 评分 + 常青库
    ├── media.ts          # ImageGenAdapter（SiliconFlow / 模板兜底）
    ├── review.ts         # 复盘数据回流 + 聚合统计
    ├── platforms/
    │   ├── types.ts      # PublishAdapter 接口 + 通用类型
    │   ├── browser.ts    # playwright-core + 系统 Edge 底座（profile 池）
    │   ├── wechat.ts
    │   ├── toutiao.ts
    │   └── zhihu.ts
    └── client/
        ├── index.ts      # client 半侧入口（slots 注入「媒体工作室」）
        ├── MediaApp.tsx  # 主界面（选题/文章/计划/发布/复盘 五页签）
        ├── api.ts        # fetch('/api/media/...') 封装（同源自动 cookie）
        └── vendor.d.ts   # dsh client 模块声明合并 stub（照 novel）
```

### 1.2 Node 半侧

```ts
export const inject = ['llm', 'storageDomain', 'connection']
export const Config = { /* zod，见 §8 */ }
export function apply(ctx, config) {
  // 1. storageDomain.open(domain spec) —— 8 tables + global 槽
  // 2. platforms/browser 底座惰性初始化（首次发布/扫码才拉起 Edge）
  // 3. ctx.connection.fetch.register(每条路由) —— 全部业务 API
}
```

**要点（0.2.0-rc.2 实测约束）：**

- 前端→Node 唯一正确通道是 `ctx.connection.fetch.register()`（挂在 `/api` 下，自动 cookie 鉴权）。
  `ctx.webServer.register` 是底层端口持有者（原生 `IncomingMessage/ServerResponse`，无鉴权），**不使用**。
- 路由 `methods` 只支持 `GET | HEAD | POST` → **所有写操作一律 POST**；`path` 若确认支持通配/参数再收敛为 RESTful，首发用扁平动词路由（见 §4）。
- 存储走 `ctx.storageDomain.open(spec)`（`defineDomain`/`domainTable`），dsh-storage-json 后端
  `root` **必填** → 用 `dshHomePath('media')`（即 `$DSH_HOME/media/`）。配置类表 `single`、内容类表 `per-record`，均原子写。
- LLM 只有 `ctx.llm.stream(options): AsyncIterable<StreamChunk>`（无 chat）；provider 路由名
  `deepseek-official` / `deepseek-account`；messages 的 content 是 `readonly ContentBlock[]`，用 `createUserMessage` 等工厂构造。

### 1.3 Client 半侧

- manifest：`"dsh": { "client": { "platform": "web" } }`（package.json）
- `export const inject = ['slots', 'locale']`
- type-only 声明合并：`import type {} from '@slacker/media/client'` 扩展 slots 类型
- 产物形态 `window.__ModuleLoader__.load({ id, factory })`，由 cordis.patch.yml insert 行挂进 roster
- 数据通道：`fetch('/api/media/...')` 同源自动带 HttpOnly cookie，无需自己管 token

---

## 2. 数据模型（8 tables + global 槽）

结构化存储走 `ctx.storageDomain.open(spec)`（dsh-storage-json 后端，backend=`json`）：

- **layout 是 per-domain 声明**：`defineDomain({ name:'media', version:1, layout:'per-record', tables:{...8 张}, global:{schema, initial} })` —— 8 张表统一 per-record，`global` 是 domain 级 single KV 槽（schema 不得接受 null）。
- **实际落盘位置由 storage hub 决定**：`$DSH_HOME/storages/`（json 后端 Config.root），不是插件自定义目录；**零记录的 unit 文件惰性不落盘，首写才物化**。
- 插件自管文件（不经 storage hub）仍在 `dshHomePath('media')` 下：

```
media/
├── assets/                 # 封面/配图文件（asset.file 存相对路径）
│   └── <assetId>.png
└── browser/                # 托管浏览器 profile（按账号隔离，首扫永续）
    └── <accountId>/
```

### 表结构

> layout 列仅示意语义：实际 `layout:'per-record'` 是 defineDomain 的 domain 级声明，全部表共用；`global` 由 domain spec 的 `global` 槽承载。

| 表 | layout | 关键字段 |
|----|--------|---------|
| `persona` | per-record | `id, name, positioning(定位), tone(语气), audience(人群), taboos[](禁忌), tags[], updatedAt` |
| `account` | per-record | `id, platform, displayName, status('active'\|'expired'\|'disabled'), dailyLimit, sentToday(由 global 计数), lastLoginCheckAt, createdAt` |
| `hotspot` | per-record | `id, source('fetch'\|'manual'\|'evergreen'), title, summary?, heat?, url?, fetchedAt, personaFit?{score, reason, scoredAt}, state('pending'\|'adopted'\|'rejected'\|'used'), linkedArticleId?` |
| `article` | per-record | `id, title, bodyMd, status('draft'\|'generating'\|'generated'\|'editing'\|'approved'), topic{hotspotId?\|evergreenId?\|manual}, platformVersions{[platform]: md}, createdAt, updatedAt` |
| `asset` | per-record | `id, articleId?, kind('cover'\|'inline'), origin('ai'\|'template'\|'upload'), file(相对路径), prompt?, createdAt` |
| `plan` | per-record | `id, articleId, platform, accountId, scheduledAt, state('planned'\|'pending-review'\|'approved'\|'publishing'\|'published'\|'failed'\|'degraded'\|'skipped'), reviewNote?` |
| `publish` | per-record | `id, planId, platform, accountId, state('success'\|'failed'\|'degraded-manual'), url?, error?, draftPackage?, publishedAt` |
| `review` | per-record | `id, publishId, articleId, platform, metrics{reads?, likes?, comments?, shares?, collected?}, capturedAt, manual?, note?` |
| `global` | single(KV) | `publish:counter:<accountId>:<date>`、`hotspot:lastFetch`、`review:lastSync` 等游标/配额计数 |

---

## 3. 六条业务线详设

### 3.1 选题线（热点 + 人设闸门 + 常青库）

**热点来源（首发两类，均不阻塞）：**
1. 聚合热榜 HTTP 抓取：配置 `hotspot.fetchers[]`（name + URL 模板），Node 侧 fetch + 解析；解析失败只记日志。
2. 手动粘贴录入：用户贴标题/链接，一键入库。

**personaFit 人设闸门（对应「不能一味追热点」）：**
- 对 `state='pending'` 的热点逐条评分：把 **人设摘要 + 热点标题** 交给 `ctx.llm.stream`（低温度），要求输出
  `{ "score": 0~1, "reason": "一句话" }`（prompt 里严格约束 JSON，解析失败重试 1 次后标 `parse-failed`）。
- `score >= personaFitThreshold`（配置，默认 0.6）→ 标记「推荐」；低于 → 标记「不建议」但**不硬拦**，可手动采纳。
- **常青选题库**：`hotspot.source='evergreen'` 的行，与热点同表同状态机，无 heat、无需评分（本来就是围绕人设产的）。

**闭环反馈点**：选题列表按「追热点 vs 常青」的历史表现排序（数据来自 review 聚合，见 3.6），生成文章的 prompt 会带上该统计摘要，实现「越用越懂你的账号」。

### 3.2 创作线（文章生成）

- 文章状态机：`draft → generating → generated → editing → approved`（生成失败回 `editing`，正文保留已产出部分）。
- `POST /api/media/article/generate` 直接以 **SSE 流式 Response** 返回：服务端消费 `ctx.llm.stream`，
  逐 `text-delta` 转发为 SSE `data:` 行；结束时发 `data: {"type":"done","articleId":...}` 或
  `data: {"type":"error","code":...,"message":...}`。前端边收边渲染。
- prompt 三要素：system = 人设摘要（positioning+tone+taboos）；user = 选题（标题+摘要）+ 目标平台 + 字数/结构要求 + 复盘统计一句话。
- 多平台适配：正文生成后可对单平台发起「改写为 XX 平台版本」→ 存 `article.platformVersions[platform]`。
- `streamToText()` 统一聚合：只认 `text-delta`，`reasoning-delta` 丢弃，`finish.failure` 按稳定 code 路由（见 §7）。

### 3.3 媒体线（封面/配图；视频后置）

**ImageGenAdapter 接口：**

```ts
interface ImageGenAdapter {
  readonly id: string                       // 'siliconflow' | 'template'
  generate(input: { prompt: string; size: string }): Promise<Uint8Array>  // PNG
}
```

- **SiliconFlow 实现**（用户注册后填 key；OpenAI 兼容）：`POST {baseUrl}/images/generations`，
  默认 `model = 'Kwai-Kolors/Kolors'`（免费档），返回 b64 → PNG。
- **模板兜底（零外部依赖）**：无 key 或 AI 失败时——标题+人设色板渲染 SVG → **复用托管 Edge** `setContent` + `screenshot` 光栅化为 PNG（不引 sharp/resvg 等重组件）。
- prompt 生产：标题+摘要 → LLM 生成一段 SDXL 风格英文画面描述 → 传给 adapter。
- 产物落 `media/assets/<assetId>.png`，`asset` 表登记；前端经 `GET /api/media/asset/raw?id=...` 读流。
- 视频生成：接口留 `VideoGenAdapter` 空位，M7 后再评估（即梦 Seedream 等）。

### 3.4 审核闸门（可跳过）

- 全局开关 `review.requireApproval`（默认 true）。
- 计划项创建时：开关开 → `pending-review`；开关关 → 直接 `approved`。
- 单条跳过：`POST /api/media/plan/approve { id, skipReview: true }`，任何状态下允许人工「直接批准」。
- UI 在计划周视图上明确标注审核状态；`reviewNote` 记录修改意见，改完重新送审。

### 3.5 发布线

**托管浏览器底座（playwright-core + 系统 Edge）：**
- `playwright-core` 是纯库，不下载浏览器；用 `channel: 'msedge'` 驱动系统已装 Edge（Windows 必有）。
- profile 按账号隔离：`media/browser/<accountId>/`，**首次扫码登录后永续**（persistent context）。
- 浏览器进程惰性拉起：仅在 扫码/登录校验/执行发布/拉取数据 时启动，用完可留驻（默认 10 分钟空闲退出）。

**PublishAdapter 接口：**

```ts
interface PublishAdapter {
  readonly platform: Platform               // 'wechat' | 'toutiao' | 'zhihu' | ...
  ensureLogin(account: Account): Promise<void>        // 打开登录页等人工扫码，成功后写 profile
  checkLogin(account: Account): Promise<boolean>      // 静默校验登录态
  publish(job: PublishJob): Promise<PublishOutcome>   // 主流程，见下
  draftExport(job: PublishJob): Promise<DraftPackage> // 降级：生成草稿包
}
```

**三平台自动化要点：**

| 平台 | 流程 | 备注 |
|------|------|------|
| 微信公众号 | 进 mp.weixin.qq.com → 新建图文 → 填标题/作者 → 正文 HTML 粘贴 → 传封面 → 存草稿 → **人工确认群发** | `wechatDirectSend=true` 才自动点群发；selector 全部集中成常量表便于改版维护 |
| 今日头条 | mp.toutiao.com → 发布文章 → 填题/文/封面 → 发布（配置可改先存草稿） | |
| 知乎 | 写作中心 → 填题/文 → 发布 | |

**风控三对策：**
1. 每账号日限额（`account.dailyLimit`，默认 3）：执行前查 `global` 计数，超限拒绝并列出剩余名额。
2. 随机间隔：计划时间 + 随机抖动（±15% 且 ≥ `minGapMinutes`，默认 30 分钟）。
3. 登录态失效即停即报：`checkLogin` 失败 → 该账号队列立即暂停、状态置 `expired`、UI 红点通知，**绝不重试**。

**降级链（对应「操作不了再提供手动复制的发布提示」）：**
- L0 自动发布成功 → 回填文章链接到 `publish.url`。
- L1 自动化失败（DOM 改版 / 风控拦截 / 超时）→ `draftExport`：md 正文 + 封面文件打包进 `publish.draftPackage`，
  UI 展示「粘贴引导」面板（自动打开平台创作页 + 正文进剪贴板）；用户手动发布后点「已发布」回填链接。
- L2 登录失效 → 如上，停队列等人工重扫。

### 3.6 复盘线（闭环收口）

- 数据回流：`POST /api/media/review/sync` → 托管 Edge 逐平台打开数据后台，读取近 N 天 阅读/点赞/评论/转发/收藏 → 写 `review` 表；解析失败的平台提示手动录入（`POST /api/media/review`）。
- 聚合统计 `GET /api/media/stats`：
  - 按选题来源：追热点 vs 常青 的平均阅读/互动对比；
  - 按平台 / 按账号 表现排行；
  - 各账号今日已发/限额余量。
- 反哺：下一次文章生成的 prompt 拼入「最近统计一句话」；选题列表按历史表现加权排序——**闭环闭合**。

---

## 4. API 面（`/api/media/*`，全部走 connection.fetch.register）

| Method | Path | 用途 |
|--------|------|------|
| GET | `/api/media/health` | 健康检查（M1 已实装）：`{ ok, plugin, version, domain, layout, tables[8], records{按表计数}, globalKeys, browser: { available } }` |
| GET | `/api/media/persona` | 取人设列表 |
| POST | `/api/media/persona/save` | 新建/更新人设 |
| GET | `/api/media/accounts` | 账号列表（含今日已发/限额） |
| POST | `/api/media/account/save` | 新建/更新账号 |
| POST | `/api/media/account/login` | 拉起托管浏览器扫码（body: id） |
| POST | `/api/media/account/check` | 静默校验登录态（body: id） |
| GET | `/api/media/hotspots?state=&source=` | 选题列表 |
| POST | `/api/media/hotspot/refresh` | 触发聚合热榜抓取 |
| POST | `/api/media/hotspot/save` | 手动录入 / 常青新增 |
| POST | `/api/media/hotspot/score` | personaFit 评分（body: id） |
| POST | `/api/media/hotspot/adopt` | 采纳为文章选题（body: id） |
| GET | `/api/media/articles` | 文章列表 |
| POST | `/api/media/article/save` | 新建/更新（含平台版本） |
| POST | `/api/media/article/delete` | 删除 |
| POST | `/api/media/article/generate` | **SSE 流式生成**（body: id, platform?） |
| POST | `/api/media/article/approve` | 送审通过 |
| POST | `/api/media/asset/generate` | 生成封面（body: articleId, kind） |
| GET | `/api/media/asset/raw?id=` | 读图片文件流 |
| GET | `/api/media/plan?from=&to=` | 发布计划（周视图） |
| POST | `/api/media/plan/save` | 建/改计划 |
| POST | `/api/media/plan/approve` | 审核通过 / 单条跳过审核 |
| POST | `/api/media/plan/run` | 立即执行（body: id） |
| POST | `/api/media/publish/manual` | 人工发布后回填链接 |
| POST | `/api/media/publish/retry` | 重试降级项 |
| GET | `/api/media/review` | 复盘数据 |
| POST | `/api/media/review/sync` | 托管浏览器拉取平台数据 |
| POST | `/api/media/review/save` | 手动录入数据 |
| GET | `/api/media/stats` | 聚合统计 |

响应约定：成功 `{ ok: true, data }`；失败 `{ ok: false, code, message }`（code 见 §7）；SSE 端点除外。

---

## 5. LLM 调用规范（dsh 0.2.0-rc.2）

```ts
// llm.ts 核心骨架（签名按 d.ts 实测）
export async function* runLlm(ctx, { system, user }): AsyncIterable<string> {
  const stream = ctx.llm.stream({
    // provider: 'deepseek-official' | 'deepseek-account'（config 可配）
    // model / 温度等 GenerateOptions 字段以 dsh-llm d.ts 为准，开发期核对
    messages: [/* system + createUserMessage(ContentBlock[]) 工厂构造 */],
  })
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') yield chunk.delta
    // reasoning-delta 丢弃；usage 可记日志
    if (chunk.type === 'finish' && chunk.failure) throw new LlmRouteError(chunk.failure)
  }
}
```

Prompt 资产（集中在 `llm.ts`，全部中文语境、人设注入）：

| 用途 | 输入 | 输出约束 |
|------|------|---------|
| 文章生成 | 人设摘要 + 选题 + 平台 + 字数结构 + 统计一句话 | markdown 正文 |
| personaFit 评分 | 人设摘要 + 热点标题 | 严格 JSON `{score, reason}` |
| 配图 prompt | 标题 + 摘要 | SDXL 英文画面描述 |
| 平台改写 | 正文 + 目标平台规范 | 平台版本 md |

---

## 6. 配置项（zod Config）

```ts
export const Config = z.object({
  llm: z.object({
    provider: z.enum(['deepseek-official', 'deepseek-account']).default('deepseek-official'),
    model: z.string().optional(),
  }).default({}),
  review: z.object({
    requireApproval: z.boolean().default(true),     // 发布前审核总闸
  }).default({}),
  hotspot: z.object({
    personaFitThreshold: z.number().min(0).max(1).default(0.6),
    fetchers: z.array(z.object({ name: z.string(), url: z.string() })).default([]),
  }).default({}),
  publish: z.object({
    browserChannel: z.string().default('msedge'),   // 系统 Edge
    headless: z.boolean().default(false),           // 发布/扫码默认有头
    dailyLimitPerAccount: z.number().default(3),
    minGapMinutes: z.number().default(30),
    wechatDirectSend: z.boolean().default(false),   // 微信自动点群发（默认人工确认）
  }).default({}),
  imageGen: z.object({
    provider: z.enum(['siliconflow', 'template']).default('template'),
    baseUrl: z.string().default('https://api.siliconflow.cn/v1'),
    apiKey: z.string().optional(),                  // 用户注册 SiliconFlow 后填
    model: z.string().default('Kwai-Kolors/Kolors'),
  }).default({}),
})
```

---

## 7. 错误处理（稳定 code 路由）

`finish.failure.code` → UI 中文呈现（`llm.ts` 统一映射，业务错误复用同一信封）：

| code | UI 呈现 | 处置 |
|------|--------|------|
| `AUTH` / `MISSING_CREDENTIAL` | 「LLM 鉴权失败 / 未配置 Key」 | 引导去设置 |
| `QUOTA` | 「额度不足」 | 暂停生成 |
| `RATE_LIMIT` | 「限流，稍后重试」 | 自动退避重试 1 次 |
| `CONTEXT_WINDOW_EXCEEDED` | 「文章过长」 | 提示分段生成 |
| `TIMEOUT` / `ABORTED` / `STREAM_CLOSED` | 「生成中断」 | 保留已产出部分，可续写 |
| `EMPTY_RESPONSE` / `MALFORMED_RESPONSE` / `SERVER` | 「服务异常，草稿已保留」 | 人工重试 |
| `INVALID_REQUEST` | 「请求参数错误」（开发期问题） | 日志定位 |

发布线自有错误码：`LOGIN_EXPIRED`（停队列）、`DAILY_LIMIT`、`RISK_CONTROL`（转降级）、`DOM_CHANGED`（转降级）。

---

## 8. 里程碑与验收（7 步）

| # | 里程碑 | 内容 | 验收标准 |
|---|--------|------|---------|
| M1 | **骨架通**（✅ 2026-10-04） | 插件装载 + client 面板空壳 + health 路由 + domain 打开 | roster 出现 media；带 cookie `/api/media/health` 200（8 表 0 记录）；无 cookie 401；零记录时 unit 惰性不落盘（storage hub `$DSH_HOME/storages/`） |
| M2 | 文章线（代码 ✅ 2026-10-05；冒烟通过；真实 key 验收待补） | article CRUD + DeepSeek 流式生成（SSE）+ 错误码呈现 | 真实 key 生成 ≥800 字文章；断网/限流路径各演练一次且文案正确 |
| M3 | 运营线（代码 ✅ 2026-10-05；冒烟通过；真实 key 评分的「给理由」验收待补） | 人设 / 复盘(手动) / 热点+闸门 / 常青库 / 发布计划+审核闸 | 一条热点被评分并给理由；计划周视图可建可审可跳过 |
| M4 | 发布线 A（代码 ✅ 2026-10-05；冒烟通过；GUI 扫码/草稿验收留桌面） | Edge 托管底座 + 微信 adapter | 真实微信扫码一次后 checkLogin 永续；文章以草稿出现在公众号后台 |
| M5 | 发布线 B + 数据看板（代码 ✅ 2026-10-05；冒烟通过；真实登录验收留桌面） | 头条 + 知乎 adapter + 降级链全演练 + 复盘看板 | 三平台各成功一篇；故意改坏 selector 走通草稿包+粘贴引导；看板有图表 |
| M6 | 复盘线（代码 ✅ 2026-10-05；冒烟通过；真实登录验收留桌面） | review/sync 自动同步（adapter.fetchMetrics）+ 三平台数据抓取骨架 | 已发布文章自动抓阅读/点赞/评论；单篇失败不阻塞 |
| M7 | 后置 | 小红书/抖音（草稿导出优先）+ review 自动同步增强 | 按需 |

依赖关系：M2/M3 可并行；M4 是 M5/M6 的底座前提；M1→其余严格串行。

---

## 9. 接入清单（写代码时同步改的现有文件）

| # | 文件 | 改动 |
|---|------|------|
| 1 | `shell/plugins/media/**` | 新建（结构见 §1.1；package.json 照 `@slacker/novel`，exports 加 `./client`） |
| 2 | `shell/dsh-profile/slacker/package.json` | dependencies 增 `"@slacker/media": "file:./deps/slacker-media-<ver>.tgz"` |
| 3 | `shell/dsh-profile/slacker/cordis.patch.yml` | insert 增 `- { id: media, name: '@slacker/media' }` |
| 4 | `shell/scripts/pack-runtime.cjs` | L194 与 L339 两处 `['novel', 'ui-slacker']` → `['novel', 'ui-slacker', 'media']` |
| 5 | `shell/scripts/standalone-assets.cjs` | （仅当做独立 media.html 页时）copies 增 client bundle 行；纯 roster 面板则不需要 |
| 6 | vendor 声明 | `src/client/vendor.d.ts` 照 novel 的 stub 抄 |

dev 链路提醒：profile 依赖经 `pack-runtime.cjs` 打 tgz 装入；`lib/` 缺失会被 L339 检查挡下——先 `pnpm --filter @slacker/media bundle` 再打包。

---

## 10. 风险与对策

| 风险 | 对策 |
|------|------|
| 平台 DOM 改版 | selector 全部收敛为各 adapter 顶部常量表；失败自动落降级链，不阻塞用户 |
| 平台风控 | 日限额 + 随机间隔 + 登录失效即停；微信默认「草稿+人工群发」 |
| dsh 路由 path 参数能力未确认 | 首发全部扁平动词路由（§4）；核对 d.ts 后再美化 |
| SSE 经 connection 层的流式行为未验证 | M2 第一件事就是打通 generate SSE；不通则退化为分片轮询（生成任务表 + 前端 1s 拉 delta） |
| 无 SiliconFlow key | 模板兜底默认开，功能不因 key 缺失而不可用 |
| 沙箱 GUI 限制 | 开发期用 `node vendor/.../bin.js --profile slacker --no-open` 无头验证 dsh 侧；窗口留用户桌面验证 |
| 浏览器 profile 体积 | `media/browser/<accountId>/` 在 DSH_HOME 下，随数据目录整体可迁移 |

---

## 11. 待用户提供

1. SiliconFlow 注册 + API Key（M6 前给即可；期间用模板兜底）。
2. DeepSeek Key 已由 dsh 管理（`deepseek-official` 路由），确认额度可用。
3. 桌面跑一次 `pnpm shell` 确认壳窗口正常（沙箱内 WebView2 无法验证 GUI）。
