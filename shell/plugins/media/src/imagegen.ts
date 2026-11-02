/**
 * 生图适配器 —— 把「谁生成封面」从 assets.ts 解耦。
 *
 * 配置结构借鉴 dsh 生态里成熟生图插件：**多渠道并存**（每渠道 = 端点 + 凭据 + 模型列表），
 * 外加总开关与「允许 agent 自动配图」独立开关——用户手动点生成和 agent 自行决定要图
 * 是两件事，后者会花钱，必须显式授权。默认两个开关都关。
 *
 * 所有生效配置存在 domain global（壳每次启动会覆盖 profile 配置文件，
 * 写在配置文件里的 key/端点/模型都不持久）。
 * @module @slacker/media/imagegen
 */
import type { MediaDomain } from './domain.ts'

/**
 * 出图接口协议方言：
 * - `openai`：官方 / 硅基流动等，OpenAI Images 形态，分辨率字段 `image_size`。
 * - `dashscope`：阿里云百炼千问图像（DashScope 原生 multimodal-generation 形态）：
 *   请求体 `input.messages` + `parameters`，分辨率字段 `parameters.size`（星号分隔）。
 * - `modelscope`：魔搭 API-Inference（免费档），**异步任务**：提交只回 `task_id`，
 *   再带 `X-ModelScope-Task-Type` 轮询 `/v1/tasks/{id}` 取图。
 * - `cloudflare`：Cloudflare Workers AI（免费额度 1 万 Neurons/天），
 *   端点自带 model 段（`.../ai/run/@cf/...`），flux 回 base64、SDXL 回二进制。
 * - `pollinations`：Pollinations，零配置 GET 直链（匿名限速 45 秒 1 张）。
 */
export type ImageProtocol = 'openai' | 'dashscope' | 'modelscope' | 'cloudflare' | 'pollinations'

/**
 * 合法的协议方言全集。**新增方言只改这里**——路由层曾各自硬编码一份白名单，
 * 漏加就会「界面选得动、存进去被静默丢弃」，排查起来极费劲。
 */
export const IMAGE_PROTOCOLS: readonly ImageProtocol[] = ['openai', 'dashscope', 'modelscope', 'cloudflare', 'pollinations']

/** 一个生图渠道 = 一组端点 + 凭据 + 该服务下的模型列表。 */
export interface ImageChannel {
  /** 稳定 id，供 defaultChannelId 引用。 */
  id: string
  /** 人看的渠道名，如「硅基流动」。 */
  name: string
  /** API 端点，OpenAI 兼容格式。 */
  baseUrl: string
  /** 凭据，不回显。 */
  apiKey: string
  /** 该渠道下的模型：alias 是给人看的短名，id 是上游真实 id。 */
  models: { alias: string; id: string }[]
  /** 协议方言，决定请求体字段名。缺省 openai。 */
  protocol: ImageProtocol
}

/** 生效的生图配置（多渠道版）。 */
export interface ImageGenRuntime {
  /** 总开关：关掉后一律走 SVG 模板，不发任何外部请求。 */
  enabled: boolean
  /**
   * 「允许 agent 自动配图」独立于总开关——agent 出图花钱，必须显式授权。默认关闭。
   */
  allowAgent: boolean
  channels: ImageChannel[]
  /** 默认渠道 id；无效时由 resolveChannel 挑第一个可用渠道。 */
  defaultChannelId: string
}

/** 生图请求。 */
export interface ImageGenRequest {
  /** 文章标题（template 适配器直接排版它）。 */
  title: string
  /** 提示词（AI 渠道用）。 */
  prompt: string
  /** 输出尺寸（AI 渠道用）。 */
  size?: string
}

/** 生图结果：二进制或 SVG 文本 + 扩展名。 */
export interface ImageGenResult {
  data: Uint8Array | string
  ext: 'png' | 'jpg' | 'webp' | 'svg'
}

export interface ImageGenAdapter {
  readonly id: string
  readonly label: string
  /** 不接渠道（模板）或接渠道（AI）都可能；由 resolveImagePlan 决定。 */
  generate(req: ImageGenRequest, channel: ImageChannel | null): Promise<ImageGenResult>
}

/**
 * 取该渠道实际要调的模型 id：**列表里第一个填了 id 的**。
 *
 * 顺序即优先级——设置页可以把便宜的免费档置顶（`↑ 置顶`），同一渠道就能在
 * ¥0 / ¥0.1 / ¥0.18 之间切换而不用改代码。免费档打满时再置顶回付费档即可。
 */
export function pickModelId(channel: ImageChannel): string {
  return channel.models.find(m => m.id !== '')?.id ?? ''
}

/** 生图轮询的等待（毫秒）；抽出来便于单测与调参。 */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** 标题 hash 选色（确定性，同一文章每次生成同款封面）。 */
function paletteOf(title: string): [string, string] {
  const palettes: Array<[string, string]> = [
    ['#4f46e5', '#06b6d4'],
    ['#7c3aed', '#ec4899'],
    ['#ea580c', '#facc15'],
    ['#059669', '#3b82f6'],
    ['#2563eb', '#a78bfa'],
  ]
  let h = 0
  for (const ch of title) h = (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0
  return palettes[h % palettes.length]
}

function xmlEscape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 无生图 API 时的兜底封面：品牌渐变 + 标题排版（1200x675，webview 直接渲染）。 */
export function svgCover(title: string): string {
  const [c1, c2] = paletteOf(title)
  const chars = [...title]
  const lines: string[] = []
  for (let i = 0; i < chars.length && lines.length < 3; i += 14) {
    lines.push(chars.slice(i, i + 14).join(''))
  }
  if (lines.length === 3 && chars.length > 42) lines[2] = [...lines[2]].slice(0, 13).join('') + '…'
  const tspans = lines
    .map((l, i) => `<tspan x="90" dy="${i === 0 ? 0 : 78}">${xmlEscape(l)}</tspan>`)
    .join('')
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675">`,
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">`,
    `<stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/>`,
    `</linearGradient></defs>`,
    `<rect width="1200" height="675" fill="url(#g)"/>`,
    `<circle cx="1050" cy="90" r="220" fill="rgba(255,255,255,0.10)"/>`,
    `<circle cx="120" cy="620" r="160" fill="rgba(255,255,255,0.08)"/>`,
    `<text x="90" y="310" font-family="'PingFang SC','Microsoft YaHei',sans-serif" font-size="56" font-weight="700" fill="#ffffff">${tspans}</text>`,
    `<text x="90" y="606" font-family="sans-serif" font-size="22" letter-spacing="4" fill="rgba(255,255,255,0.7)">MEDIA STUDIO</text>`,
    `</svg>`,
  ].join('\n')
}

/** 模板适配器：本地 SVG，无需任何凭据，永远可用。 */
export const templateAdapter: ImageGenAdapter = {
  id: 'template',
  label: 'SVG 模板封面',
  async generate(req) {
    return { data: svgCover(req.title), ext: 'svg' }
  },
}

/**
 * OpenAI 兼容的 images API（硅基流动 / 百炼 / OpenAI 官方 … 都属这一类）：
 * 生成 → 下载为字节（远程 URL 是临时的，必须落盘）。
 */
export const openaiCompatibleAdapter: ImageGenAdapter = {
  id: 'openai',
  label: 'OpenAI 兼容生图接口',
  async generate(req, channel) {
    if (!channel) throw new Error('没有可用渠道')
    const model = pickModelId(channel)
    if (!model) throw new Error(`渠道「${channel.name}」没有可用的模型 id`)
    const res = await fetch(`${channel.baseUrl.replace(/\/$/, '')}/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${channel.apiKey}` },
      body: JSON.stringify({ model, prompt: req.prompt, image_size: req.size ?? '1024x1024', n: 1 }),
    })
    if (!res.ok) throw new Error(`生图接口 HTTP ${res.status}：${(await res.text()).slice(0, 200)}`)
    const data = await res.json() as { data?: Array<{ url?: string; b64_json?: string }>; images?: Array<{ url?: string; b64_json?: string }> }
    const item = data.data?.[0] ?? data.images?.[0]
    if (item?.b64_json) return { data: new Uint8Array(Buffer.from(item.b64_json, 'base64')), ext: 'png' }
    if (!item?.url) throw new Error('生图接口响应中没有图片')
    const imgRes = await fetch(item.url)
    if (!imgRes.ok) throw new Error(`图片下载 HTTP ${imgRes.status}`)
    return { data: new Uint8Array(await imgRes.arrayBuffer()), ext: 'png' }
  },
}

/**
 * 把渠道配的 baseUrl 折算成 **DashScope 原生 API 根**（形如 `.../api/v1`）。
 *
 * 千问图像的 OpenAI 兼容入口只在业务空间专属域名上提供（`{WorkspaceId}.<region>.maas.aliyuncs.com`），
 * 公共域名 `dashscope.aliyuncs.com` 上的 `/compatible-mode/v1/images/generations` 已下线（实测 404 空响应）；
 * 而原生入口 `.../services/aigc/multimodal-generation/generation` 在公共域名上仍在服务（实测 401 =
 * 路由存在，只是缺 Key），且**不需要** 业务空间 ID。故走原生协议，存量渠道配的
 * `/compatible-mode/v1` 在这里自动折算，用户无需重配。
 */
export function dashscopeNativeBase(baseUrl: string): string {
  return baseUrl
    .replace(/\/+$/, '')
    .replace(/\/compatible-mode\/v1$/, '/api/v1')
}

/**
 * 阿里云百炼（DashScope）原生协议的千问图像接口。
 *
 * 与 {@link openaiCompatibleAdapter} 不同，不是 OpenAI Images 形态：请求体是
 * `{ model, input: { messages: [{ role, content: [{ text }] }] }, parameters }`，
 * 分辨率字段 `parameters.size` 用星号（`1024*1024`，OpenAI 兼容态才用字母 `x`）；
 * 响应取 `output.choices[0].message.content[].image`，同样是 24 小时有效的临时 URL，必须落盘。
 */
export const dashscopeAdapter: ImageGenAdapter = {
  id: 'dashscope',
  label: '阿里云百炼 DashScope（千问图像）',
  async generate(req, channel) {
    if (!channel) throw new Error('没有可用渠道')
    const model = pickModelId(channel)
    if (!model) throw new Error(`渠道「${channel.name}」没有可用的模型 id`)
    const base = dashscopeNativeBase(channel.baseUrl)
    if (base === '') throw new Error(`渠道「${channel.name}」没有配置端点`)
    const parameters: Record<string, unknown> = { n: 1, prompt_extend: true }
    // 不传 size 时百炼按 **2048x2048** 出图：实测 12.3s，而 1024x1024 只要 4.7s
    // （按张计费，单价不随分辨率变），配图用 2K 纯属白等 2.6 倍时间、多存 4 倍像素。
    parameters.size = (req.size ?? '1024x1024').replace('x', '*')
    const res = await fetch(`${base}/services/aigc/multimodal-generation/generation`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${channel.apiKey}` },
      body: JSON.stringify({
        model,
        input: { messages: [{ role: 'user', content: [{ text: req.prompt }] }] },
        parameters,
      }),
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`生图接口 HTTP ${res.status}：${text.slice(0, 300)}`)
    let data: {
      code?: string
      message?: string
      output?: { choices?: Array<{ message?: { content?: Array<{ image?: string }> } }> }
    }
    try {
      data = JSON.parse(text) as typeof data
    } catch {
      throw new Error(`生图接口响应不是 JSON：${text.slice(0, 200)}`)
    }
    if (data.code) throw new Error(`生图接口错误 ${data.code}：${data.message ?? ''}`)
    const url = data.output?.choices?.[0]?.message?.content?.find(c => c.image)?.image
    if (!url) throw new Error(`生图接口响应中没有图片：${text.slice(0, 300)}`)
    const imgRes = await fetch(url)
    if (!imgRes.ok) throw new Error(`图片下载 HTTP ${imgRes.status}`)
    return { data: new Uint8Array(await imgRes.arrayBuffer()), ext: 'png' }
  },
}

/** 按图片头判扩展名（免费渠道常回 jpeg，硬写 png 会让落盘扩展名与内容不符）。 */
function sniffImageExt(bytes: Uint8Array): 'png' | 'jpg' | 'webp' {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpg'
  if (bytes[8] === 0x57 && bytes[9] === 0x45) return 'webp'
  return 'png'
}

/** 下载远程图并落成字节（远程 URL 都是临时的，必须立刻取回）。 */
async function downloadImage(url: string): Promise<ImageGenResult> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`图片下载 HTTP ${res.status}`)
  const bytes = new Uint8Array(await res.arrayBuffer())
  return { data: bytes, ext: sniffImageExt(bytes) }
}

/** 宽容解析 JSON：非 JSON 时报错文案带原文，便于判断是不是被网关拦了。 */
function parseJson<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error(`${what}响应不是 JSON：${text.slice(0, 200)}`)
  }
}

/**
 * 魔搭 ModelScope API-Inference —— **免费档**（按魔粒计，主流模型 1 魔粒/次，
 * 每天约 250 张）。
 *
 * 两个头缺一不可，否则会拿到「回执成功、永远没有图」的结果：
 * 1. 提交时必须带 `X-ModelScope-Async-Mode: true`——它是异步任务队列，不是同步出图；
 * 2. 轮询时必须带 `X-ModelScope-Task-Type: image_generation`——缺了报 `task not found`。
 *
 * 门槛与限制：需魔搭账号实名 + 绑定阿里云账号（合规要求）；**免费额度仅限非商业用途**，
 * 有收益的账号走这条要自己评估；有并发上限，批量时会被排队。
 */
export const modelscopeAdapter: ImageGenAdapter = {
  id: 'modelscope',
  label: '魔搭 ModelScope（免费档，异步任务）',
  async generate(req, channel) {
    if (!channel) throw new Error('没有可用渠道')
    const model = pickModelId(channel)
    if (!model) throw new Error(`渠道「${channel.name}」没有可用的模型 id`)
    const base = channel.baseUrl.replace(/\/$/, '')
    const auth = { authorization: `Bearer ${channel.apiKey}` }
    const submit = await fetch(`${base}/v1/images/generations`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', 'X-ModelScope-Async-Mode': 'true' },
      body: JSON.stringify({ model, prompt: req.prompt, size: req.size ?? '1024x1024' }),
    })
    const submitText = await submit.text()
    if (!submit.ok) throw new Error(`生图提交 HTTP ${submit.status}：${submitText.slice(0, 200)}`)
    const taskId = parseJson<{ task_id?: string }>(submitText, '生图提交').task_id ?? ''
    if (taskId === '') throw new Error(`生图提交没有返回 task_id：${submitText.slice(0, 200)}`)
    // 云端 GPU 排队 + 出图，实测十几秒到一分钟；上限 3 分钟，超时按失败回落模板图。
    for (let i = 0; i < 60; i += 1) {
      await sleep(3000)
      const poll = await fetch(`${base}/v1/tasks/${taskId}`, {
        headers: { ...auth, 'X-ModelScope-Task-Type': 'image_generation' },
      })
      const pollText = await poll.text()
      if (!poll.ok) throw new Error(`生图轮询 HTTP ${poll.status}：${pollText.slice(0, 200)}`)
      const state = parseJson<{ task_status?: string; output_images?: string[]; errors?: unknown }>(pollText, '生图轮询')
      if (state.task_status === 'FAILED') {
        throw new Error(`生图任务失败：${JSON.stringify(state.errors ?? state).slice(0, 200)}`)
      }
      const url = state.output_images?.[0]
      if (state.task_status === 'SUCCEED' && url) return downloadImage(url)
    }
    throw new Error('生图任务超时（3 分钟未出图）')
  },
}

/**
 * Cloudflare Workers AI —— 免费额度 10000 Neurons/天（flux-1-schnell 4 步
 * 约 173 张/天），**Apache 2.0 可商用**，但要能访问 Cloudflare。
 *
 * 端点自带模型段：baseUrl 配到 `.../accounts/<ACCOUNT_ID>/ai/run`，
 * 模型 id 直接写 `@cf/black-forest-labs/flux-1-schnell`（含斜杠，拼接时不转义）。
 * 步数按 Neurons 计费，4 步足够出封面，别调高。
 */
// Cloudflare Workers AI：10,000 Neurons/天免费（UTC 0 点重置），flux-1-schnell
// 约 43–58 Neurons/张 ≈ 170–230 张/天，**不需要绑卡**，Apache 2.0 可商用。
//
// 两个必须知道的行为：
// 1. 不同模型**响应体格式不同** —— flux 回 `{"result":{"image":"<base64>"}}`，
//    SDXL 直接回流图像二进制；只判 JSON 会让 SDXL 一律失败。
// 2. 免费额度耗尽回 HTTP 429 / `neurons exhausted`，内容被 NSFW 过滤回错误码 3030。
export const cloudflareAdapter: ImageGenAdapter = {
  id: 'cloudflare',
  label: 'Cloudflare Workers AI（免费额度）',
  async generate(req, channel) {
    if (!channel) throw new Error('没有可用渠道')
    const model = pickModelId(channel)
    if (!model) throw new Error(`渠道「${channel.name}」没有可用的模型 id`)
    const base = channel.baseUrl.replace(/\/$/, '')
    // 预设里的 <ACCOUNT_ID> 忘了替换时，上游只回 7003「对象标识无效」，很难懂。
    if (/[<{](account[_-]?id|账号\s*id)[>}]/i.test(base)) {
      throw new Error(
        '端点里的 <ACCOUNT_ID> 还没换成账号 ID：'
        + '登录 dash.cloudflare.com → Workers & Pages → 右侧「账户 ID」复制，'
        + '端点应形如 https://api.cloudflare.com/client/v4/accounts/abcdef.../ai/run',
      )
    }
    // 模型 id 漏写 @cf/ 前缀时补上（用户手抄容易漏）。
    const modelPath = model.startsWith('@') ? model : `@cf/${model}`
    const isSdxl = /stable-diffusion|sdxl/i.test(modelPath)
    const body: Record<string, unknown> = { prompt: req.prompt }
    if (!isSdxl) body.steps = 4 // SDXL 不接受 steps

    const res = await fetch(`${base}/${modelPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${channel.apiKey}` },
      body: JSON.stringify(body),
    })
    const ctype = res.headers.get('content-type') ?? ''
    if (res.ok && !ctype.includes('json')) {
      const bytes = new Uint8Array(await res.arrayBuffer())
      if (bytes.length === 0) throw new Error('生图接口返回了空图片')
      return { data: bytes, ext: sniffImageExt(bytes) }
    }
    const text = await res.text()
    if (!res.ok) {
      const hint = /3030/.test(text)
        ? '（内容被 Cloudflare 内容安全过滤拦下，换个提示词）'
        : /7003|7500|10000/.test(text)
          ? '（账号 ID 不对，或 Token 没勾 Workers AI 权限）'
          : res.status === 429
            ? '（当日免费 Neurons 已用完，UTC 0 点重置；可置顶回付费档）'
            : ''
      throw new Error(`生图接口 HTTP ${res.status}${hint}：${text.slice(0, 200)}`)
    }
    const data = parseJson<{ result?: { image?: string } }>(text, '生图接口')
    const b64 = data.result?.image
    if (!b64) throw new Error(`生图接口响应中没有图片：${text.slice(0, 200)}`)
    const bytes = new Uint8Array(Buffer.from(b64, 'base64'))
    return { data: bytes, ext: sniffImageExt(bytes) }
  },
}

/**
 * Pollinations —— **零配置**免费（不用注册、不用 key，GET 直链出图）。
 *
 * 代价是严格的匿名限速：**每 IP 每 45 秒 1 张**，超了回 HTTP 402 `FREE_LIMIT`。
 * 因此只适合「偶尔补一张」，不要用在一篇多图的批量配图主链路上。
 */
export const pollinationsAdapter: ImageGenAdapter = {
  id: 'pollinations',
  label: 'Pollinations（零配置·限速 45s/张）',
  async generate(req, channel) {
    const base = (channel?.baseUrl || 'https://image.pollinations.ai').replace(/\/$/, '')
    const model = channel ? pickModelId(channel) || 'flux' : 'flux'
    const [w, h] = (req.size ?? '1024x1024').split(/[x*×]/i).map(n => Number.parseInt(n, 10))
    const qs = new URLSearchParams({
      width: String(Number.isFinite(w) ? w : 1024),
      height: String(Number.isFinite(h) ? h : 1024),
      model,
      nologo: 'true',
    })
    const res = await fetch(`${base}/prompt/${encodeURIComponent(req.prompt)}?${qs}`)
    if (res.status === 402) {
      throw new Error('Pollinations 免费额度触发限速（每 IP 45 秒 1 张），稍后重试或换渠道')
    }
    const ctype = res.headers.get('content-type') ?? ''
    if (!res.ok || !ctype.startsWith('image/')) {
      const text = await res.text()
      throw new Error(`生图接口 HTTP ${res.status}：${text.slice(0, 200)}`)
    }
    const bytes = new Uint8Array(await res.arrayBuffer())
    return { data: bytes, ext: sniffImageExt(bytes) }
  },
}

/** 按协议方言挑适配器。 */
export function adapterForProtocol(protocol: ImageProtocol): ImageGenAdapter {
  if (protocol === 'dashscope') return dashscopeAdapter
  if (protocol === 'modelscope') return modelscopeAdapter
  if (protocol === 'cloudflare') return cloudflareAdapter
  if (protocol === 'pollinations') return pollinationsAdapter
  return openaiCompatibleAdapter
}

/** 预设渠道：设置页「一键添加」用，省掉手抄端点和模型 id。 */
export interface ImagePreset {
  id: string
  /** 按钮文案。 */
  label: string
  /** 预填的渠道名。 */
  name: string
  protocol: ImageProtocol
  baseUrl: string
  models: { alias: string; id: string }[]
}

/** 内置渠道预设（端点 + 该服务下的图像模型；价格写在短名里，选模型时就能看见钱）。 */
export const IMAGE_PRESETS: ImagePreset[] = [
  {
    id: 'cloudflare',
    label: 'Cloudflare · 免费额度（推荐）',
    name: 'Cloudflare Workers AI',
    protocol: 'cloudflare',
    // 把 <ACCOUNT_ID> 换成账号 ID：dash.cloudflare.com → Workers & Pages → 右侧「账户 ID」。
    // apiToken 用「Workers AI」模板创建的 Token（需勾 Workers AI 权限）。
    baseUrl: 'https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/run',
    models: [
      { alias: 'FLUX.1 schnell（约 230 张/天）', id: '@cf/black-forest-labs/flux-1-schnell' },
      { alias: 'SDXL（约 170 张/天）', id: '@cf/stabilityai/stable-diffusion-xl-base-1.0' },
      { alias: 'FLUX.2 klein 4b（约 79 张/天）', id: '@cf/black-forest-labs/flux-2-klein-4b' },
    ],
  },
  {
    id: 'pollinations',
    label: 'Pollinations · 零配置（限速 45s/张）',
    name: 'Pollinations',
    protocol: 'pollinations',
    // 不用注册、不用 token：apiKey 随便填一个非空值即可（渠道要求非空才可用）。
    // 匿名限速「每 IP 45 秒 1 张」，只适合偶尔补图，别放在批量配图主链路上。
    baseUrl: 'https://image.pollinations.ai',
    models: [{ alias: 'flux（免费·限速）', id: 'flux' }],
  },
  {
    id: 'dashscope',
    label: '阿里云百炼 · 千问图像',
    name: '阿里云百炼',
    protocol: 'dashscope',
    // 公共域名（无需业务空间 ID）。若已迁到业务空间专属域名，把 baseUrl 换成
    // `https://<业务空间ID>.<地域>.maas.aliyuncs.com/api/v1` 即可（compatible-mode 会自动折算）。
    // 模型按「便宜在前」排：出图取列表里第一个填了 id 的，置顶哪个就用哪个。
    baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    models: [
      { alias: '千问图像 2.1 Turbo ¥0.1', id: 'qwen-image-2.1-turbo' },
      { alias: '万相 2.2 T2I Flash ¥0.14', id: 'wan2.2-t2i-flash' },
      { alias: '千问图像 3.0 ¥0.18', id: 'qwen-image-3.0' },
      { alias: '千问图像 2.1 Pro ¥0.25', id: 'qwen-image-2.1-pro' },
      { alias: '千问图像 3.0 Pro ¥0.25', id: 'qwen-image-3.0-pro' },
    ],
  },
  {
    id: 'modelscope',
    label: '魔搭 · 免费档（易被风控）',
    name: '魔搭 ModelScope',
    protocol: 'modelscope',
    // API-Inference 根；token 在 modelscope.cn/my/myaccesstoken 取（ms- 开头）。
    // 注意：需实名 + 绑阿里云账号；额度仅限非商业用途；账号有被平台拉黑的风险（实测已遇到）。
    baseUrl: 'https://api-inference.modelscope.cn',
    models: [
      { alias: 'Qwen-Image 2.1（免费）', id: 'Qwen/Qwen-Image-2.1' },
      { alias: 'Qwen-Image（免费）', id: 'Qwen/Qwen-Image' },
    ],
  },
  {
    id: 'siliconflow',
    label: '硅基流动',
    name: '硅基流动',
    protocol: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
    models: [{ alias: 'Kolors（低价档）', id: 'Kwai-Kolors/Kolors' }],
  },
]

/** 渠道是否真能出图（端点 + Key + 至少一个模型）。 */
export function channelReady(c: ImageChannel): boolean {
  // pollinations 是匿名直链，本来就没有 key；硬要 key 会逼用户随便填个假值。
  const needKey = c.protocol !== 'pollinations'
  return c.baseUrl !== '' && (!needKey || c.apiKey !== '') && c.models.some(m => m.id !== '')
}

/** 把存储里的任意值收敛成已知方言（未知值一律当 openai，不炸老数据）。 */
export function normalizeProtocol(raw: unknown): ImageProtocol {
  return IMAGE_PROTOCOLS.includes(raw as ImageProtocol) ? raw as ImageProtocol : 'openai'
}

/** 挑出要用的渠道：有凭据、有模型、且（若指定）命中默认渠道。 */
export function resolveChannel(rt: ImageGenRuntime): ImageChannel | null {
  const usable = rt.channels.filter(channelReady)
  if (usable.length === 0) return null
  return usable.find(c => c.id === rt.defaultChannelId) ?? usable[0]
}

/** 从 domain global 读多渠道配置；老数据（旧四项）自动折成一个渠道。 */
export function imageGenRuntime(domain: MediaDomain): ImageGenRuntime {
  const g = domain.global.get() as Record<string, unknown>
  const bool = (key: string): boolean => g[key] === true
  const raw = g['imageGen:channels']
  let channels: ImageChannel[] = Array.isArray(raw)
    ? (raw as Record<string, unknown>[]).map((c, i) => ({
        id: typeof c.id === 'string' && c.id !== '' ? c.id : `ch${i + 1}`,
        name: typeof c.name === 'string' && c.name !== '' ? c.name : `渠道 ${i + 1}`,
        baseUrl: typeof c.baseUrl === 'string' ? c.baseUrl : '',
        apiKey: typeof c.apiKey === 'string' ? c.apiKey : '',
        models: Array.isArray(c.models)
          ? (c.models as Record<string, unknown>[])
              .map(m => ({ alias: typeof m?.alias === 'string' ? m.alias : '', id: typeof m?.id === 'string' ? m.id : '' }))
              .filter(m => m.alias !== '' || m.id !== '')
          : [],
        // 存量渠道没写 protocol，按 openai 方言处理（老行为不变）
        protocol: normalizeProtocol(c.protocol),
      }))
    : []
  // 老数据（单组 provider/baseUrl/apiKey/model）折成一个渠道，别让用户重配。
  // 只有「还没迁到 channels」的存量数据才享受「配过 Key 就默认开着」，新界面一律默认关。
  let migrated = false
  if (channels.length === 0) {
    const legacyBase = typeof g['imageGen:baseUrl'] === 'string' ? g['imageGen:baseUrl'] as string : ''
    const legacyModel = typeof g['imageGen:model'] === 'string' ? g['imageGen:model'] as string : ''
    if (raw === undefined && (legacyBase !== '' || legacyModel !== '')) {
      channels = [{
        id: 'default',
        name: '旧配置',
        baseUrl: legacyBase,
        apiKey: typeof g['imageGen:apiKey'] === 'string' ? g['imageGen:apiKey'] as string : '',
        models: legacyModel === '' ? [] : [{ alias: legacyModel, id: legacyModel }],
        protocol: 'openai' as const,
      }]
      migrated = true
    }
  }
  const dflt = typeof g['imageGen:defaultChannelId'] === 'string' ? g['imageGen:defaultChannelId'] : ''
  return {
    enabled: typeof g['imageGen:enabled'] === 'boolean' ? g['imageGen:enabled'] === true : (migrated && channels.some(channelReady)),
    allowAgent: bool('imageGen:allowAgent'),
    channels,
    defaultChannelId: channels.some(c => c.id === dflt) ? dflt : (channels[0]?.id ?? ''),
  }
}

/** 出图计划：走哪个适配器、走哪个渠道、被什么挡住。永不缺适配器——最差是模板。 */
export interface ImagePlan {
  adapter: ImageGenAdapter
  channel: ImageChannel | null
  /** 非 null 时表示真实出图被挡（只影响 AI 渠道，模板照常可用）。 */
  blocked: string | null
}

/**
 * 解析出图计划。
 * @param forAgent true = agent 自动配图路径，额外要求「允许 agent 自动配图」已开。
 */
export function resolveImagePlan(domain: MediaDomain, opts: { forAgent?: boolean } = {}): ImagePlan {
  const rt = imageGenRuntime(domain)
  if (!rt.enabled) return { adapter: templateAdapter, channel: null, blocked: '生图总开关已关闭，出图走 SVG 模板' }
  if (opts.forAgent && !rt.allowAgent) {
    return { adapter: templateAdapter, channel: null, blocked: '未授权 agent 自动配图（设置页需勾选「允许 agent 自动配图」），出图走 SVG 模板' }
  }
  const ch = resolveChannel(rt)
  if (!ch) return { adapter: templateAdapter, channel: null, blocked: '没有可用渠道（需要端点 + Key + 至少一个模型），出图走 SVG 模板' }
  return { adapter: adapterForProtocol(ch.protocol), channel: ch, blocked: null }
}

/** 供设置页展示：开关、渠道统计、生效渠道、不可用原因（不泄露 key 本体）。 */
export function imageAdapterStatus(domain: MediaDomain): {
  enabled: boolean
  allowAgent: boolean
  defaultChannelId: string
  /** 已配置渠道数 / 其中真能出图的数。 */
  channelCount: number
  readyCount: number
  /** 生效渠道名；走模板兜底时为 null。 */
  activeChannel: string | null
  activeModel: string | null
  blockedReason: string | null
} {
  const rt = imageGenRuntime(domain)
  const plan = resolveImagePlan(domain)
  const ch = plan.channel
  return {
    enabled: rt.enabled,
    allowAgent: rt.allowAgent,
    defaultChannelId: rt.defaultChannelId,
    channelCount: rt.channels.length,
    readyCount: rt.channels.filter(channelReady).length,
    activeChannel: ch ? ch.name : null,
    activeModel: ch ? (ch.models.find(m => m.id !== '')?.alias || ch.models.find(m => m.id !== '')?.id || null) : null,
    blockedReason: plan.blocked,
  }
}