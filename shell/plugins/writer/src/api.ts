/**
 * /api/writer/* route table — registered on the shared /api channel through
 * `ctx.connection.fetch.register`. Routes match the FULL request pathname
 * (verified against the harness: `fetchRoutes.get(url.pathname)`), so paths
 * here include the `/api` prefix. The matcher is exact-pathname only →
 * 「路径参数」一律用 query/body 传（如 /chapter?bookId=&no=）。
 *
 * 错误契约（plan §6/§8，fail-closed）：业务错误一律 {ok:false, code, message}；
 * JSON 路由里 LLM 失败但需保留会话句柄时走 {ok:true, data:{fail, ...}}。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import {
  chapterId,
  type WriterDomain,
} from './domain.ts'
import type { WriterConfig } from './config.ts'
import type { ModelRef } from './config.ts'
import {
  DEFAULT_STYLE_CARD,
  buildChapterPrompts,
  buildChapterSummaryPrompts,
  buildCompressSummaryPrompts,
  buildFinalizePrompts,
  buildInspectPrompts,
  buildMemoryRefreshPrompts,
  buildMoreBeatsPrompts,
  buildNewVolumePrompts,
  buildReviewPrompts,
  buildRewritePrompts,
  buildWizardPrompts,
  parseArchetypeId,
  parseBeatsProposal,
  parseChapterSummary,
  parseCompressSummary,
  parseFinalizeExtract,
  parseInspectResult,
  parseMemoryRefreshResult,
  parseReviewResult,
  parseRewriteText,
  parseWizardProposal,
  resolveLlmError,
  stripHookMark,
  type BeatsProposal,
  type InspectIssue,
  type LlmErrorInfo,
  type WizardProposal,
} from './llm.ts'
import {
  GLOBAL_SUMMARY_FINAL_CHARS,
  GLOBAL_SUMMARY_STAGE_CHARS,
  SUMMARY_BATCH_MAX,
  clipChapterContent,
  pickSummaryTargets,
  planGlobalBatches,
  summarizeGap,
  type BackfillRow,
} from './backfill.ts'
import { GRADE_POLICIES, GRADE_RANK, analyzeChapter, countWords, goldenRuleFor, type QualityGrade, type QualityIssue } from './quality.ts'
import {
  INSPECT_REPORT_KEY,
  INSPECT_RETRY,
  INSPECT_SEGMENT_CHARS,
  compactInspectReport,
  hashText,
  inspectStaleness,
  limitInspectReport,
  mergeInspectIssues,
  outlineSignature,
  pickStaleForeshadows,
  splitInspectSegments,
  type InspectChapterRec,
  type InspectReportRec,
  type InspectSkipped,
  type InspectStaleInfo,
} from './inspect.ts'
import { buildChapterContext, buildReviewContext, type ContextBeat, type ContextForeshadow, type ContextSetting } from './context.ts'
import { pickOpenForeshadows } from './ledger.ts'
import { archetypeSummaries, resolveArchetype } from './style.ts'
import { checkQuota, findLatestLog, findSuccessLog, idempotencyKey, quotaUsage } from './quota.ts'
import { browserPool } from './platforms/browser.ts'
import {
  PublishError,
  browserOpts,
  createArticle,
  fetchBookList,
  fetchChapterList,
  fetchVolumes,
  gotoWriterHome,
  isLoginExpired,
  probeLogin,
  publishArticle,
} from './platforms/fanqie.ts'
import { LoginCancelled, LoginTimeout, runLoginFlow } from './platforms/login.ts'

// ------------------------------------------------------------------
// dsh sessionController 最小结构面（复刻 media；运行时注入，不引入类型依赖）
// ------------------------------------------------------------------

interface WriterSessionController {
  create(request: { sessionId?: string; agentPreset?: string }): Promise<{ sessionId: string }>
  rename(request: { sessionId: string; title: string }): Promise<{ title: string }>
  /** 会话级模型选择（plan ③；dsh 真实服务提供，缺失时软降级为默认模型）。 */
  selectModel?(request: { sessionId: string; provider: string; model: string; reasoningEffort?: string }): Promise<{ selected: unknown }>
  prompt(
    request: {
      requestId: string
      sessionId: string
      mode: 'queue' | 'steer'
      content: ReadonlyArray<{ type: 'text'; text: string }>
    },
    signal: AbortSignal,
  ): Promise<{ accepted: true }>
  follow(
    request: { address: { kind: 'session'; sessionId: string } },
    signal: AbortSignal,
  ): AsyncIterable<{
    type: string
    event?: { type: string; time?: unknown; data: unknown }
    records?: ReadonlyArray<{ type: string; event?: { type: string; time?: unknown; data: unknown } }>
  }>
}

/** 从 assistant/message 事件 data 提取正文（content 里 type=text 的块拼接）。 */
function assistantTextFromEvent(data: unknown): string {
  const content = (data as { message?: { content?: ReadonlyArray<{ type?: string; text?: string }> } }).message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter(b => b?.type === 'text' && typeof b.text === 'string')
    .map(b => b.text as string)
    .join('')
}

/** turn/end reason → 错误信息；completed/max-tokens 视为正常完成。 */
function turnEndFailure(reason: unknown): LlmErrorInfo | undefined {
  const r = reason as { kind?: string; error?: { code?: string; message?: string } } | undefined
  if (!r?.kind || r.kind === 'completed' || r.kind === 'max-tokens') return undefined
  if (r.kind === 'error' && r.error) {
    const info = resolveLlmError(r.error.code ?? 'SERVER')
    return { ...info, zh: r.error.message ? `${info.zh}：${r.error.message}` : info.zh }
  }
  if (r.kind === 'aborted') return resolveLlmError('ABORTED')
  if (r.kind === 'blocked') {
    return { code: 'BLOCKED', zh: '会话回合被阻塞', action: '可能在等待确认，请到 dsh 会话里处理后重试' }
  }
  return { code: 'SERVER', zh: `会话回合异常结束（${r.kind}）`, action: '请到 dsh 会话查看详情' }
}

/** follow 断线重连参数：退避间隔与总等待窗（超窗才放弃，正常回合几十秒内完成）。 */
const FOLLOW_RECONNECT_DELAY_MS = 600
const FOLLOW_RECONNECT_WINDOW_MS = 5 * 60_000

/** follow 帧里 event 自带的持久化时间戳（快照重放与直播都是完整事件记录）。 */
function eventTime(ev: { time?: unknown }): number | null {
  return typeof ev.time === 'number' && Number.isFinite(ev.time) ? ev.time : null
}

/** 可被 abort 提前唤醒的 sleep（唤醒后由调用方自行检查 signal）。 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(done, ms)
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done)
  })
}

/** 任务分类（plan ③）：正文/审稿/辅助各自可配模型。 */
type LlmTask = 'write' | 'review' | 'utility'

/** global KV 键：模型分工（优先于插件 config）。 */
const LLM_MODELS_KEY = 'writer:llmModels'

/** 宽松解析模型引用（provider/model 必须非空，其余可缺）。 */
function asModelRef(v: unknown): ModelRef | undefined {
  if (!v || typeof v !== 'object') return undefined
  const rec = v as Record<string, unknown>
  const provider = typeof rec['provider'] === 'string' ? rec['provider'].trim() : ''
  const model = typeof rec['model'] === 'string' ? rec['model'].trim() : ''
  if (!provider || !model) return undefined
  const effort = typeof rec['reasoningEffort'] === 'string' && rec['reasoningEffort'].trim() ? rec['reasoningEffort'].trim() : undefined
  return { provider, model, reasoningEffort: effort }
}

/** 当前模型分工：global KV 覆盖 > 插件 config > 未配置（沿用默认模型）。 */
function modelConfigOf(domain: WriterDomain, config: WriterConfig): Record<LlmTask, ModelRef | undefined> {
  const raw = (domain.global.get() as Record<string, unknown>)[LLM_MODELS_KEY]
  const store = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  return {
    write: asModelRef(store['write']) ?? asModelRef(config.llm.write),
    review: asModelRef(store['review']) ?? asModelRef(config.llm.review),
    utility: asModelRef(store['utility']) ?? asModelRef(config.llm.utility),
  }
}

function resolveModelRef(task: LlmTask, domain: WriterDomain, config: WriterConfig): ModelRef | undefined {
  return modelConfigOf(domain, config)[task]
}

function modelLabel(ref: ModelRef | undefined): string | undefined {
  return ref ? `${ref.provider}/${ref.model}` : undefined
}

/** host 的模型目录服务（可选依赖）。 */
interface LlmCatalogService {
  listProviders?(): { id: string; name?: string }[]
  listModels?(provider: string): Promise<{ id: string; name?: string }[]>
}

/**
 * 取 ctx.llm。插件 inject 未声明 llm，host 代理取属性会直接抛错，
 * 整个路由随之 500（模型设置页因此打不开），所以必须兜住。
 */
function llmServiceOf(ctx: unknown): LlmCatalogService | undefined {
  try {
    const svc = (ctx as { llm?: LlmCatalogService }).llm
    return svc ?? undefined
  } catch {
    return undefined
  }
}

/**
 * 会话派工（SSE 版）：建/续会话 → prompt → follow 循环。
 * 每个 assistant/message 事件发一帧 {type:'text', text:整段全文}（替换式；
 * dsh 的 message 事件本身不是增量），turn/end（本轮）结束循环。
 * 本轮判定：事件时间晚于本轮 prompt 受理时刻（快照重放的历史回合不采纳，
 * 兼容 baseline 口径）。follow 流可能被会话控制器的 history effect 卸载时
 * 静默关闭（generator 正常 done、无异常无 abort），而回合仍在会话里继续跑——
 * 因此只要还没见到本轮 turn/end 就退避重连 follow，快照重放会补发错过的
 * 正文帧并推进到本轮 turn/end；超过总等待窗才放弃。
 */
async function runSessionSse(
  ctrl: WriterSessionController,
  send: (data: object) => void,
  opts: {
    title: string
    prompt: string
    signal: AbortSignal
    sessionId?: string
    baseline?: number
    /** 任务分类与目标模型（未配置则沿用默认）。 */
    task?: LlmTask
    selection?: ModelRef
  },
): Promise<{ text: string; failure?: LlmErrorInfo; sessionId: string | null; baseline: number; model?: string }> {
  const base = opts.baseline ?? 0
  let sessionId = opts.sessionId ?? null
  let accepted = false
  let text = ''
  let failure: LlmErrorInfo | undefined
  let model: string | undefined
  try {
    if (sessionId === null) {
      const created = await ctrl.create({})
      sessionId = created.sessionId
      send({ type: 'session', sessionId, baseline: base })
      try {
        await ctrl.rename({ sessionId, title: opts.title })
      } catch { /* 命名失败不阻塞 */ }
      // 仅新建会话时选模型（重试复用同一会话，模型已持久在该会话上）
      if (opts.selection && ctrl.selectModel) {
        try {
          await ctrl.selectModel({
            sessionId,
            provider: opts.selection.provider,
            model: opts.selection.model,
            reasoningEffort: opts.selection.reasoningEffort,
          })
          model = modelLabel(opts.selection)
        } catch (err) {
          const msg = `模型切换失败，已沿用默认模型：${err instanceof Error ? err.message : String(err)}`
          console.warn(`[writer] ${msg}`)
          send({
            type: 'model/warn',
            task: opts.task ?? 'write',
            message: msg,
          })
        }
      }
    } else {
      send({ type: 'session', sessionId, baseline: base })
    }
    await ctrl.prompt({
      requestId: `writer-ask-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: opts.prompt }],
    }, opts.signal)
    accepted = true
    let endsSeen = 0
    let ended = false
    // 本轮判定基准：prompt 受理时刻。晚于它的 assistant/message / turn/end 才算本轮
    // （快照重放的历史回合一律跳过；缺时间戳的事件回退 baseline 计数口径）。
    const notBefore = Date.now()
    const reconnectDeadline = Date.now() + FOLLOW_RECONNECT_WINDOW_MS
    const handle = (evType: string, evTime: number | null, evData: unknown, live: boolean): boolean => {
      if (evType === 'assistant/message') {
        const t = assistantTextFromEvent(evData)
        if (t.trim() !== '') {
          const ours = live || (evTime !== null ? evTime > notBefore : endsSeen >= base)
          if (ours) {
            text = t
            send({ type: 'text', text: t })
          }
        }
        return false
      }
      if (evType === 'turn/end') {
        endsSeen++
        const historical = evTime !== null ? evTime <= notBefore : endsSeen <= base
        if (!live && historical) return false
        const info = turnEndFailure((evData as { reason?: unknown }).reason)
        if (info) failure ??= info
        return true
      }
      return false
    }
    while (!ended) {
      endsSeen = 0
      const frames = ctrl.follow({ address: { kind: 'session', sessionId } }, opts.signal)
      for await (const frame of frames) {
        if (frame.type === 'snapshot') {
          for (const rec of frame.records ?? []) {
            if (rec.type === 'event' && rec.event && handle(rec.event.type, eventTime(rec.event), rec.event.data, false)) {
              ended = true
              break
            }
          }
        } else if (frame.type === 'event' && frame.event) {
          if (handle(frame.event.type, eventTime(frame.event), frame.event.data, true)) ended = true
        }
        if (ended) break
      }
      if (ended) break
      // 流提前收场：取消视为中断；超窗才放弃；否则退避后重连（快照重放补帧）。
      if (opts.signal.aborted) {
        failure ??= resolveLlmError('ABORTED')
        break
      }
      if (Date.now() >= reconnectDeadline) {
        failure ??= {
          code: 'FOLLOW_LOST',
          zh: '与写作会话的连接反复中断，回合长时间未结束',
          action: '生成可能仍在会话里进行，可稍后重试或到 dsh 会话查看',
        }
        break
      }
      await sleep(FOLLOW_RECONNECT_DELAY_MS, opts.signal)
    }
  } catch (err) {
    if (opts.signal.aborted) {
      failure ??= resolveLlmError('ABORTED')
    } else {
      const msg = err instanceof Error ? err.message : String(err)
      failure ??= { code: 'SERVER', zh: `会话派工失败：${msg}`, action: '请查看日志或稍后重试' }
    }
  }
  // 每成功派一个 prompt 就等于该会话多了一个回合（mode:'queue' 排队执行）
  return { text, failure, sessionId, baseline: base + (accepted ? 1 : 0), model }
}

/**
 * 聚合版（JSON 路由用）：不转发 text 帧，直接要全文。
 * onFrame 可旁路接收控制帧（目前用于把 model/warn 透给批量体检的进度流，
 * 否则「审稿模型配错→静默回退默认模型」在体检里完全看不见）。
 */
async function askSession(
  ctrl: WriterSessionController,
  opts: {
    title: string
    prompt: string
    signal: AbortSignal
    sessionId?: string
    baseline?: number
    task?: LlmTask
    selection?: ModelRef
  },
  onFrame?: (data: object) => void,
): Promise<{ text: string; failure?: LlmErrorInfo; sessionId: string | null; baseline: number; model?: string }> {
  return runSessionSse(ctrl, onFrame ?? (() => {}), opts)
}

// ------------------------------------------------------------------
// 通用 helpers
// ------------------------------------------------------------------

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

function fail(code: string, message: string, extra?: Record<string, unknown>): Response {
  return json({ ok: false, code, message, ...extra })
}

async function readJson<T>(request: Request): Promise<T | null> {
  try {
    return await request.json() as T
  } catch {
    return null
  }
}

function sseResponse(stream: ReadableStream): Response {
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      'connection': 'keep-alive',
    },
  })
}

function sseEvent(data: object): string {
  return `data: ${JSON.stringify(data)}\n\n`
}

function newId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

function queryOf(request: Request): URLSearchParams {
  return new URL(request.url).searchParams
}

/** 统一错误出口：PublishError / 带 statusCode·code 扩展的 Error / 常规 Error → {ok:false}。 */
function errorResponse(err: unknown): Response {
  if (err instanceof PublishError) {
    return fail(err.code, err.message, err.snippet ? { snippet: err.snippet } : undefined)
  }
  const message = err instanceof Error ? err.message : String(err)
  const ext = err as { statusCode?: unknown; code?: unknown }
  if (typeof ext?.statusCode === 'number') {
    return fail('INVALID_REQUEST', message)
  }
  if (typeof ext?.code === 'string' && ext.code !== '') {
    return fail(ext.code, message)
  }
  return fail('SERVER', message)
}

/** 包一层 try/catch 的 route 声明（buffered body）。 */
function route(
  path: string,
  methods: ReadonlyArray<'GET' | 'POST'>,
  handler: (request: Request) => Promise<Response>,
): ConnectionFetchRoute {
  return {
    path,
    methods,
    requestBody: 'buffered',
    fetch: async (request: Request) => {
      try {
        return await handler(request)
      } catch (err) {
        return errorResponse(err)
      }
    },
  }
}

// ------------------------------------------------------------------
// 查询 helpers（表扫描；记录量级：个人工作台，全表扫足够）
// ------------------------------------------------------------------

interface AccountRec {
  id: string
  name: string
  platform: 'fanqie'
  fanqieUserId?: string
  status: 'active' | 'expired' | 'disabled'
  lastLoginCheckAt: number | null
  createdAt: number
}

function getAccount(domain: WriterDomain, accountId: string): AccountRec | null {
  return domain.table('account').get(accountId) as AccountRec | null
}

function requireAccount(domain: WriterDomain, accountId: string | undefined | null): AccountRec {
  if (!accountId) throw Object.assign(new Error('缺少 accountId 参数'), { statusCode: 400 })
  const acc = getAccount(domain, accountId)
  if (!acc) throw Object.assign(new Error('账号不存在'), { statusCode: 400 })
  return acc
}

interface BookRec {
  id: string
  accountId: string
  name: string
  genre: string
  intro: string
  status: 'planning' | 'writing' | 'finished'
  fanqieBookId?: string
  fanqieVolumeId?: string
  chapterWords: number
  targetWords?: number
  /** 全书规划总章数（立项讨论时定，一键成书默认写到这个数）。 */
  targetChapters?: number
  styleCard: string
  /** 风格原型 id（style.ts；缺省 = 一期通用腔）。 */
  archetype?: string
  /** 叙述契约（人称/限知/时距/时态）。 */
  narrator?: string
  outline: {
    logline: string
    coreConflict: string
    volumes: { index: number; title: string; summary: string }[]
    beats: {
      no: number
      title: string
      beat: string
      hook: string
      promise?: string
      uncertainty?: string
      payoffOf?: number
      isCool?: boolean
      isClimax?: boolean
      status: 'pending' | 'drafted' | 'finalized'
    }[]
  }
  memorySummary: string
  /** 全局摘要压缩游标与状态（plan ②）。 */
  memoryThroughChapter?: number
  memoryCompressedAt?: number
  memorySummaryStale?: boolean
  createdAt: number
  updatedAt: number
}

function getBook(domain: WriterDomain, bookId: string | undefined | null): BookRec {
  if (!bookId) throw Object.assign(new Error('缺少 bookId 参数'), { statusCode: 400 })
  const book = domain.table('book').get(bookId) as BookRec | null
  if (!book) throw Object.assign(new Error('作品不存在'), { statusCode: 400 })
  return book
}

/** 设定种类白名单归一（请求里的非法值一律归 world）。 */
function settingKind(raw: string | undefined): 'character' | 'world' | 'item' | 'faction' {
  return raw === 'character' || raw === 'item' || raw === 'faction' ? raw : 'world'
}

function settingsOf(domain: WriterDomain, bookId: string): ContextSetting[] {
  return [...domain.table('setting').entries()]
    .map(([, v]) => v)
    .filter(s => s.bookId === bookId)
}

/** 本书全部伏笔（上下文检索输入）。 */
function foreshadowsOf(domain: WriterDomain, bookId: string): ContextForeshadow[] {
  return [...domain.table('foreshadow').entries()]
    .map(([, v]) => v)
    .filter(f => f.bookId === bookId)
}

/** 未回收伏笔行（prompt/续排用）。 */
function openForeshadowLines(domain: WriterDomain, bookId: string): string[] {
  return [...domain.table('foreshadow').entries()]
    .map(([, v]) => v)
    .filter(f => f.bookId === bookId && f.paidAt == null)
    .sort((a, b) => a.plantedAt - b.plantedAt)
    .map(f => `「${f.desc}」（第 ${f.plantedAt} 章埋设${f.suggestPayoffAt != null ? `，建议第 ${f.suggestPayoffAt} 章前后回收` : ''}）`)
}

/** 本章需回收伏笔行：已埋设、未回收、建议回收章 ≤ 本章。 */
function dueForeshadowLines(domain: WriterDomain, bookId: string, no: number): string[] {
  return [...domain.table('foreshadow').entries()]
    .map(([, v]) => v)
    .filter(f => f.bookId === bookId && f.paidAt == null && (f.suggestPayoffAt ?? Infinity) <= no)
    .map(f => `「${f.desc}」（第 ${f.plantedAt} 章埋设）`)
}

interface ChapterRec {
  id: string
  bookId: string
  no: number
  title: string
  content: string
  words: number
  summary?: string
  summaryStale?: boolean
  snapshots: { content: string; words: number; savedAt: number; reason: string }[]
  publishState: 'local' | 'queued' | 'draft' | 'submitted' | 'live' | 'rejected'
  itemId?: string
  hookOk?: boolean
  quality?: Record<string, unknown>
  /** 场景时间锚（定稿回写确认后覆盖；审稿时间连续性依据）。 */
  timeline?: { scene?: string; start: string; gap: string; duration: string; end: string }[]
  createdAt: number
  updatedAt: number
}

function getChapter(domain: WriterDomain, bookId: string, no: number): ChapterRec | null {
  return domain.table('chapter').get(chapterId(bookId, no)) as ChapterRec | null
}

/** 章题规范化：剥掉 LLM 自带的错误「第N章」前缀，统一补正确序号（无题兜底「第N章」）。 */
function normBeatTitle(title: string | undefined, no: number): string {
  const bare = (title ?? '').trim().replace(/^第[0-9〇零一二两三四五六七八九十百千]+章\s*/, '')
  return bare ? `第${no}章 ${bare}` : `第${no}章`
}

/** 启动自愈：补齐历史章纲/章节标题缺失的「第N章」前缀（幂等，改了才写）。 */
async function normalizeBeatTitles(domain: WriterDomain): Promise<void> {
  const books = domain.table('book')
  const chapters = domain.table('chapter')
  for (const [id, b] of [...books.entries()]) {
    let changed = false
    const beats = b.outline.beats.map(x => {
      const t = normBeatTitle(x.title, x.no)
      if (t !== x.title) { changed = true; return { ...x, title: t } }
      return x
    })
    if (changed) await books.update(id, v => ({ ...v, outline: { ...v.outline, beats } }))
    for (const x of beats) {
      const ch = getChapter(domain, b.id, x.no)
      if (!ch) continue
      const t = normBeatTitle(ch.title, x.no)
      if (t !== ch.title) await chapters.update(chapterId(b.id, x.no), v => ({ ...v, title: t }))
    }
  }
}

/** 发布台账记录（quota/发布路由用）。 */
interface PublishLogRec {
  id: string
  accountId: string
  bookId: string
  chapterNo: number
  itemId?: string
  mode: 'draft' | 'now'
  targetDate?: string
  words: number
  status: 'success' | 'failed' | 'refunded'
  idempotencyKey: string
  error?: string
  ts: number
}

/** 定稿回写待确认条目。 */
interface PendingRec {
  id: string
  bookId: string
  chapterNo: number
  kind: 'setting' | 'foreshadow' | 'state' | 'summary' | 'knowledge' | 'timeline'
  payload: Record<string, unknown>
  createdAt: number
}

/** 旧稿压栈（保留最近 3 份，一层 undo）；空稿不压。 */
function pushSnapshot(ch: ChapterRec, reason: string): ChapterRec['snapshots'] {
  if (ch.content.trim() === '') return ch.snapshots
  return [...ch.snapshots, { content: ch.content, words: ch.words, savedAt: Date.now(), reason }].slice(-3)
}

/** 空章稿工厂（惰性建章 / 手动保存首次落稿）。 */
function blankChapter(bookId: string, no: number, title: string): ChapterRec {
  return {
    id: chapterId(bookId, no),
    bookId,
    no,
    title,
    content: '',
    words: 0,
    snapshots: [],
    publishState: 'local',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
}

// ------------------------------------------------------------------
// 二期支撑：作者档案 / 创作日志 / stale 失效闭环
// ------------------------------------------------------------------

/** 作者档案 global KV 键。 */
const AUTHOR_PROFILE_KEY = 'writer:authorProfile'

function authorProfileOf(domain: WriterDomain): string {
  const v = (domain.global.get() as Record<string, unknown>)[AUTHOR_PROFILE_KEY]
  return typeof v === 'string' ? v : ''
}

/** 创作日志落表（best-effort：日志失败绝不影响主流程）。 */
async function writeLog(
  domain: WriterDomain,
  entry: {
    bookId: string
    no?: number
    stage: 'generate' | 'beats' | 'finalize' | 'review' | 'rewrite' | 'summary'
    ok: boolean
    ms: number
    issueCount?: number
    /** 质量分级（generate/rewrite 阶段）。 */
    grade?: string
    /** 本次调用模型（provider/model，按任务分模型后可见）。 */
    model?: string
    /** prompt 上下文字符数（分层检索后的装配量）。 */
    ctxChars?: number
    err?: string
  },
): Promise<void> {
  try {
    const id = newId('wl')
    await domain.table('log').put(id, { id, ...entry, ts: Date.now() })
  } catch { /* 排障日志，吞错 */ }
}

/**
 * stale 失效闭环：出处章节被重新定稿 / 手动大改 / 删除后，
 * 该章提取的设定与伏笔条目标 stale:true（召回降级 + UI 待复核标记）。
 */
async function markStaleBySource(domain: WriterDomain, bookId: string, no: number): Promise<number> {
  let n = 0
  for (const [sid, s] of [...domain.table('setting').entries()]) {
    if (s.bookId === bookId && s.sourceChapterNo === no && s.stale !== true) {
      await domain.table('setting').put(sid, { ...s, stale: true, updatedAt: Date.now() })
      n++
    }
  }
  for (const [fid, f] of [...domain.table('foreshadow').entries()]) {
    if (f.bookId === bookId && f.sourceChapterNo === no && f.stale !== true) {
      await domain.table('foreshadow').put(fid, { ...f, stale: true })
      n++
    }
  }
  return n
}

/** 大改判定：词数波动超 30% 视为大改（触发 stale 闭环）。 */
function isMajorRewrite(oldContent: string, newContent: string): boolean {
  const oldWords = countWords(oldContent)
  if (oldWords < 200) return false // 短稿波动大，不触发
  return Math.abs(countWords(newContent) - oldWords) / oldWords > 0.3
}

/** 从第一层质检报告提取 AI 味命中词（供审稿 AI 校准，不重复报同位置）。 */
function flavorHitsOf(report: { issues: { code: string; message: string }[] }): string[] {
  return report.issues
    .filter(i => i.code === 'AI_FLAVOR')
    .flatMap(i => i.message.replace('去 AI 味粗筛命中：', '').split('；'))
    .filter(Boolean)
}

// ------------------------------------------------------------------
// 一键成书核心：单章生成 / 单章定稿 / 记忆入册（HTTP 路由与批量路由共用）
// ------------------------------------------------------------------

/** 一键成书任务（按 bookId 常驻：页面断线只取消订阅，不中断生成）。 */
interface BookJob {
  bookId: string
  /** 写到第几章（终点）。 */
  target: number
  /** 从第几章开始（起点，默认 1）。 */
  from: number
  autoMemory: boolean
  refs?: string[]
  signal: AbortController
  startedAt: number
  frames: Record<string, unknown>[]
  subscribers: Set<(frame: Record<string, unknown>) => void>
  done: boolean
}

/** 每本书只保留最近一个任务（含已结束的，供断线后补看结果）。 */
const bookJobs = new Map<string, BookJob>()
/** 帧缓冲上限：够一次重连回放即可，超出丢最旧的。 */
const BOOK_JOB_FRAME_LIMIT = 800

/** 写一帧进任务缓冲并广播给订阅者；done 帧落定后清空订阅。 */
function emitBookJob(job: BookJob, frame: Record<string, unknown>): void {
  if (job.done) return
  job.frames.push(frame)
  if (job.frames.length > BOOK_JOB_FRAME_LIMIT) job.frames.splice(0, job.frames.length - BOOK_JOB_FRAME_LIMIT)
  if (frame['type'] === 'done') job.done = true
  for (const sub of [...job.subscribers]) {
    try { sub(frame) } catch { job.subscribers.delete(sub) }
  }
  if (job.done) job.subscribers.clear()
}

/** 把一次 HTTP 请求接成任务的 SSE 订阅：回放已发生的帧，再实时追加。 */
function bookJobSse(job: BookJob, request: Request): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder()
      let closed = false
      const ping = setInterval(() => push({ type: 'ping', ts: Date.now() }), 15_000)
      function finish(): void {
        if (closed) return
        closed = true
        clearInterval(ping)
        job.subscribers.delete(push)
        try { controller.close() } catch { /* 已断开 */ }
      }
      function push(frame: Record<string, unknown>): void {
        if (closed) return
        try { controller.enqueue(enc.encode(sseEvent(frame))) } catch { closed = true }
        if (frame['type'] === 'done') finish()
      }
      for (const frame of job.frames) push(frame)
      if (job.done) {
        finish()
        return
      }
      job.subscribers.add(push)
      request.signal.addEventListener('abort', finish, { once: true })
    },
  })
  return sseResponse(stream)
}

/** 单章生成结果：ok = 成稿；error = LLM 硬失败/空响应（changed 表示已落部分稿）。 */
type GenerateChapterOutcome =
  | { status: 'ok'; chapter: ChapterRec; quality: ReturnType<typeof analyzeChapter>; sessionId: string | null; baseline: number }
  | { status: 'error'; info: LlmErrorInfo; changed: boolean; sessionId: string | null; baseline: number }

/**
 * 单章生成核心（plan §4.2 装配 + 质量闸）：前情装配 → LLM 生成 → 剥钩子标记
 * → 质检 → 落稿（快照旧稿）→ beat pending→drafted。generate/chapter 路由与
 * 一键成书共用；send 供文本流转发，批量模式传 no-op（askSession 同款）。
 */
async function generateChapterCore(opts: {
  domain: WriterDomain
  ctrl: WriterSessionController
  send: (data: object) => void
  signal: AbortSignal
  sessionId?: string
  baseline?: number
  bookId: string
  no: number
  refs?: string[]
  /** 上一稿质检问题（重写时定向修复）。 */
  repair?: { grade: QualityGrade; issues: QualityIssue[] }
  /** 正文任务模型（plan ③）。 */
  selection?: ModelRef
}): Promise<GenerateChapterOutcome> {
  const { domain, ctrl, send, signal, no } = opts
  const book = getBook(domain, opts.bookId)
  const beat = book.outline.beats.find(b => b.no === no)
  if (!beat) throw Object.assign(new Error(`大纲里没有第 ${no} 章的 beat，请先续排章纲`), { code: 'BEAT_MISSING' })
  const chapters = domain.table('chapter')
  let ch = getChapter(domain, book.id, no)
  if (!ch) {
    ch = blankChapter(book.id, no, beat.title)
    await chapters.put(ch.id, ch)
  }
  // 分层检索：P0 必读 / P1 相关 / P2 背景（context.ts），不再全量注入
  const prev = getChapter(domain, book.id, no - 1)
  const chapterSummaries = [...chapters.entries()].map(([, v]) => v)
    .filter(c => c.bookId === book.id && c.no < no && !!c.summary?.trim())
    .map(c => ({ no: c.no, summary: c.summary as string }))
  const archetype = resolveArchetype(book.archetype ?? '')
  const allSettings = settingsOf(domain, book.id)
  // 显式引用：编辑器「关联设定」标记（只保留真实存在的设定名）
  const knownNames = new Set(allSettings.map(s => s.name))
  const explicitRefs = [...new Set(opts.refs ?? [])].filter(r => typeof r === 'string' && knownNames.has(r))
  const beatCtx: ContextBeat = {
    no,
    title: beat.title,
    beat: beat.beat,
    hook: beat.hook,
    promise: beat.promise,
    uncertainty: beat.uncertainty,
    payoffOf: beat.payoffOf,
  }
  const context = buildChapterContext({
    book: { memorySummary: book.memorySummary, memoryThroughChapter: book.memoryThroughChapter },
    beat: beatCtx,
    settings: allSettings,
    foreshadows: foreshadowsOf(domain, book.id),
    chapterSummaries,
    prevTail: prev?.content ? prev.content.slice(-300) : '',
    explicitRefs,
    volumes: book.outline.volumes,
  })
  const repairNotes = opts.repair?.issues.map(i => `[${i.level}] ${i.code}：${i.message}`)
  const prompt = buildChapterPrompts({
    styleCard: book.styleCard || DEFAULT_STYLE_CARD,
    archetype,
    authorProfile: authorProfileOf(domain),
    narrator: book.narrator ?? '',
    chapterNo: no,
    chapterTitle: ch.title || beat.title,
    beatText: beat.beat,
    hookText: beat.hook,
    promise: beat.promise ?? '',
    uncertainty: beat.uncertainty ?? '',
    isCool: beat.isCool === true,
    targetWords: book.chapterWords,
    goldenRule: goldenRuleFor(no),
    context,
    repairNotes,
  })
  const t0 = Date.now()
  const result = await runSessionSse(ctrl, send, {
    title: `第${no}章：${beat.title}`,
    prompt,
    signal,
    sessionId: opts.sessionId,
    baseline: opts.baseline,
    task: 'write',
    selection: opts.selection,
  })
  const stripped = stripHookMark(result.text)
  const report = analyzeChapter(stripped.content, {
    chapterNo: no,
    hookOk: stripped.hookOk,
    fingerprint: archetype?.fingerprint,
  })
  const info = result.failure
    ?? (stripped.content.trim() === '' ? resolveLlmError('EMPTY_RESPONSE') : undefined)
  const changed = stripped.content.trim() !== '' && stripped.content !== ch.content
  void writeLog(domain, {
    bookId: book.id,
    no,
    stage: 'generate',
    ok: !info,
    ms: Date.now() - t0,
    issueCount: report.issues.length,
    grade: report.grade,
    model: result.model ?? modelLabel(opts.selection),
    ctxChars: prompt.length,
    err: info?.code,
  })
  if (changed) {
    const next: ChapterRec = {
      ...ch,
      content: stripped.content,
      words: report.words,
      snapshots: pushSnapshot(ch, 'regenerate'),
      summaryStale: ch.summary ? true : ch.summaryStale,
      updatedAt: Date.now(),
    }
    if (!info) {
      next.hookOk = stripped.hookOk
      next.quality = report as unknown as Record<string, unknown>
    }
    await chapters.put(next.id, next)
    ch = next
  }
  if (info) return { status: 'error', info, changed, sessionId: result.sessionId, baseline: result.baseline }
  // beat pending → drafted（finalized/drafted 不回退）
  if (beat.status === 'pending') {
    await domain.table('book').update(book.id, b => ({
      ...b,
      outline: { ...b.outline, beats: b.outline.beats.map(x => x.no === no && x.status === 'pending' ? { ...x, status: 'drafted' } : x) },
    }))
  }
  return { status: 'ok', chapter: ch, quality: report, sessionId: result.sessionId, baseline: result.baseline }
}

/**
 * 定稿 prompt 里「待回收伏笔清单」的条数上限。
 * 清单是让模型按编号销账用的；不设上限时，一本 200+ 条未销账的书会把 prompt 撑到上万字，
 * 反而稀释正文。超出部分本章不参与销账（下章清单会按优先级轮换到它们）。
 */
const FINALIZE_OPEN_FORESHADOWS_MAX = 40

/** 单章定稿结果：ok = 提取成功并入 pending；fail = LLM 失败/解析失败（保留会话句柄可重试）。 */
type FinalizeChapterOutcome =
  | {
    status: 'ok'
    items: PendingRec[]
    extract: NonNullable<ReturnType<typeof parseFinalizeExtract>>
    /** 本次自动销账（标记已回收）的伏笔。 */
    paidForeshadows: { id: string; desc: string }[]
    sessionId: string | null
    baseline: number
  }
  | { status: 'fail'; info: LlmErrorInfo; sessionId: string | null; baseline: number }

/**
 * 单章定稿核心：LLM 提取 → pending 待确认区（fail-closed，人工确认才入册）
 * → beat → finalized。chapter/finalize 路由与一键成书共用。
 */
async function finalizeChapterCore(opts: {
  domain: WriterDomain
  ctrl: WriterSessionController
  signal: AbortSignal
  sessionId?: string
  baseline?: number
  bookId: string
  no: number
  /** 辅助任务模型（提取/压缩等，plan ③）。 */
  selection?: ModelRef
}): Promise<FinalizeChapterOutcome> {
  const { domain, ctrl, signal, no } = opts
  const book = getBook(domain, opts.bookId)
  const ch = getChapter(domain, book.id, no)
  if (!ch || ch.content.trim() === '') throw Object.assign(new Error('本章还没有正文，无法定稿'), { code: 'CHAPTER_EMPTY' })
  const pendings = domain.table('pending')
  const chaptersTable = domain.table('chapter')
  const foreshadowTable = domain.table('foreshadow')
  // 待回收伏笔清单：编号从 1 起（prompt 只认编号，避免模型自己编描述导致对不上）。
  // 排序与截断的规则在 ledger.ts（纯函数、有单测），这里只负责取数与编号。
  const openFores = pickOpenForeshadows(
    [...foreshadowTable.entries()]
      .filter(([, f]) => f.bookId === book.id && (f.paidAt == null || f.paidAt === no))
      .map(([id, f]) => ({ ...f, id })),
    no,
    FINALIZE_OPEN_FORESHADOWS_MAX,
  )
  const foreshadowByNo = new Map(openFores.map((f, i) => [i + 1, f]))
  const prompt = buildFinalizePrompts({
    chapterNo: no,
    chapterTitle: ch.title,
    content: ch.content,
    knownSettings: settingsOf(domain, book.id).map(s => s.name),
    openForeshadows: openFores.map((f, i) => ({ no: i + 1, desc: f.desc, plantedAt: f.plantedAt })),
  })
  const t0 = Date.now()
  const result = await askSession(ctrl, {
    title: `定稿回写：第${no}章`,
    prompt,
    signal,
    sessionId: opts.sessionId,
    baseline: opts.baseline,
    task: 'utility',
    selection: opts.selection,
  })
  const extract = result.failure ? null : parseFinalizeExtract(result.text)
  if (!extract) {
    const info = result.failure ?? resolveLlmError('MALFORMED_RESPONSE')
    void writeLog(domain, { bookId: book.id, no, stage: 'finalize', ok: false, ms: Date.now() - t0, model: result.model ?? modelLabel(opts.selection), err: info.code })
    return { status: 'fail', info, sessionId: result.sessionId, baseline: result.baseline }
  }
  // 重定稿：本章旧出处条目先失效（新条目确认后重新入册），再替换旧 pending
  await markStaleBySource(domain, book.id, no)
  for (const [pid, p] of [...pendings.entries()]) {
    if (p.bookId === book.id && p.chapterNo === no) await pendings.delete(pid)
  }
  const now = Date.now()
  // 摘要属衍生数据（不改变召回内容），定稿即落盘：否则「近 3 章摘要」这一层永远是空的。
  // 待确认区只留设定/伏笔/知情/时间锚这类需要人判断的条目。
  if (extract.summary.trim()) {
    const latest = getChapter(domain, book.id, no)
    if (latest) {
      await chaptersTable.put(latest.id, { ...latest, summary: extract.summary, summaryStale: false, updatedAt: now })
      // 压缩游标还没建立时，用「最新章摘要」兜底全局摘要（与人工确认时代的语义一致）；
      // 一旦 memoryThroughChapter 有值，就由 compressMemory 独占写入，别让这里把压缩结果覆盖回去。
      if (book.memoryThroughChapter == null) {
        await domain.table('book').update(book.id, b => ({ ...b, memorySummary: extract.summary, updatedAt: now }))
      }
    }
  }
  // 伏笔销账：先撤回本章旧的自动销账（正文可能已改），再应用本次判定。
  // 只认清单内编号，越界一律丢弃——宁可少销，不可错销。
  for (const [fid, f] of [...foreshadowTable.entries()]) {
    if (f.bookId === book.id && f.paidAt === no) {
      const { paidAt: _prevPaid, ...rest } = f
      await foreshadowTable.put(fid, rest)
    }
  }
  const paidForeshadows: { id: string; desc: string }[] = []
  for (const n of extract.paidForeshadowNos) {
    const hit = foreshadowByNo.get(n)
    if (!hit) continue
    await foreshadowTable.put(hit.id, { ...hit, paidAt: no })
    paidForeshadows.push({ id: hit.id, desc: hit.desc })
  }
  const items: PendingRec[] = []
  for (const s of extract.characterStateChanges) {
    items.push({ id: newId('pd'), bookId: book.id, chapterNo: no, kind: 'state', payload: { name: s.name, state: s.state, quote: s.quote }, createdAt: now })
  }
  for (const s of extract.newSettings) {
    items.push({ id: newId('pd'), bookId: book.id, chapterNo: no, kind: 'setting', payload: { kind: s.kind, name: s.name, summary: s.summary, tags: s.tags, quote: s.quote }, createdAt: now })
  }
  for (const f of extract.newForeshadows) {
    items.push({ id: newId('pd'), bookId: book.id, chapterNo: no, kind: 'foreshadow', payload: { desc: f.desc, suggestPayoffAt: f.suggestPayoffAt, quote: f.quote }, createdAt: now })
  }
  // 二期：知情更新（入册并入 knownBy）与场景时间锚（入册覆盖 chapter.timeline）
  for (const k of extract.knowledgeUpdates) {
    items.push({ id: newId('pd'), bookId: book.id, chapterNo: no, kind: 'knowledge', payload: { name: k.name, fact: k.fact }, createdAt: now })
  }
  if (extract.timeline.length > 0) {
    items.push({ id: newId('pd'), bookId: book.id, chapterNo: no, kind: 'timeline', payload: { anchors: extract.timeline }, createdAt: now })
  }
  for (const item of items) await pendings.put(item.id, item)
  void writeLog(domain, { bookId: book.id, no, stage: 'finalize', ok: true, ms: Date.now() - t0, model: result.model ?? modelLabel(opts.selection) })
  // beat → finalized；已完结的书一旦又有定稿，说明在继续写，状态回到「写作中」
  // （批量成书收官时会按区间全定稿重新标回 finished）
  await domain.table('book').update(book.id, b => ({
    ...b,
    status: b.status === 'finished' ? 'writing' : b.status,
    outline: { ...b.outline, beats: b.outline.beats.map(x => x.no === no ? { ...x, status: 'finalized' } : x) },
  }))
  return { status: 'ok', items, extract, paidForeshadows, sessionId: result.sessionId, baseline: result.baseline }
}

// ---------------- 历史摘要补全（summary-only 回填） ----------------

/**
 * 摘要补全的补全顺序与批量规则在 backfill.ts（纯函数、有单测）。
 * 这里只负责：取数 → 逐章串行调模型 → 只写 chapter.summary。
 *
 * 为什么单独做一条链路而不是复用「定稿回写」：
 * 定稿会产出设定/伏笔/状态等待确认条目（一百章就是几百条待确认垃圾），
 * 还会改 beat 状态、销伏笔账——回填历史摘要不需要也不该碰这些。
 */

/** 同书只允许一个补全任务（两个窗口同时跑会重复烧额度、进度互相覆盖）。 */
interface SummaryRuntime {
  bookId: string
  startedAt: number
  total: number
  done: number
  failed: number
  currentNo: number | null
  stop: () => void
}

const summaryRuntimes = new Map<string, SummaryRuntime>()

/** 把一章的补全字段投影出来（一次扫全表，避免循环里反复扫）。 */
function backfillRowsOf(domain: WriterDomain, bookId: string): BackfillRow[] {
  const rows: BackfillRow[] = []
  for (const [, ch] of domain.table('chapter').entries()) {
    if (ch.bookId !== bookId) continue
    rows.push({
      no: ch.no,
      title: ch.title,
      words: ch.words,
      hasContent: ch.content.trim() !== '',
      summary: ch.summary ?? '',
      stale: ch.summaryStale === true,
    })
  }
  return rows.sort((a, b) => a.no - b.no)
}

type SummarizeOutcome =
  | { status: 'ok'; summary: string; ms: number }
  | { status: 'fail'; info: LlmErrorInfo; ms: number }

/**
 * 单章补摘要：读正文 → 一次 LLM → 只写 chapter.summary + summaryStale:false。
 *
 * 刻意不写 book.memorySummary：那是滚动压缩的领地，回填历史章时覆盖它，
 * 等于把「截至第 N 章的全书摘要」退化成「最后一章摘要」，比空着更误导。
 */
async function summarizeChapterCore(opts: {
  domain: WriterDomain
  ctrl: WriterSessionController
  signal: AbortSignal
  bookId: string
  no: number
  selection?: ModelRef
}): Promise<SummarizeOutcome> {
  const { domain, no } = opts
  const ch = getChapter(domain, opts.bookId, no)
  if (!ch || ch.content.trim() === '') {
    return { status: 'fail', info: { code: 'CHAPTER_EMPTY', zh: '本章没有正文', action: '跳过即可' }, ms: 0 }
  }
  const t0 = Date.now()
  const result = await askSession(opts.ctrl, {
    title: `补摘要：第${no}章`,
    prompt: buildChapterSummaryPrompts({
      chapterNo: no,
      chapterTitle: ch.title,
      content: clipChapterContent(ch.content),
    }),
    signal: opts.signal,
    task: 'utility',
    selection: opts.selection,
  })
  const summary = result.failure ? null : parseChapterSummary(result.text)
  if (!summary) {
    const info = result.failure ?? resolveLlmError('MALFORMED_RESPONSE')
    const ms = Date.now() - t0
    void writeLog(domain, {
      bookId: opts.bookId, no, stage: 'summary', ok: false, ms,
      model: result.model ?? modelLabel(opts.selection), err: info.code,
    })
    return { status: 'fail', info, ms }
  }
  const ms = Date.now() - t0
  // 重新取一次：LLM 调用期间用户可能改过这一章（避免用旧快照把新正文盖掉）
  const latest = getChapter(domain, opts.bookId, no)
  if (latest) {
    await domain.table('chapter').put(latest.id, { ...latest, summary, summaryStale: false, updatedAt: Date.now() })
  }
  void writeLog(domain, {
    bookId: opts.bookId, no, stage: 'summary', ok: true, ms,
    model: result.model ?? modelLabel(opts.selection),
  })
  return { status: 'ok', summary, ms }
}

/** 单条待确认记忆入册（按 kind 落表；返回 skipped 原因，最后删除该条）。memory/confirm 路由与一键成书共用。 */
async function applyPendingRec(domain: WriterDomain, pending: PendingRec): Promise<string[]> {
  const skipped: string[] = []
  const books = domain.table('book')
  const settings = domain.table('setting')
  const foreshadows = domain.table('foreshadow')
  const chapters = domain.table('chapter')
  if (pending.kind === 'summary') {
    const text = typeof pending.payload['text'] === 'string' ? pending.payload['text'] : ''
    if (text) {
      // 章摘要落盘（近章召回/复审依据），同时保留 book.memorySummary 作为短期兜底
      const ch = getChapter(domain, pending.bookId, pending.chapterNo)
      if (ch) await chapters.put(ch.id, { ...ch, summary: text, summaryStale: false, updatedAt: Date.now() })
      await books.update(pending.bookId, b => ({ ...b, memorySummary: text, updatedAt: Date.now() }))
    } else {
      skipped.push('摘要内容为空，跳过')
    }
  } else if (pending.kind === 'state') {
    const name = String(pending.payload['name'] ?? '')
    const state = String(pending.payload['state'] ?? '')
    const hit = [...settings.entries()].find(([, s]) => s.bookId === pending.bookId && s.name === name)
    if (hit) {
      const [sid, srec] = hit
      // 出处入册：sourceChapterNo = 确认章号；quote 沿用提取摘录（旧 quote 兜底）
      const quote = typeof pending.payload['quote'] === 'string' && pending.payload['quote']
        ? pending.payload['quote'] : srec.quote
      await settings.put(sid, { ...srec, state, sourceChapterNo: pending.chapterNo, quote, updatedAt: Date.now() })
    } else {
      skipped.push(`设定「${name}」不存在，跳过状态更新`)
    }
  } else if (pending.kind === 'setting') {
    const name = String(pending.payload['name'] ?? '').trim()
    if (!name) {
      skipped.push('设定条目缺名字，跳过')
    } else if ([...settings.entries()].some(([, s]) => s.bookId === pending.bookId && s.name === name)) {
      skipped.push(`设定「${name}」已存在，跳过`)
    } else {
      const sid = newId('st')
      await settings.put(sid, {
        id: sid,
        bookId: pending.bookId,
        kind: settingKind(String(pending.payload['kind'] ?? 'world')),
        name,
        summary: String(pending.payload['summary'] ?? ''),
        tags: Array.isArray(pending.payload['tags']) ? pending.payload['tags'].filter((t): t is string => typeof t === 'string') : [],
        sourceChapterNo: pending.chapterNo,
        quote: typeof pending.payload['quote'] === 'string' && pending.payload['quote'] ? pending.payload['quote'] : undefined,
        updatedAt: Date.now(),
      })
    }
  } else if (pending.kind === 'foreshadow') {
    const desc = String(pending.payload['desc'] ?? '').trim()
    if (!desc) {
      skipped.push('伏笔描述为空，跳过')
    } else {
      const fid = newId('fs')
      await foreshadows.put(fid, {
        id: fid,
        bookId: pending.bookId,
        desc,
        plantedAt: pending.chapterNo,
        suggestPayoffAt: typeof pending.payload['suggestPayoffAt'] === 'number' ? pending.payload['suggestPayoffAt'] : undefined,
        sourceChapterNo: pending.chapterNo,
        quote: typeof pending.payload['quote'] === 'string' && pending.payload['quote'] ? pending.payload['quote'] : undefined,
        createdAt: Date.now(),
      })
    }
  } else if (pending.kind === 'knowledge') {
    // 知情更新：并入角色 knownBy（去重），审稿 KNOWLEDGE_LEAK 的边界依据
    const name = String(pending.payload['name'] ?? '').trim()
    const fact = String(pending.payload['fact'] ?? '').trim()
    const hit = [...settings.entries()].find(([, s]) => s.bookId === pending.bookId && s.name === name)
    if (!name || !fact) {
      skipped.push('知情条目缺角色或事实，跳过')
    } else if (!hit || hit[1].kind !== 'character') {
      skipped.push(`角色「${name}」不存在，跳过知情更新`)
    } else {
      const [sid, srec] = hit
      const knownBy = srec.knownBy ?? []
      if (!knownBy.includes(fact)) knownBy.push(fact)
      await settings.put(sid, { ...srec, knownBy, updatedAt: Date.now() })
    }
  } else if (pending.kind === 'timeline') {
    // 场景时间锚：整章覆盖写 chapter.timeline（start/end 缺失的锚点丢弃）
    const anchors = Array.isArray(pending.payload['anchors']) ? pending.payload['anchors'] : []
    const clean = anchors
      .map(a => a as Record<string, unknown>)
      .filter(a => typeof a['start'] === 'string' && a['start'].trim() && typeof a['end'] === 'string' && a['end'].trim())
      .map(a => ({
        scene: typeof a['scene'] === 'string' && a['scene'].trim() ? a['scene'] as string : undefined,
        start: a['start'] as string,
        gap: typeof a['gap'] === 'string' ? a['gap'] : '',
        duration: typeof a['duration'] === 'string' ? a['duration'] : '',
        end: a['end'] as string,
      }))
    const ch = getChapter(domain, pending.bookId, pending.chapterNo)
    if (!ch) {
      skipped.push('章不存在，跳过时间锚')
    } else {
      await chapters.put(ch.id, { ...ch, timeline: clean, updatedAt: Date.now() })
    }
  }
  await domain.table('pending').delete(pending.id)
  return skipped
}

/**
 * 记忆滚动压缩（plan ②）：memoryThroughChapter 之后累积 ≥5 章时，
 * 用 utility 模型把「旧摘要 + 新章摘要」压成 ≤300 字，写回 book.memorySummary
 * 并推进 memoryThroughChapter；失败 fail-soft（保留旧摘要 + 置 stale），不阻塞成书。
 */
async function compressMemory(opts: {
  domain: WriterDomain
  ctrl: WriterSessionController
  signal: AbortSignal
  bookId: string
  selection?: ModelRef
}): Promise<{ ok: boolean; throughNo: number }> {
  const { domain, ctrl, signal } = opts
  const book = getBook(domain, opts.bookId)
  const through = book.memoryThroughChapter ?? 0
  const pending = [...domain.table('chapter').entries()]
    .map(([, v]) => v as ChapterRec)
    .filter(c => c.bookId === book.id && c.no > through && !!c.summary?.trim())
    .sort((a, b) => a.no - b.no)
  const latestNo = pending.length > 0 ? pending[pending.length - 1].no : through
  if (latestNo - through < 5) return { ok: false, throughNo: through }
  const prompt = buildCompressSummaryPrompts({
    oldSummary: book.memorySummary,
    newSummary: pending.map(c => `第${c.no}章：${c.summary as string}`).join('\n'),
    throughNo: latestNo,
    targetChars: 300,
  })
  const t0 = Date.now()
  const result = await askSession(ctrl, {
    title: `记忆压缩：${book.name}`,
    prompt, signal, task: 'utility', selection: opts.selection,
  })
  const merged = result.failure ? null : parseCompressSummary(result.text)
  const books = domain.table('book')
  if (merged) {
    await books.update(book.id, b => ({
      ...b,
      memorySummary: merged,
      memoryThroughChapter: latestNo,
      memoryCompressedAt: Date.now(),
      memorySummaryStale: false,
      updatedAt: Date.now(),
    }))
  } else {
    await books.update(book.id, b => ({ ...b, memorySummaryStale: true, updatedAt: Date.now() }))
  }
  void writeLog(domain, {
    bookId: book.id, stage: 'finalize', ok: !!merged, ms: Date.now() - t0,
    model: result.model ?? modelLabel(opts.selection),
    err: merged ? undefined : (result.failure?.code ?? 'MALFORMED_RESPONSE'),
  })
  return { ok: !!merged, throughNo: latestNo }
}

// ------------------------------------------------------------------
// 全局前情摘要重建（历史数据回填：把已有章摘要压成一段全书前情）
// ------------------------------------------------------------------

/**
 * 按现有章摘要重建 book.memorySummary。
 *
 * 为什么需要它：滚动压缩（compressMemory）每次只吃「memoryThroughChapter 之后
 * 新增的几章」，历史 100 章从来没被压过，memoryThroughChapter 一直是空的 →
 * 上下文装配的 P2 层「全局前情」永远空着。补完章摘要之后仍然缺这一步。
 *
 * 分批规则在 backfill.ts（planGlobalBatches，有单测）：
 * ≤40 章一次压完；更多则先按 40 章一批压成阶段摘要，再合并成一段。
 * 100 章 = 3 批 + 1 次合并 = 4 次调用，比逐章滚动压缩便宜得多。
 */
async function rebuildGlobalSummary(opts: {
  domain: WriterDomain
  ctrl: WriterSessionController
  signal: AbortSignal
  bookId: string
  selection?: ModelRef
  /** 进度回调（SSE 推给前端；不传则静默）。 */
  onStep?: (message: string, index: number, total: number) => void
}): Promise<
  | { ok: true; summary: string; throughNo: number; chapters: number; batches: number }
  | { ok: false; info: LlmErrorInfo }
> {
  const { domain, ctrl, signal } = opts
  const book = getBook(domain, opts.bookId)
  const withSummary = ([...domain.table('chapter').entries()]
    .map(([, v]) => v as ChapterRec)
    .filter(c => c.bookId === book.id && !!c.summary?.trim())
    .sort((a, b) => a.no - b.no))
  if (withSummary.length === 0) {
    return { ok: false, info: { code: 'NO_SUMMARY', zh: '还没有任何章节摘要', action: '先用「章节摘要补全」把摘要补上' } }
  }
  const throughNo = withSummary[withSummary.length - 1].no
  // 分批计划（含总调用次数）在 backfill.ts 统一算，这里按每批条数切片
  const plan = planGlobalBatches(withSummary.map(c => c.no))
  const chunks: ChapterRec[][] = []
  let cursor = 0
  for (const r of plan.ranges) {
    chunks.push(withSummary.slice(cursor, cursor + r.count))
    cursor += r.count
  }
  const total = plan.calls
  let step = 0
  const line = (c: ChapterRec): string => `第${c.no}章：${(c.summary ?? '').trim()}`
  const stages: string[] = []
  for (const [i, chunk] of chunks.entries()) {
    const from = chunk[0].no
    const to = chunk[chunk.length - 1].no
    opts.onStep?.(`正在压缩第 ${from}–${to} 章（${i + 1}/${chunks.length}）`, ++step, total)
    const single = chunks.length === 1
    const t0 = Date.now()
    const r = await askSession(ctrl, {
      title: `全局摘要：${book.name}（第 ${from}–${to} 章）`,
      prompt: buildCompressSummaryPrompts({
        oldSummary: '',
        newSummary: chunk.map(line).join('\n'),
        throughNo: to,
        targetChars: single ? GLOBAL_SUMMARY_FINAL_CHARS : GLOBAL_SUMMARY_STAGE_CHARS,
      }),
      signal,
      task: 'utility',
      selection: opts.selection,
    })
    const text = r.failure ? null : parseCompressSummary(r.text)
    if (!text) {
      const info = r.failure ?? resolveLlmError('MALFORMED_RESPONSE')
      void writeLog(domain, {
        bookId: book.id, stage: 'summary', ok: false, ms: Date.now() - t0,
        model: r.model ?? modelLabel(opts.selection), err: info.code,
      })
      return { ok: false, info }
    }
    void writeLog(domain, {
      bookId: book.id, stage: 'summary', ok: true, ms: Date.now() - t0,
      model: r.model ?? modelLabel(opts.selection),
    })
    stages.push(text)
  }
  let merged = stages[0]
  if (stages.length > 1) {
    opts.onStep?.(`正在合并 ${stages.length} 段阶段摘要`, ++step, total)
    const t0 = Date.now()
    const r = await askSession(ctrl, {
      title: `全局摘要合并：${book.name}`,
      prompt: buildCompressSummaryPrompts({
        oldSummary: stages[0],
        newSummary: stages.slice(1).join('\n\n'),
        throughNo,
        targetChars: GLOBAL_SUMMARY_FINAL_CHARS,
      }),
      signal,
      task: 'utility',
      selection: opts.selection,
    })
    const text = r.failure ? null : parseCompressSummary(r.text)
    if (!text) {
      const info = r.failure ?? resolveLlmError('MALFORMED_RESPONSE')
      void writeLog(domain, {
        bookId: book.id, stage: 'summary', ok: false, ms: Date.now() - t0,
        model: r.model ?? modelLabel(opts.selection), err: info.code,
      })
      return { ok: false, info }
    }
    void writeLog(domain, {
      bookId: book.id, stage: 'summary', ok: true, ms: Date.now() - t0,
      model: r.model ?? modelLabel(opts.selection),
    })
    merged = text
  }
  await domain.table('book').update(book.id, b => ({
    ...b,
    memorySummary: merged,
    memoryThroughChapter: throughNo,
    memoryCompressedAt: Date.now(),
    memorySummaryStale: false,
    updatedAt: Date.now(),
  }))
  return { ok: true, summary: merged, throughNo, chapters: withSummary.length, batches: chunks.length }
}

// ------------------------------------------------------------------
// 全书体检：报告读写（纯逻辑在 inspect.ts：分段/去重/结构）
// ------------------------------------------------------------------

/** 读最近一次体检报告（结构不符按无报告处理，不阻塞页面）。 */
function readInspectReport(domain: WriterDomain, bookId: string): InspectReportRec | null {
  const raw = (domain.global.get() as Record<string, unknown>)[INSPECT_REPORT_KEY + bookId]
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Partial<InspectReportRec>
  if (rec.bookId !== bookId || typeof rec.ts !== 'number' || !Array.isArray(rec.chapters)) return null
  return rec as InspectReportRec
}

/**
 * global KV 的「读-改-写」串行队列。
 *
 * domain.global.set 内部只保证单次写排队，但调用方是 `get() → 展开 → set()`：
 * 读和写之间隔着一次 await，两个并发写（例如两本书同时体检结束、体检落库撞上改模型配置）
 * 会各自基于同一份旧快照构造新对象，后写的把先写的键整个抹掉。
 * 这里把整段读改写串起来，并在写之前重读最新值。
 */
let globalWriteChain: Promise<void> = Promise.resolve()
function mutateGlobal(
  domain: WriterDomain,
  fn: (cur: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  const task = globalWriteChain.then(async () => {
    const raw = domain.global.get()
    const cur = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
    await domain.global.set(fn({ ...cur }))
  })
  // 单次失败不能卡住后续写入；错误仍由调用方的 task 抛出/捕获。
  globalWriteChain = task.catch(() => { /* 已在 task 上抛出 */ })
  return task
}

/** 写回最近一次体检报告（覆盖式：只保留最近一次）。落库前统一做体积兜底。 */
function saveInspectReport(domain: WriterDomain, rec: InspectReportRec): Promise<void> {
  const value = limitInspectReport(compactInspectReport(rec))
  return mutateGlobal(domain, cur => ({ ...cur, [INSPECT_REPORT_KEY + rec.bookId]: value }))
}

/**
 * 进行中的体检（进程内状态，不落库）。
 * 作用：① 同一本书同时只允许一个体检——否则两个窗口会各烧一遍额度，
 * 后结束的那次还会覆盖前一次的报告；② 让后打开的窗口能查到「别处正在体检」并跟随进度。
 */
interface InspectRuntime {
  bookId: string
  startedAt: number
  total: number
  inspected: number
  failed: number
  issues: number
  currentNo: number | null
  /** 服务端主动中止（清除记录 / 关闭书页）时置位，循环据此退出。 */
  stopped: boolean
  /** 中止后不落库（用户正在清除记录，别把刚删的报告又写回来）。 */
  discard: boolean
  /** 立即中止（含正在进行的 LLM 调用）；mode='discard' 时同时标记不要落库。 */
  stop: (mode?: 'discard') => void
}

const inspectRuntimes = new Map<string, InspectRuntime>()

/** 单帧 SSE（BUSY 等立即失败场景：不建长连接，前端拿到 error 帧即结束）。 */
function sseSingleFrame(frame: object): Response {
  const enc = new TextEncoder()
  return sseResponse(new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(sseEvent(frame)))
      controller.close()
    },
  }))
}

/**
 * 读报告并计算「是否已过期」：正文改过 / 被删 / 大纲变了都要在界面上说清楚，
 * 否则用户会拿旧报告当结论去改新正文。stale 只挂在返回对象上，不写回 KV。
 */
function readInspectReportWithStale(
  domain: WriterDomain,
  book: BookRec,
): (InspectReportRec & { stale?: InspectStaleInfo }) | null {
  const rec = readInspectReport(domain, book.id)
  if (!rec) return null
  const hashes = new Map<number, string>()
  const nos = new Set<number>(rec.chapters.map(c => c.no))
  for (const h of rec.chapterHashes ?? []) nos.add(h.no)
  for (const no of nos) {
    const ch = getChapter(domain, book.id, no)
    if (ch && ch.content.trim() !== '') hashes.set(no, hashText(ch.content))
  }
  const maxNo = book.outline.beats.reduce((m, b) => Math.max(m, b.no), 0)
  const finalized = book.outline.beats.filter(b => b.status === 'finalized').length
  const stale = inspectStaleness(rec, {
    outlineSig: outlineSignature({ bookChapters: maxNo, finalized, chapterWords: book.chapterWords }),
    hashes,
  })
  return { ...rec, stale }
}

// ------------------------------------------------------------------
// 路由表
// ------------------------------------------------------------------

/** 会话 SSE 公共 body。 */
interface SessionBody {
  sessionId?: string
  baseline?: number
}

export function writerRoutes(domain: WriterDomain, ctx: Context, config: WriterConfig): ConnectionFetchRoute[] {
  const sessionCtrl = (): WriterSessionController => {
    const ctrl = (ctx as unknown as { sessionController?: WriterSessionController }).sessionController
    if (!ctrl) throw Object.assign(new Error('dsh 会话服务未就绪'), { code: 'NO_SESSION' })
    return ctrl
  }

  const accounts = domain.table('account')
  const books = domain.table('book')
  const settings = domain.table('setting')
  const foreshadows = domain.table('foreshadow')
  const pendings = domain.table('pending')
  const chapters = domain.table('chapter')
  const publishLogs = domain.table('publish_log')

  // 历史数据自愈：补齐缺失的「第N章」标题前缀（幂等；后台跑不阻塞路由挂载）
  void normalizeBeatTitles(domain).catch(() => { /* 自愈失败不阻塞插件启动 */ })

  return [
    // ---------------- 账号 ----------------

    // dsh fetch 路由表按精确路径注册（同路径两条会 already registered），
    // 同路径多方法必须合并为一条，用 request.method 分流。
    route('/api/writer/accounts', ['GET', 'POST'], async (request) => {
      if (request.method === 'GET') {
        const list = [...accounts.entries()].map(([, v]) => v)
          .sort((a, b) => a.createdAt - b.createdAt)
        return json({ ok: true, data: list })
      }
      const body = await readJson<{ name?: string }>(request) ?? {}
      const count = [...accounts.entries()].length
      const account: AccountRec = {
        id: newId('acc'),
        name: body.name?.trim() || `番茄账号 ${count + 1}`,
        platform: 'fanqie',
        status: 'expired', // 未登录（扫码后回填 active）
        lastLoginCheckAt: null,
        createdAt: Date.now(),
      }
      await accounts.put(account.id, account)
      return json({ ok: true, data: account })
    }),

    route('/api/writer/accounts/remove', ['POST'], async (request) => {
      const body = await readJson<{ accountId?: string }>(request)
      const account = requireAccount(domain, body?.accountId)
      const writing = [...books.entries()].some(([, b]) => b.accountId === account.id && b.status === 'writing')
      if (writing) return fail('ACCOUNT_HAS_BOOKS', '该账号还有「写作中」的作品，请先完成或改状态后再移除')
      await browserPool.close(account.id)
      await accounts.delete(account.id)
      return json({ ok: true })
    }),

    // ---------------- 番茄：登录 / 书单 ----------------

    // 扫码登录（SSE）：stage 帧推进度 → done/error 帧。
    route('/api/writer/fanqie/login', ['POST'], async (request) => {
      const body = await readJson<{ accountId?: string }>(request)
      const account = requireAccount(domain, body?.accountId)
      const stream = new ReadableStream({
        async start(controller) {
          const enc = new TextEncoder()
          let closed = false
          const send = (data: object): void => {
            if (closed) return
            try {
              controller.enqueue(enc.encode(sseEvent(data)))
            } catch { /* 流已断 */ }
          }
          try {
            const result = await runLoginFlow({
              accountId: account.id,
              config,
              signal: request.signal,
              stage: (stage, message) => send({ type: 'stage', stage, message }),
            })
            await accounts.put(account.id, {
              ...account,
              status: 'active',
              fanqieUserId: result.fanqieUserId ?? account.fanqieUserId,
              lastLoginCheckAt: Date.now(),
            })
            send({ type: 'done' })
          } catch (err) {
            // 成功路径已在 runLoginFlow 内关窗；失败/取消/超时也关窗兜底
            await browserPool.close(account.id).catch(() => {})
            const isTimeout = err instanceof LoginTimeout
            const isCancel = err instanceof LoginCancelled || request.signal.aborted
            send({
              type: 'error',
              code: isCancel ? 'ABORTED' : isTimeout ? 'LOGIN_TIMEOUT' : 'LOGIN_FAILED',
              message: err instanceof Error ? err.message : String(err),
            })
          } finally {
            closed = true
            controller.close()
          }
        },
      })
      return sseResponse(stream)
    }),

    // 登录态检测：更新账号状态；结果本身是数据（loggedIn），不算错误。
    route('/api/writer/fanqie/login-status', ['GET'], async (request) => {
      const account = requireAccount(domain, queryOf(request).get('accountId'))
      try {
        const result = await browserPool.withPage(account.id, browserOpts(config), page => probeLogin(page))
        await accounts.put(account.id, {
          ...account,
          status: 'active',
          fanqieUserId: result.fanqieUserId ?? account.fanqieUserId,
          lastLoginCheckAt: Date.now(),
        })
        return json({ ok: true, data: { loggedIn: true } })
      } catch (err) {
        if (isLoginExpired(err)) {
          await accounts.put(account.id, { ...account, status: 'expired', lastLoginCheckAt: Date.now() })
          return json({ ok: true, data: { loggedIn: false } })
        }
        throw err
      }
    }),

    // 平台书单（绑定用）
    route('/api/writer/fanqie/works', ['GET'], async (request) => {
      const account = requireAccount(domain, queryOf(request).get('accountId'))
      const list = await browserPool.withPage(account.id, browserOpts(config), async page => {
        await gotoWriterHome(page)
        return fetchBookList(page)
      })
      return json({ ok: true, data: list })
    }),

    // ---------------- 作品 ----------------

    route('/api/writer/books', ['GET', 'POST'], async (request) => {
      if (request.method === 'GET') {
        const accountId = queryOf(request).get('accountId')
        const list = [...books.entries()].map(([, v]) => v)
          .filter(b => !accountId || b.accountId === accountId)
          .sort((a, b) => b.updatedAt - a.updatedAt)
        return json({ ok: true, data: list })
      }
      const body = await readJson<{
        accountId?: string
        name?: string
        genre?: string
        intro?: string
        chapterWords?: number
        targetWords?: number
        styleCard?: string
        archetype?: string
        narrator?: string
        targetChapters?: number
        outline?: {
          logline?: string
          coreConflict?: string
          volumes?: { index: number; title: string; summary: string }[]
          beats?: {
            no: number
            title?: string
            beat?: string
            hook?: string
            promise?: string
            uncertainty?: string
            payoffOf?: number
            isCool?: boolean
            isClimax?: boolean
          }[]
        }
        settings?: { kind?: string; name?: string; summary?: string; tags?: string[] }[]
      }>(request) ?? {}
      const account = requireAccount(domain, body.accountId)
      if (!body.name?.trim() || !body.genre?.trim()) {
        return fail('INVALID_REQUEST', '书名与题材必填')
      }
      const now = Date.now()
      const book: BookRec = {
        id: newId('bk'),
        accountId: account.id,
        name: body.name.trim(),
        genre: body.genre.trim(),
        intro: body.intro?.trim() ?? '',
        status: 'planning',
        chapterWords: body.chapterWords && body.chapterWords > 0 ? Math.floor(body.chapterWords) : 2400,
        targetWords: body.targetWords && body.targetWords > 0 ? Math.floor(body.targetWords) : undefined,
        targetChapters: body.targetChapters && body.targetChapters > 0 ? Math.floor(body.targetChapters) : undefined,
        styleCard: body.styleCard?.trim() || DEFAULT_STYLE_CARD,
        archetype: parseArchetypeId(body.archetype),
        narrator: body.narrator?.trim() || undefined,
        outline: {
          logline: body.outline?.logline ?? '',
          coreConflict: body.outline?.coreConflict ?? '',
          volumes: body.outline?.volumes ?? [],
          // beats 一律从 pending 起（状态只能由生成/定稿流程推进，客户端不可伪造）
          beats: (body.outline?.beats ?? [])
            .filter(b => b && typeof b.no === 'number' && typeof b.beat === 'string')
            .map(b => ({
              no: b.no,
              title: b.title?.trim() || `第${b.no}章`,
              beat: b.beat as string,
              hook: b.hook?.trim() || '章末留钩子',
              promise: b.promise?.trim() || undefined,
              uncertainty: b.uncertainty?.trim() || undefined,
              payoffOf: typeof b.payoffOf === 'number' && b.payoffOf > 0 ? Math.floor(b.payoffOf) : undefined,
              isCool: b.isCool === true,
              isClimax: b.isClimax === true,
              status: 'pending' as const,
            }))
            .sort((a, b) => a.no - b.no),
        },
        memorySummary: '',
        createdAt: now,
        updatedAt: now,
      }
      await books.put(book.id, book)
      for (const s of body.settings ?? []) {
        if (!s?.name?.trim()) continue
        const sid = newId('st')
        await settings.put(sid, {
          id: sid,
          bookId: book.id,
          kind: settingKind(s.kind),
          name: s.name.trim(),
          summary: s.summary ?? '',
          tags: Array.isArray(s.tags) ? s.tags : [],
          updatedAt: now,
        })
      }
      return json({ ok: true, data: book })
    }),

    // 作品详情：book + settings + foreshadows + pending（工作台一次拉全）
    route('/api/writer/book', ['GET'], async (request) => {
      const book = getBook(domain, queryOf(request).get('id'))
      const setts = settingsOf(domain, book.id).sort((a, b) => a.name.localeCompare(b.name, 'zh'))
      const fores = [...foreshadows.entries()].map(([, v]) => v)
        .filter(f => f.bookId === book.id)
        .sort((a, b) => a.plantedAt - b.plantedAt)
      const pends = [...pendings.entries()].map(([, v]) => v)
        .filter(p => p.bookId === book.id)
        .sort((a, b) => a.createdAt - b.createdAt)
      return json({ ok: true, data: { book, settings: setts, foreshadows: fores, pending: pends } })
    }),

    // 作品更新：常规字段 patch + 续排确认（appendBeats）+ 开新卷确认（newVolume）
    route('/api/writer/book/update', ['POST'], async (request) => {
      const body = await readJson<{
        id?: string
        patch?: {
          name?: string
          genre?: string
          intro?: string
          status?: 'planning' | 'writing' | 'finished'
          chapterWords?: number
          targetWords?: number | null
          targetChapters?: number | null
          styleCard?: string
          archetype?: string | null
          narrator?: string
          fanqieBookId?: string | null
          fanqieVolumeId?: string
          memorySummary?: string
        }
        appendBeats?: {
          no: number
          title?: string
          beat?: string
          hook?: string
          promise?: string
          uncertainty?: string
          payoffOf?: number
          isCool?: boolean
          isClimax?: boolean
        }[]
        newVolume?: { title?: string; summary?: string }
      }>(request) ?? {}
      const book = getBook(domain, body.id)
      const patch = body.patch ?? {}
      const next: BookRec = { ...book, updatedAt: Date.now() }
      if (patch.name?.trim()) next.name = patch.name.trim()
      if (patch.genre?.trim()) next.genre = patch.genre.trim()
      if (patch.intro != null) next.intro = patch.intro
      if (patch.status) next.status = patch.status
      if (typeof patch.chapterWords === 'number' && patch.chapterWords > 0) next.chapterWords = Math.floor(patch.chapterWords)
      if (patch.targetWords === null) next.targetWords = undefined
      else if (typeof patch.targetWords === 'number' && patch.targetWords > 0) next.targetWords = Math.floor(patch.targetWords)
      // 全书规划总章数：null 清除；正数更新
      if (patch.targetChapters === null) next.targetChapters = undefined
      else if (typeof patch.targetChapters === 'number' && patch.targetChapters > 0) next.targetChapters = Math.floor(patch.targetChapters)
      if (patch.styleCard?.trim()) next.styleCard = patch.styleCard
      // 原型：null/'' 清除（回通用腔）；非法 id 忽略
      if (patch.archetype === null || patch.archetype === '') next.archetype = undefined
      else if (typeof patch.archetype === 'string') {
        const aid = parseArchetypeId(patch.archetype)
        if (aid) next.archetype = aid
      }
      if (patch.narrator != null) next.narrator = patch.narrator.trim() || undefined
      if (patch.memorySummary != null) next.memorySummary = patch.memorySummary
      if (patch.fanqieBookId != null) {
        const fbId = String(patch.fanqieBookId)
        if (fbId === '') {
          // 解绑同时清分卷
          next.fanqieBookId = undefined
          next.fanqieVolumeId = undefined
        } else {
          const taken = [...books.entries()].some(([, b]) =>
            b.id !== book.id && b.accountId === book.accountId && b.fanqieBookId === fbId)
          if (taken) return fail('BOOK_ID_TAKEN', '该平台书已绑定到本账号的另一部作品')
          next.fanqieBookId = fbId
        }
      }
      if (patch.fanqieVolumeId) next.fanqieVolumeId = patch.fanqieVolumeId
      // 续排确认：追加 beat（跳过已存在的 no，状态强制 pending）
      if (Array.isArray(body.appendBeats) && body.appendBeats.length > 0) {
        const existing = new Set(next.outline.beats.map(b => b.no))
        const addition = body.appendBeats
          .filter(b => b && typeof b.no === 'number' && typeof b.beat === 'string' && !existing.has(b.no))
          .map(b => ({
            no: b.no,
            title: b.title?.trim() || `第${b.no}章`,
            beat: b.beat as string,
            hook: b.hook?.trim() || '章末留钩子',
            promise: b.promise?.trim() || undefined,
            uncertainty: b.uncertainty?.trim() || undefined,
            payoffOf: typeof b.payoffOf === 'number' && b.payoffOf > 0 ? Math.floor(b.payoffOf) : undefined,
            isCool: b.isCool === true,
            isClimax: b.isClimax === true,
            status: 'pending' as const,
          }))
        next.outline = {
          ...next.outline,
          beats: [...next.outline.beats, ...addition].sort((a, b) => a.no - b.no),
        }
      }
      // 开新卷确认
      if (body.newVolume?.title?.trim()) {
        next.outline = {
          ...next.outline,
          volumes: [...next.outline.volumes, {
            index: next.outline.volumes.length + 1,
            title: body.newVolume.title.trim(),
            summary: body.newVolume.summary ?? '',
          }],
        }
      }
      await books.put(book.id, next)
      return json({ ok: true, data: next })
    }),

    // ---------------- 设定 ----------------

    /**
     * POST /api/writer/setting/update — 只改「从第几卷起揭晓」这一个字段。
     * 故意不开放整条设定覆盖：设定正文由定稿回写维护，手改与回写会互相打架。
     * null / 缺省 = 全书可见（删掉字段而不是存 0，避免两种「未设置」语义并存）。
     */
    route('/api/writer/setting/update', ['POST'], async (request) => {
      const body = await readJson<{ id?: string; visibleFromVolume?: number | null }>(request) ?? {}
      const id = body.id
      if (!id) return fail('INVALID_REQUEST', 'id 必填')
      const rec = domain.table('setting').get(id)
      if (!rec) return fail('SETTING_NOT_FOUND', `设定 ${id} 不存在`)
      const raw = body.visibleFromVolume
      const next = { ...rec, updatedAt: Date.now() }
      if (raw == null) {
        delete next.visibleFromVolume
      } else {
        if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 99) {
          return fail('INVALID_REQUEST', '卷号需为 1–99 的整数（留空 = 全书可见）')
        }
        next.visibleFromVolume = raw
      }
      await domain.table('setting').put(next.id, next)
      return json({ ok: true, data: { id: next.id, visibleFromVolume: next.visibleFromVolume ?? null } })
    }),

    // ---------------- 章节 ----------------

    // 章列表（不含正文，正文按章拉取）
    route('/api/writer/chapters', ['GET'], async (request) => {
      const bookId = queryOf(request).get('bookId')
      getBook(domain, bookId)
      const list = [...chapters.entries()].map(([, v]) => v)
        .filter(c => c.bookId === bookId)
        .sort((a, b) => a.no - b.no)
        .map(c => ({ ...c, content: undefined }))
      return json({ ok: true, data: list })
    }),

    route('/api/writer/chapter', ['GET'], async (request) => {
      const q = queryOf(request)
      const bookId = q.get('bookId')
      const no = Number(q.get('no'))
      if (!bookId || !Number.isInteger(no) || no <= 0) return fail('INVALID_REQUEST', 'bookId 与 no 必填')
      getBook(domain, bookId)
      return json({ ok: true, data: getChapter(domain, bookId, no) })
    }),

    // 手动保存：旧稿压快照（manual，保留 3）；正文变化后旧摘要标 stale
    route('/api/writer/chapter/save', ['POST'], async (request) => {
      const body = await readJson<{ bookId?: string; no?: number; title?: string; content?: string }>(request) ?? {}
      const book = getBook(domain, body.bookId)
      const no = body.no
      if (typeof no !== 'number' || !Number.isInteger(no) || no <= 0) return fail('INVALID_REQUEST', 'no 必填')
      const beat = book.outline.beats.find(b => b.no === no)
      const ch = getChapter(domain, book.id, no) ?? blankChapter(book.id, no, beat?.title ?? `第${no}章`)
      const next: ChapterRec = { ...ch, updatedAt: Date.now() }
      if (typeof body.title === 'string' && body.title.trim()) next.title = body.title.trim()
      if (typeof body.content === 'string' && body.content !== ch.content) {
        next.content = body.content
        next.words = countWords(body.content)
        next.snapshots = pushSnapshot(ch, 'manual')
        if (ch.summary) next.summaryStale = true
        // 大改（词数波动 >30%）→ 该章出处条目失效，待人工复核
        if (isMajorRewrite(ch.content, body.content)) await markStaleBySource(domain, book.id, no)
      }
      await chapters.put(next.id, next)
      return json({ ok: true, data: next })
    }),

    route('/api/writer/chapter/delete', ['POST'], async (request) => {
      const body = await readJson<{ bookId?: string; no?: number }>(request) ?? {}
      const book = getBook(domain, body.bookId)
      const no = body.no
      if (typeof no !== 'number' || !Number.isInteger(no) || no <= 0) return fail('INVALID_REQUEST', 'no 必填')
      const ch = getChapter(domain, book.id, no)
      if (!ch) return json({ ok: true })
      if (ch.publishState !== 'local') return fail('CHAPTER_PUBLISHED', '该章已进入发布流程，不能删除')
      await chapters.delete(ch.id)
      // 该章出处的设定/伏笔条目失效（内容已不存在，待人工处理）
      await markStaleBySource(domain, book.id, no)
      // beat 回退 drafted → pending
      if (book.outline.beats.find(b => b.no === no)?.status === 'drafted') {
        await books.update(book.id, b => ({
          ...b,
          outline: { ...b.outline, beats: b.outline.beats.map(x => x.no === no && x.status === 'drafted' ? { ...x, status: 'pending' } : x) },
        }))
      }
      return json({ ok: true })
    }),

    // ---------------- LLM 生成（SSE）----------------

    // 大纲类：wizard（新书向导）/ more（卷内续排）/ volume（开新卷）。
    // 产出一律是「提案」：不落库，客户端确认后走 POST /books 或 /book/update。
    route('/api/writer/generate/outline', ['POST'], async (request) => {
      const body = await readJson<SessionBody & {
        kind?: 'wizard' | 'more' | 'volume'
        genre?: string
        idea?: string
        style?: string
        pace?: string
        bookId?: string
        startNo?: number
        count?: number
      }>(request) ?? {}
      const kind = body.kind ?? 'wizard'
      let title = '新书向导'
      let prompt = ''
      let withVolume = false
      if (kind === 'wizard') {
        if (!body.genre?.trim() || !body.idea?.trim()) return fail('INVALID_REQUEST', 'genre 与 idea 必填')
        title = `新书向导：${body.idea.trim().slice(0, 12)}`
        prompt = buildWizardPrompts({ genre: body.genre.trim(), idea: body.idea.trim(), style: body.style ?? '', pace: body.pace ?? '' })
      } else {
        const book = getBook(domain, body.bookId)
        const maxNo = book.outline.beats.reduce((m, b) => Math.max(m, b.no), 0)
        const startNo = typeof body.startNo === 'number' && body.startNo > 0 ? Math.floor(body.startNo) : maxNo + 1
        const count = Math.min(Math.max(Math.floor(body.count ?? 12), 1), 30)
        const opens = openForeshadowLines(domain, book.id)
        if (kind === 'more') {
          title = `续排章纲：${book.name}`
          prompt = buildMoreBeatsPrompts({
            bookName: book.name,
            genre: book.genre,
            logline: book.outline.logline,
            coreConflict: book.outline.coreConflict,
            memorySummary: book.memorySummary,
            recentBeats: book.outline.beats.slice(-5)
              .map(b => `- 第${b.no}章《${b.title}》：${b.beat}${b.status !== 'pending' ? '（已成稿）' : ''}`),
            openForeshadows: opens,
            startNo,
            count,
          })
        } else {
          withVolume = true
          title = `开新卷：${book.name}`
          prompt = buildNewVolumePrompts({
            bookName: book.name,
            genre: book.genre,
            logline: book.outline.logline,
            coreConflict: book.outline.coreConflict,
            memorySummary: book.memorySummary,
            recentBeats: [],
            openForeshadows: opens,
            startNo,
            count: 12,
            volumeIndex: book.outline.volumes.length + 1,
            finishedVolumes: book.outline.volumes.map(v => `第${v.index}卷《${v.title}》：${v.summary}`),
          })
        }
      }
      const stream = new ReadableStream({
        async start(controller) {
          const enc = new TextEncoder()
          let closed = false
          const send = (data: object): void => {
            if (closed) return
            try { controller.enqueue(enc.encode(sseEvent(data))) } catch { /* 流已断 */ }
          }
          try {
            const t0 = Date.now()
            const result = await runSessionSse(sessionCtrl(), send, {
              title, prompt, signal: request.signal, sessionId: body.sessionId, baseline: body.baseline,
              task: 'utility', selection: resolveModelRef('utility', domain, config),
            })
            const proposal: WizardProposal | BeatsProposal | null = kind === 'wizard'
              ? parseWizardProposal(result.text)
              : parseBeatsProposal(result.text, withVolume)
            if (result.failure || !proposal) {
              const info = result.failure ?? resolveLlmError('MALFORMED_RESPONSE')
              void writeLog(domain, { bookId: body.bookId ?? '', stage: 'beats', ok: false, ms: Date.now() - t0, err: info.code })
              send({ type: 'error', code: info.code, message: info.zh, action: info.action })
            } else {
              void writeLog(domain, { bookId: body.bookId ?? '', stage: 'beats', ok: true, ms: Date.now() - t0 })
              send({ type: 'done', proposal, sessionId: result.sessionId, baseline: result.baseline })
            }
          } catch (err) {
            const ext = err as { code?: unknown }
            send({
              type: 'error',
              code: typeof ext?.code === 'string' ? ext.code : 'SERVER',
              message: err instanceof Error ? err.message : String(err),
            })
          } finally {
            closed = true
            controller.close()
          }
        },
      })
      return sseResponse(stream)
    }),

    // 逐章生成（plan §4.2 装配 + 质量闸）：
    // 成功 → 快照旧稿、写新稿、beat pending→drafted、done{chapter,quality}；
    // 失败但有部分文本 → 同样落稿（可续写），发 error{partial:true}。
    route('/api/writer/generate/chapter', ['POST'], async (request) => {
      const body = await readJson<SessionBody & { bookId?: string; no?: number; refs?: string[] }>(request) ?? {}
      const book = getBook(domain, body.bookId)
      const no = body.no
      if (typeof no !== 'number' || !Number.isInteger(no) || no <= 0) return fail('INVALID_REQUEST', 'no 必填')
      if (!book.outline.beats.some(b => b.no === no)) return fail('BEAT_MISSING', `大纲里没有第 ${no} 章的 beat，请先续排章纲`)
      const stream = new ReadableStream({
        async start(controller) {
          const enc = new TextEncoder()
          let closed = false
          const send = (data: object): void => {
            if (closed) return
            try { controller.enqueue(enc.encode(sseEvent(data))) } catch { /* 流已断 */ }
          }
          try {
            const out = await generateChapterCore({
              domain, ctrl: sessionCtrl(), send, signal: request.signal,
              sessionId: body.sessionId, baseline: body.baseline, bookId: book.id, no, refs: body.refs,
              selection: resolveModelRef('write', domain, config),
            })
            if (out.status === 'error') {
              send({ type: 'error', code: out.info.code, message: out.info.zh, action: out.info.action, partial: out.changed })
            } else {
              send({ type: 'done', chapter: out.chapter, quality: out.quality, sessionId: out.sessionId, baseline: out.baseline })
            }
          } catch (err) {
            const ext = err as { code?: unknown }
            send({
              type: 'error',
              code: typeof ext?.code === 'string' ? ext.code : 'SERVER',
              message: err instanceof Error ? err.message : String(err),
            })
          } finally {
            closed = true
            controller.close()
          }
        },
      })
      return sseResponse(stream)
    }),

    // ---------------- 一键成书（批量）----------------

    // 自动循环：续排章纲 → 逐章生成（词数/钩子不达标重试 1 次）→ 定稿回写
    // → 记忆自动入册。任务脱离页面常驻：断线只取消订阅，重进页面可接回进度；
    // 已 finalized 的章直接跳过 → 天然断点续跑。
    route('/api/writer/generate/book', ['POST'], async (request) => {
      const body = await readJson<{ bookId?: string; target?: number; from?: number; autoMemory?: boolean; refs?: string[] }>(request) ?? {}
      const book = getBook(domain, body.bookId)
      const target = Math.min(Math.max(Math.floor(body.target ?? 100), 1), 300)
      // 区间起点：默认 1；越界收敛到 [1, target]（from > target 时收为 target）
      const from = Math.min(Math.max(Math.floor(body.from ?? 1), 1), target)
      const autoMemory = body.autoMemory !== false
      // 同一本书已有任务在跑 → 直接接上（重复点击 / 刷新页面都幂等），不新开
      const current = bookJobs.get(book.id)
      let job: BookJob
      if (current && !current.done) {
        job = current
      } else {
        job = {
          bookId: book.id, target, from, autoMemory, refs: body.refs,
          signal: new AbortController(), startedAt: Date.now(),
          frames: [], subscribers: new Set(), done: false,
        }
        bookJobs.set(book.id, job)
        // 执行体脱离本次请求：页面断线只断开订阅，生成继续跑
        void (async () => {
          const request = { signal: job.signal.signal }
          const send = (data: object): void => emitBookJob(job, data as Record<string, unknown>)
          let generated = 0
          let skipped = 0
          let words = 0
          let failures = 0
          // 质量不达标跳过的章数（不计入 failStreak，避免文风问题误杀整卷任务）
          let qualityFailures = 0
          // 按任务分模型（plan ③）：正文 / 辅助；未配置则为 undefined（沿用默认模型）
          const writeRef = resolveModelRef('write', domain, config)
          const utilityRef = resolveModelRef('utility', domain, config)
          // 连续失败熔断：单章故障只跳过不计致命，连败 3 章大概率系统性问题（quota/服务），才终止
          const FAIL_STREAK_LIMIT = 3
          let failStreak = 0
          try {
            const already = getBook(domain, book.id).outline.beats
              .filter(b => b.no >= from && b.no <= target && b.status === 'finalized').length
            send({ type: 'plan', target, from, already })
            for (let no = from; no <= target; no++) {
              if (request.signal.aborted) break
              // 每轮取新书态（续纲会改 outline）
              let cur = getBook(domain, book.id)
              let beat = cur.outline.beats.find(b => b.no === no)
              // 缺纲：自动续排（复用 outline/more 的 prompt 与 appendBeats 合并语义）
              if (!beat) {
                const maxNo = cur.outline.beats.reduce((m, b) => Math.max(m, b.no), 0)
                const count = Math.min(Math.max(target - maxNo, 1), 30)
                send({ type: 'beats/start', from: maxNo + 1, count })
                const t0 = Date.now()
                const result = await askSession(sessionCtrl(), {
                  title: `续排章纲：${cur.name}`,
                  prompt: buildMoreBeatsPrompts({
                    bookName: cur.name,
                    genre: cur.genre,
                    logline: cur.outline.logline,
                    coreConflict: cur.outline.coreConflict,
                    memorySummary: cur.memorySummary,
                    recentBeats: cur.outline.beats.slice(-5)
                      .map(b => `- 第${b.no}章《${b.title}》：${b.beat}${b.status !== 'pending' ? '（已成稿）' : ''}`),
                    openForeshadows: openForeshadowLines(domain, cur.id),
                    startNo: maxNo + 1,
                    count,
                  }),
                  signal: request.signal,
                  task: 'utility',
                  selection: utilityRef,
                })
                const proposal = result.failure ? null : parseBeatsProposal(result.text, false)
                if (!proposal || proposal.beats.length === 0) {
                  if (request.signal.aborted) break
                  const info = result.failure ?? resolveLlmError('MALFORMED_RESPONSE')
                  void writeLog(domain, { bookId: cur.id, stage: 'beats', ok: false, ms: Date.now() - t0, model: result.model ?? modelLabel(utilityRef), err: info.code })
                  send({ type: 'error', code: info.code, message: `续排章纲失败：${info.zh}`, fatal: true })
                  break
                }
                void writeLog(domain, { bookId: cur.id, stage: 'beats', ok: true, ms: Date.now() - t0, model: result.model ?? modelLabel(utilityRef) })
                const before = cur.outline.beats.length
                await books.update(cur.id, bk => {
                  const existing = new Set(bk.outline.beats.map(x => x.no))
                  const addition = proposal.beats
                    .filter(x => x && typeof x.no === 'number' && typeof x.beat === 'string' && !existing.has(x.no))
                    .map(x => ({
                      no: x.no,
                      title: normBeatTitle(x.title, x.no),
                      beat: x.beat as string,
                      hook: x.hook?.trim() || '章末留钩子',
                      promise: x.promise?.trim() || undefined,
                      uncertainty: x.uncertainty?.trim() || undefined,
                      payoffOf: typeof x.payoffOf === 'number' && x.payoffOf > 0 ? Math.floor(x.payoffOf) : undefined,
                      isCool: x.isCool === true,
                      isClimax: x.isClimax === true,
                      status: 'pending' as const,
                    }))
                  return {
                    ...bk,
                    outline: { ...bk.outline, beats: [...bk.outline.beats, ...addition].sort((a, y) => a.no - y.no) },
                  }
                })
                cur = getBook(domain, book.id)
                send({ type: 'beats/done', added: cur.outline.beats.length - before })
                beat = cur.outline.beats.find(b => b.no === no)
                if (!beat) {
                  send({ type: 'error', code: 'BEATS_MISMATCH', message: `续纲后仍没有第 ${no} 章的 beat，停止`, fatal: true })
                  break
                }
              }
              // 已定稿 → 跳过（断点续跑）
              if (beat.status === 'finalized') {
                skipped++
                send({ type: 'chapter/skip', no, index: no, target })
                continue
              }
              // 已成稿且有正文（上次定稿失败）→ 不重写，直接补定稿
              const existingCh = getChapter(domain, book.id, no)
              const needGen = !(beat.status === 'drafted' && existingCh != null && existingCh.content.trim() !== '')
              let retried = 0
              /** 质量门槛：低于 config.quality.minGrade 才返工（默认 silver，即 bronze/reject 返工）。 */
              const minRank = GRADE_RANK[config.quality.minGrade]
              if (needGen) {
                send({ type: 'chapter/start', no, title: beat.title, index: no, target })
                // 同章重试沿用会话（LLM 可见上一稿）；跨章新会话（prompt 自带前情装配）
                let chSess: { sessionId?: string; baseline?: number } = {}
                let out: GenerateChapterOutcome | null = null
                let grade: QualityGrade | null = null
                let repair: { grade: QualityGrade; issues: QualityIssue[] } | undefined
                let rewriteCount = 0
                let errorRetries = 0
                let verdict: 'accept' | 'reject' | 'fail' = 'fail'
                while (true) {
                  if (request.signal.aborted) break
                  try {
                    out = await generateChapterCore({
                      domain, ctrl: sessionCtrl(), send: () => {}, signal: request.signal,
                      sessionId: chSess.sessionId, baseline: chSess.baseline, bookId: cur.id, no,
                      refs: body.refs, repair, selection: writeRef,
                    })
                  } catch {
                    // 网络抖动等瞬时异常按失败处理，不毁掉整卷任务
                    if (request.signal.aborted) break
                    out = null
                  }
                  if (out) chSess = { sessionId: out.sessionId ?? undefined, baseline: out.baseline }
                  if (request.signal.aborted) break
                  if (!out || out.status === 'error') {
                    // 硬失败（空响应/LLM 错误）：瞬时异常最多补跑 1 次
                    if (errorRetries < 1) {
                      errorRetries++
                      retried = rewriteCount + errorRetries
                      send({ type: 'chapter/retry', no, reason: out?.info.code ?? 'SERVER', grade, attempt: retried })
                      await sleep(1500, request.signal)
                      continue
                    }
                    verdict = 'fail'
                    break
                  }
                  grade = out.quality.grade
                  // 字数硬闸：低于目标章字数 80% 视为未完成（与分级无关，一并进定向重写）
                  const wordsFloor = Math.max(1000, Math.floor(cur.chapterWords * 0.8))
                  const wordsOk = out.quality.words >= wordsFloor
                  // 达标即接受；否则按 GRADE_POLICIES 做定向重写（repair 带上一稿 issues）
                  if (GRADE_RANK[grade] >= minRank && wordsOk) {
                    verdict = 'accept'
                    break
                  }
                  const budget = Math.min(GRADE_POLICIES[grade].maxRewrites, config.quality.maxRewrites)
                  if (rewriteCount >= budget) {
                    // 预算用尽：策略可接受且字数落到 70% 兜底线以上 → 接受，否则跳过本章
                    const tolerable = GRADE_POLICIES[grade].accept
                      && out.quality.words >= Math.max(1000, Math.floor(cur.chapterWords * 0.7))
                    verdict = tolerable ? 'accept' : 'reject'
                    break
                  }
                  rewriteCount++
                  retried = rewriteCount
                  repair = {
                    grade,
                    issues: wordsOk ? out.quality.issues : [...out.quality.issues, {
                      level: 'warn', code: 'WORDS_SHORT',
                      message: `正文仅 ${out.quality.words} 字，未达下限 ${wordsFloor} 字：扩写情节、动作与对话（禁止注水），不要提前收束本章`,
                    }],
                  }
                  send({ type: 'chapter/retry', no, reason: wordsOk ? grade : 'WORDS_SHORT', grade, attempt: rewriteCount })
                  await sleep(1500, request.signal)
                }
                if (request.signal.aborted) break
                if (verdict === 'reject') {
                  // 质量不达标跳过：计 qualityFailures，不进入 failStreak 熔断（避免文风问题误杀整卷）
                  qualityFailures++
                  send({
                    type: 'chapter/reject', no, grade,
                    words: out?.status === 'ok' ? out.quality.words : 0,
                    issues: out?.status === 'ok' ? out.quality.issues.length : 0,
                    index: no, target,
                  })
                  send({ type: 'chapter/skip', no, index: no, target, reason: 'QUALITY_REJECT' })
                  continue
                }
                if (verdict === 'fail' || !out || out.status !== 'ok') {
                  failures++
                  failStreak++
                  const failed = out && out.status === 'error' ? out : null
                  const code = failed?.info.code ?? 'SERVER'
                  const zh = failed?.info.zh ?? '未知错误'
                  if (failStreak >= FAIL_STREAK_LIMIT) {
                    send({ type: 'error', code, message: `连续 ${failStreak} 章失败（第 ${no} 章：${zh}），暂停任务；已完成的章已保存，稍后可继续`, fatal: true })
                    break
                  }
                  send({ type: 'error', code, message: `第 ${no} 章生成失败：${zh}，跳过继续`, fatal: false })
                  continue
                }
                generated++
                words += out.quality.words
                failStreak = 0
                if (rewriteCount > 0) {
                  send({ type: 'chapter/accept', no, grade, acceptedAfterRewrites: rewriteCount, words: out.quality.words, index: no, target })
                }
                send({
                  type: 'chapter/done', no, words: out.quality.words,
                  hookOk: out.chapter.hookOk, issues: out.quality.issues.length,
                  retried, grade, index: no, target,
                })
              }
              if (request.signal.aborted) break
              // 定稿回写 + 记忆自动入册（单章失败不致命，继续下一章；连败才熔断）
              send({ type: 'finalize/start', no })
              let fout: FinalizeChapterOutcome
              try {
                fout = await finalizeChapterCore({
                  domain, ctrl: sessionCtrl(), signal: request.signal, bookId: cur.id, no,
                  selection: utilityRef,
                })
              } catch (err) {
                if (request.signal.aborted) break
                failures++
                failStreak++
                if (failStreak >= FAIL_STREAK_LIMIT) {
                  send({ type: 'error', code: 'SERVER', message: `连续 ${failStreak} 章失败（第 ${no} 章定稿：${err instanceof Error ? err.message : String(err)}），暂停任务；已完成的章已保存，稍后可继续`, fatal: true })
                  break
                }
                send({ type: 'finalize/fail', no, code: 'SERVER', message: err instanceof Error ? err.message : String(err) })
                continue
              }
              if (fout.status === 'fail') {
                failures++
                failStreak++
                if (failStreak >= FAIL_STREAK_LIMIT) {
                  send({ type: 'error', code: fout.info.code, message: `连续 ${failStreak} 章失败（第 ${no} 章定稿：${fout.info.zh}），暂停任务；已完成的章已保存，稍后可继续`, fatal: true })
                  break
                }
                send({ type: 'finalize/fail', no, code: fout.info.code, message: fout.info.zh })
                continue
              }
              failStreak = 0
              let applied = 0
              if (autoMemory) {
                for (const item of fout.items) {
                  try {
                    await applyPendingRec(domain, item)
                    applied++
                  } catch { /* 单条失败不阻塞成书 */ }
                }
              }
              send({ type: 'finalize/done', no, applied, total: fout.items.length, paid: fout.paidForeshadows.length })
              // 记忆滚动压缩（每累积 5 章一次；失败 fail-soft，不阻塞成书）
              if (autoMemory && !request.signal.aborted) {
                try {
                  const cres = await compressMemory({
                    domain, ctrl: sessionCtrl(), signal: request.signal, bookId: book.id,
                    selection: utilityRef,
                  })
                  if (cres.ok) send({ type: 'memory/compress', throughNo: cres.throughNo })
                } catch { /* 压缩失败不阻塞成书 */ }
              }
            }
            // 全部定稿 → 收官
            let finished = false
            if (!request.signal.aborted) {
              const fin = getBook(domain, book.id)
              const inRange = fin.outline.beats.filter(b => b.no >= 1 && b.no <= target)
              if (inRange.length >= target && inRange.every(b => b.status === 'finalized')) {
                if (fin.status !== 'finished') {
                  await books.update(book.id, b => ({ ...b, status: 'finished', updatedAt: Date.now() }))
                }
                finished = true
              }
            }
            send({ type: 'done', target, generated, skipped, words, failures, qualityFailures, aborted: request.signal.aborted, finished })
          } catch (err) {
            if (request.signal.aborted) {
              send({ type: 'done', target, generated, skipped, words, failures, qualityFailures, aborted: true, finished: false })
            } else {
              const ext = err as { code?: unknown }
              send({
                type: 'error',
                code: typeof ext?.code === 'string' ? ext.code : 'SERVER',
                message: err instanceof Error ? err.message : String(err),
                fatal: true,
              })
              send({ type: 'done', target, generated, skipped, words, failures, qualityFailures, aborted: false, finished: false })
            }
          } finally {
            // 兜底：任何异常路径都补一发 done，避免订阅者挂死
            if (!job.done) {
              send({ type: 'done', target, generated, skipped, words, failures, qualityFailures, aborted: job.signal.signal.aborted, finished: false })
            }
          }
        })()
      }
      return bookJobSse(job, request)
    }),

    route('/api/writer/generate/book/follow', ['GET'], async (request) => {
      const job = bookJobs.get(queryOf(request).get('bookId') ?? '')
      if (!job) return fail('NO_JOB', '没有正在运行或刚结束的一键成书任务')
      return bookJobSse(job, request)
    }),

    route('/api/writer/generate/book/status', ['GET'], async (request) => {
      const job = bookJobs.get(queryOf(request).get('bookId') ?? '')
      if (!job) return json({ ok: true, data: { running: false } })
      return json({ ok: true, data: { running: !job.done, target: job.target, startedAt: job.startedAt } })
    }),

    route('/api/writer/generate/book/stop', ['POST'], async (request) => {
      const body = await readJson<{ bookId?: string }>(request) ?? {}
      const job = bookJobs.get(body.bookId ?? '')
      if (!job || job.done) return json({ ok: true, data: { stopped: false } })
      job.signal.abort()
      return json({ ok: true, data: { stopped: true } })
    }),

    // 定稿回写（JSON 路由）：提取 → pending 待确认区（人工确认才入册，fail-closed）。
    // LLM 失败走 {ok:true,data:{fail,...}} 保留会话句柄，客户端可重试。
    route('/api/writer/chapter/finalize', ['POST'], async (request) => {
      const body = await readJson<SessionBody & { bookId?: string; no?: number }>(request) ?? {}
      const book = getBook(domain, body.bookId)
      const no = body.no
      if (typeof no !== 'number' || !Number.isInteger(no) || no <= 0) return fail('INVALID_REQUEST', 'no 必填')
      const ch = getChapter(domain, book.id, no)
      if (!ch || ch.content.trim() === '') return fail('CHAPTER_EMPTY', '本章还没有正文，无法定稿')
      const out = await finalizeChapterCore({
        domain, ctrl: sessionCtrl(), signal: request.signal,
        sessionId: body.sessionId, baseline: body.baseline, bookId: book.id, no,
        selection: resolveModelRef('utility', domain, config),
      })
      if (out.status === 'fail') {
        return json({ ok: true, data: { fail: out.info, sessionId: out.sessionId, baseline: out.baseline } })
      }
      return json({
        ok: true,
        data: { pending: out.items, extract: out.extract, paidForeshadows: out.paidForeshadows, sessionId: out.sessionId, baseline: out.baseline },
      })
    }),

    // ---------------- 历史摘要补全（summary-only 回填） ----------------

    /** 摘要缺口：前端据它决定「还有多少章没摘要 / 多少章待复核」。 */
    route('/api/writer/chapter/summary-gap', ['GET'], async (request) => {
      const book = getBook(domain, queryOf(request).get('bookId'))
      const gap = summarizeGap(backfillRowsOf(domain, book.id))
      const running = summaryRuntimes.get(book.id)
      return json({
        ok: true,
        data: {
          ...gap,
          running: running
            ? { total: running.total, done: running.done, failed: running.failed, currentNo: running.currentNo, startedAt: running.startedAt }
            : null,
        },
      })
    }),

    /**
     * POST /api/writer/chapter/summary-backfill —— 历史章摘要批量补全（SSE 进度）。
     *
     * 只补摘要：不产待确认条目、不改 beat 状态、不销伏笔账、不动全局滚动摘要
     * （回填历史章时覆盖 memorySummary，等于把「全书前情」退化成「最后一章摘要」）。
     * 一章一次 LLM 调用、串行跑——并发只会互相抢额度且日志串号。
     * 可中断：断开或点「停止」立即中止当前调用；已写入的章保留，重跑自动从缺口继续（幂等）。
     */
    route('/api/writer/chapter/summary-backfill', ['POST'], async (request) => {
      const body = await readJson<SessionBody & {
        bookId?: string
        from?: number
        to?: number
        /** true = 已有摘要也重补（全量重跑）。 */
        force?: boolean
        limit?: number
      }>(request) ?? {}
      const book = getBook(domain, body.bookId)
      const running = summaryRuntimes.get(book.id)
      if (running) {
        return sseSingleFrame({
          type: 'error',
          code: 'BUSY',
          message: `这本书正在补摘要（已完成 ${running.done}/${running.total}${running.currentNo != null ? `，正在第 ${running.currentNo} 章` : ''}），请等它结束`,
        })
      }
      const rows = backfillRowsOf(domain, book.id)
      const limit = Math.min(Math.max(Math.floor(body.limit ?? SUMMARY_BATCH_MAX), 1), SUMMARY_BATCH_MAX)
      const noFilter = { from: body.from, to: body.to, force: body.force === true }
      const nos = pickSummaryTargets(rows, { ...noFilter, limit })
      if (nos.length === 0) {
        return sseSingleFrame({
          type: 'done', done: 0, failed: 0, remaining: 0, total: rows.filter(r => r.hasContent).length,
          elapsedMs: 0, stopped: false, message: '没有待补的章节摘要',
        })
      }
      const titleByNo = new Map(rows.map(r => [r.no, r.title]))
      const stream = new ReadableStream({
        async start(controller) {
          const enc = new TextEncoder()
          let closed = false
          const send = (data: object): void => {
            if (closed) return
            try { controller.enqueue(enc.encode(sseEvent(data))) } catch { closed = true }
          }
          const ping = setInterval(() => send({ type: 'ping', ts: Date.now() }), 15000)
          const startedAt = Date.now()
          // 本地中止信号：随客户端断连，也能被服务端主动触发，让正在跑的 LLM 立刻中断
          const ctrl = new AbortController()
          const onClientAbort = (): void => ctrl.abort()
          request.signal.addEventListener('abort', onClientAbort)
          let done = 0
          let failed = 0
          const runtime: SummaryRuntime = {
            bookId: book.id,
            startedAt,
            total: nos.length,
            done: 0,
            failed: 0,
            currentNo: null,
            stop: () => ctrl.abort(),
          }
          summaryRuntimes.set(book.id, runtime)
          const gapBefore = summarizeGap(rows, noFilter)
          send({
            type: 'start',
            total: nos.length,
            nos,
            remaining: Math.max(0, gapBefore.pending - nos.length),
            message: `本次补 ${nos.length} 章（待补共 ${gapBefore.pending} 章）`,
          })
          try {
            for (let i = 0; i < nos.length; i++) {
              if (ctrl.signal.aborted) break
              const no = nos[i]
              runtime.currentNo = no
              send({ type: 'chapter/start', no, index: i + 1, total: nos.length, title: titleByNo.get(no) ?? '' })
              const out = await summarizeChapterCore({
                domain,
                ctrl: sessionCtrl(),
                signal: ctrl.signal,
                bookId: book.id,
                no,
                selection: resolveModelRef('utility', domain, config),
              })
              // 中止导致的失败不计入失败数（否则「我点了停止」会显示成一堆错误）
              if (out.status === 'ok') {
                done++
                runtime.done = done
                send({ type: 'chapter/done', no, index: i + 1, total: nos.length, chars: out.summary.length, ms: out.ms })
              } else if (!ctrl.signal.aborted) {
                failed++
                runtime.failed = failed
                send({
                  type: 'chapter/fail', no, index: i + 1, total: nos.length,
                  code: out.info.code, message: `${out.info.zh}：${out.info.action}`,
                })
              }
            }
          } finally {
            runtime.currentNo = null
            clearInterval(ping)
            request.signal.removeEventListener('abort', onClientAbort)
            summaryRuntimes.delete(book.id)
            // 收尾重算缺口：中断时也能如实说「还剩多少章」
            const gap = summarizeGap(backfillRowsOf(domain, book.id))
            send({
              type: 'done',
              done,
              failed,
              remaining: gap.pending,
              total: gap.total,
              elapsedMs: Date.now() - startedAt,
              stopped: ctrl.signal.aborted,
            })
            try { controller.close() } catch { /* 已关 */ }
          }
        },
      })
      return sseResponse(stream)
    }),

    /**
     * POST /api/writer/memory/rebuild —— 按现有章节摘要重建「全局前情摘要」（SSE 进度）。
     *
     * 补完章摘要之后仍然缺的一步：滚动压缩只吃「memoryThroughChapter 之后新增的章」，
     * 历史章从没被压过时全局摘要永远是空的，P2 层「全局前情」也就一直空着。
     * 覆盖 book.memorySummary（作者手改过的内容会被替换，前端做了二次确认）。
     */
    route('/api/writer/memory/rebuild', ['POST'], async (request) => {
      const body = await readJson<SessionBody & { bookId?: string }>(request) ?? {}
      const book = getBook(domain, body.bookId)
      const stream = new ReadableStream({
        async start(controller) {
          const enc = new TextEncoder()
          let closed = false
          const send = (data: object): void => {
            if (closed) return
            try { controller.enqueue(enc.encode(sseEvent(data))) } catch { closed = true }
          }
          const ping = setInterval(() => send({ type: 'ping', ts: Date.now() }), 15000)
          const ctrl = new AbortController()
          const onClientAbort = (): void => ctrl.abort()
          request.signal.addEventListener('abort', onClientAbort)
          try {
            const out = await rebuildGlobalSummary({
              domain,
              ctrl: sessionCtrl(),
              signal: ctrl.signal,
              bookId: book.id,
              selection: resolveModelRef('utility', domain, config),
              onStep: (message, index, total) => send({ type: 'step', message, index, total }),
            })
            if (!out.ok) {
              send({ type: 'error', code: out.info.code, message: `${out.info.zh}：${out.info.action}` })
            } else {
              send({
                type: 'done',
                throughNo: out.throughNo,
                chapters: out.chapters,
                batches: out.batches,
                chars: out.summary.length,
                stopped: ctrl.signal.aborted,
              })
            }
          } catch (err) {
            send({ type: 'error', code: 'SERVER', message: err instanceof Error ? err.message : String(err) })
          } finally {
            clearInterval(ping)
            request.signal.removeEventListener('abort', onClientAbort)
            try { controller.close() } catch { /* 已关 */ }
          }
        },
      })
      return sseResponse(stream)
    }),

    // 记忆确认：approve=false 仅删除；approve=true 按 kind 入册后删除。
    route('/api/writer/memory/confirm', ['POST'], async (request) => {
      const body = await readJson<{ pendingId?: string; approve?: boolean }>(request) ?? {}
      if (!body.pendingId) return fail('INVALID_REQUEST', '缺少 pendingId')
      const pending = pendings.get(body.pendingId) as PendingRec | null
      if (!pending) return fail('INVALID_REQUEST', '待确认条目不存在（可能已确认过）')
      if (body.approve === false) {
        await pendings.delete(pending.id)
        return json({ ok: true, data: { applied: null, skipped: [] } })
      }
      const skipped = await applyPendingRec(domain, pending)
      return json({ ok: true, data: { applied: pending.kind, skipped } })
    }),

    // ---------------- 记忆复核（二期 §11.4：stale 不能只标不管）----------------

    /**
     * POST /api/writer/memory/review —— 复核一条「待复核」记忆。
     *
     * 定稿回写发现出处章被重写/大改时会给条目标 `stale:true`，召回随之降级为
     * 「仅名称 + 待复核」。此前只有标记没有出口：标记上去就再也摘不掉，等于永久降级。
     *
     * - `action:'keep'`：维持原记录，只清标记（作者判断旧记忆仍成立）
     * - `action:'refresh'`：按出处章**当前正文**重提取这一条（一次 LLM），更新摘要/摘录后清标记
     *
     * fail-closed：refresh 拿不到可用正文、或模型没给出可解析结论时**不清标记、不改记忆**，
     * 如实返回失败原因——宁可继续挂着，也不让作者以为已经核过了。
     */
    route('/api/writer/memory/review', ['POST'], async (request) => {
      const body = await readJson<SessionBody & {
        bookId?: string
        kind?: 'setting' | 'foreshadow'
        id?: string
        action?: 'keep' | 'refresh'
      }>(request) ?? {}
      const book = getBook(domain, body.bookId)
      const kind = body.kind
      if (kind !== 'setting' && kind !== 'foreshadow') return fail('INVALID_REQUEST', 'kind 必须是 setting 或 foreshadow')
      const id = body.id
      if (!id) return fail('INVALID_REQUEST', 'id 必填')
      const action = body.action
      if (action !== 'keep' && action !== 'refresh') return fail('INVALID_REQUEST', 'action 必须是 keep 或 refresh')

      // 先取公共字段；写回时按表各自重新取一次，避免联合类型把两张表糊在一起。
      const ctx = kind === 'setting'
        ? (() => {
          const r = domain.table('setting').get(id)
          return r
            ? { bookId: r.bookId, name: r.name, summary: r.summary, quote: r.quote, sourceChapterNo: r.sourceChapterNo }
            : null
        })()
        : (() => {
          const r = domain.table('foreshadow').get(id)
          return r
            ? { bookId: r.bookId, name: r.desc.slice(0, 20), summary: r.desc, quote: r.quote, sourceChapterNo: r.sourceChapterNo }
            : null
        })()
      if (!ctx) return fail('NOT_FOUND', '这条记录已不存在（可能已被删除）')
      if (ctx.bookId !== book.id) return fail('INVALID_REQUEST', '这条记录不属于该书')
      const label = kind === 'setting' ? '设定' : '伏笔'

      if (action === 'keep') {
        if (kind === 'setting') {
          const r = domain.table('setting').get(id)
          if (!r) return fail('NOT_FOUND', '这条记录已不存在')
          const next = { ...r, updatedAt: Date.now() }
          delete next.stale
          await domain.table('setting').put(next.id, next)
        } else {
          const r = domain.table('foreshadow').get(id)
          if (!r) return fail('NOT_FOUND', '这条记录已不存在')
          const next = { ...r }
          delete next.stale
          await domain.table('foreshadow').put(next.id, next)
        }
        return json({ ok: true, data: { kind, id, action: 'keep', state: 'same', note: '已确认维持原记录，待复核标记已清除' } })
      }

      // refresh：必须有出处章与正文，否则只能选「维持原记录」——不猜、不凭空重写。
      const no = ctx.sourceChapterNo
      if (typeof no !== 'number') {
        return fail('NO_SOURCE', `这条${label}没有记录出处章号，无法按正文重提取；请选择「维持原记录」`)
      }
      const ch = getChapter(domain, book.id, no)
      if (!ch || ch.content.trim() === '') {
        return fail('CHAPTER_EMPTY', `第 ${no} 章正文为空（可能已删稿），无法重提取；请选择「维持原记录」`)
      }
      // 复核只需要读到相关段落，不必整章：8000 字足够覆盖，也省 token。
      const content = ch.content.length > 8000 ? ch.content.slice(0, 8000) : ch.content
      const t0 = Date.now()
      const result = await askSession(sessionCtrl(), {
        title: `复核${label}：${ctx.name.slice(0, 12)}`,
        prompt: buildMemoryRefreshPrompts({
          kind,
          name: ctx.name,
          oldSummary: ctx.summary,
          oldQuote: ctx.quote,
          chapterNo: no,
          chapterTitle: ch.title,
          content,
        }),
        signal: request.signal,
        sessionId: body.sessionId,
        baseline: body.baseline,
        task: 'utility',
        selection: resolveModelRef('utility', domain, config),
      })
      const parsed = result.failure ? null : parseMemoryRefreshResult(result.text)
      if (!parsed || !parsed.parsed) {
        const info = result.failure ?? resolveLlmError('MALFORMED_RESPONSE')
        void writeLog(domain, { bookId: book.id, no, stage: 'finalize', ok: false, ms: Date.now() - t0, err: info.code })
        return json({ ok: true, data: { fail: info, sessionId: result.sessionId, baseline: result.baseline } })
      }
      const now = Date.now()
      let note = parsed.note ?? ''
      if (parsed.state === 'absent') {
        note = (note ? `${note}；` : '') + `当前正文里没再出现这条${label}（标记已清除，条目保留，是否删除由你决定）`
      }
      if (kind === 'setting') {
        const r = domain.table('setting').get(id)
        if (!r) return fail('NOT_FOUND', '这条记录已不存在')
        const next = { ...r, updatedAt: now }
        delete next.stale
        if (parsed.state === 'updated') {
          if (parsed.summary) next.summary = parsed.summary
          if (parsed.quote) next.quote = parsed.quote
        }
        await domain.table('setting').put(next.id, next)
      } else {
        const r = domain.table('foreshadow').get(id)
        if (!r) return fail('NOT_FOUND', '这条记录已不存在')
        const next = { ...r }
        delete next.stale
        if (parsed.state === 'updated') {
          if (parsed.summary) next.desc = parsed.summary
          if (parsed.quote) next.quote = parsed.quote
        }
        await domain.table('foreshadow').put(next.id, next)
      }
      void writeLog(domain, { bookId: book.id, no, stage: 'finalize', ok: true, ms: Date.now() - t0, model: result.model })
      return json({
        ok: true,
        data: { kind, id, action: 'refresh', state: parsed.state, note, sessionId: result.sessionId, baseline: result.baseline },
      })
    }),

    // ---------------- 审稿合并（二期 §11.5）----------------

    // LLM 审稿：合并「AI 味 + 不确定密度 + 连续性」三类，单次同步 askSession。
    // 第一层（词表/统计粗筛）在生成时已跑；这里做需要上下文与判断的第二层，
    // 结果合并写 chapter.quality.review（issue 带 evidence，block 只留事实错误）。
    route('/api/writer/review', ['POST'], async (request) => {
      const body = await readJson<SessionBody & { bookId?: string; no?: number }>(request) ?? {}
      const book = getBook(domain, body.bookId)
      const no = body.no
      if (typeof no !== 'number' || !Number.isInteger(no) || no <= 0) return fail('INVALID_REQUEST', 'no 必填')
      const ch = getChapter(domain, book.id, no)
      if (!ch || ch.content.trim() === '') return fail('CHAPTER_EMPTY', '本章还没有正文，无法审稿')
      const archetype = resolveArchetype(book.archetype ?? '')
      // 第一层粗筛（按原型指纹校准），统计与词表命中注入审稿 prompt 供校准（不重复报）
      const report = analyzeChapter(ch.content, { chapterNo: no, hookOk: ch.hookOk, fingerprint: archetype?.fingerprint })
      // 近 3 章时间锚与前情摘要（连续性审校依据）
      const recentTimelines: { no: number; anchors: NonNullable<ChapterRec['timeline']> }[] = []
      const recentSummaries: { no: number; summary: string }[] = []
      for (let i = no - 1; i >= Math.max(1, no - 3); i--) {
        const prev = getChapter(domain, book.id, i)
        if (!prev) continue
        if (prev.timeline && prev.timeline.length > 0) recentTimelines.push({ no: i, anchors: prev.timeline })
        if (prev.summary && prev.summary.trim() !== '') recentSummaries.push({ no: i, summary: prev.summary })
      }
      const reviewCtx = buildReviewContext({ content: ch.content, settings: settingsOf(domain, book.id) })
      const prompt = buildReviewPrompts({
        chapterNo: no,
        chapterTitle: ch.title,
        content: ch.content,
        archetype,
        firstLayer: { stats: report.stats, flavorHits: flavorHitsOf(report) },
        settings: reviewCtx.settings.map(s => ({ kind: s.kind, name: s.name, summary: s.summary, knownBy: s.knownBy })),
        otherSettingNames: reviewCtx.otherNames,
        recentTimelines,
        recentSummaries,
      })
      const t0 = Date.now()
      const result = await askSession(sessionCtrl(), {
        title: `审稿：第${no}章`,
        prompt,
        signal: request.signal,
        sessionId: body.sessionId,
        baseline: body.baseline,
        task: 'review',
        selection: resolveModelRef('review', domain, config),
      })
      const review = result.failure ? null : parseReviewResult(result.text)
      if (!review) {
        const info = result.failure ?? resolveLlmError('MALFORMED_RESPONSE')
        void writeLog(domain, { bookId: book.id, no, stage: 'review', ok: false, ms: Date.now() - t0, model: result.model ?? modelLabel(resolveModelRef('review', domain, config)), err: info.code })
        return json({ ok: true, data: { fail: info, sessionId: result.sessionId, baseline: result.baseline } })
      }
      // 合并写回：审稿结果挂 chapter.quality.review；旧稿从无质检底 → 先铺第一层结果
      const blockCount = review.issues.filter(i => i.level === 'block').length
      const warnCount = review.issues.filter(i => i.level === 'warn').length
      const prevQuality = ch.quality as { passed?: unknown } | undefined
      const reviewedAt = Date.now()
      const quality: Record<string, unknown> = {
        ...(prevQuality && typeof prevQuality.passed === 'boolean'
          ? prevQuality
          : (report as unknown as Record<string, unknown>)),
        review: { ...review, blockCount, warnCount, reviewedAt },
      }
      await chapters.put(ch.id, { ...ch, quality, updatedAt: reviewedAt })
      void writeLog(domain, { bookId: book.id, no, stage: 'review', ok: true, ms: reviewedAt - t0, issueCount: review.issues.length, model: result.model ?? modelLabel(resolveModelRef('review', domain, config)) })
      return json({ ok: true, data: { review: { ...review, blockCount, warnCount, reviewedAt }, quality, sessionId: result.sessionId, baseline: result.baseline } })
    }),

    // ---------------- 段级改写（M2，只改选区，不落库） ----------------

    /**
     * POST /api/writer/chapter/rewrite — 改选中段。
     * 只返回改写文本，**不写库**：由编辑器回填到选区、标脏，用户自己决定是否保存
     * （与「重新生成本章」互斥：那条会落稿 + 跑质检）。
     * 锚点（前文末尾/后文开头）从**已保存**正文里按选中文本定位；定位不到
     * （用户改了还没存）就退化成无锚点，而不是拿旧正文硬凑。
     */
    route('/api/writer/chapter/rewrite', ['POST'], async (request) => {
      const body = await readJson<SessionBody & {
        bookId?: string
        no?: number
        text?: string
        instruction?: string
      }>(request) ?? {}
      const book = getBook(domain, body.bookId)
      const no = body.no
      if (typeof no !== 'number' || !Number.isInteger(no) || no <= 0) return fail('INVALID_REQUEST', 'no 必填')
      const text = (body.text ?? '').trim()
      if (text.length < 15) return fail('INVALID_REQUEST', '选中的内容太短（至少 15 字），请多选一段')
      if (text.length > 4000) return fail('INVALID_REQUEST', `选中的内容过长（${text.length} 字，上限 4000 字），请分段改写`)
      const instruction = (body.instruction ?? '').trim()
      if (instruction === '') return fail('INVALID_REQUEST', '请先填改写要求（例如「更紧凑」「加强冲突」）')
      if (instruction.length > 200) return fail('INVALID_REQUEST', '改写要求最多 200 字')
      const ch = getChapter(domain, book.id, no)
      if (!ch) return fail('CHAPTER_MISSING', `第 ${no} 章还不存在`)
      const beat = book.outline.beats.find(b => b.no === no)
      const archetype = resolveArchetype(book.archetype ?? '')

      // 锚点：在已保存正文里找选区；找不到（未保存的改动）就不给锚点
      let before: string | undefined
      let after: string | undefined
      const at = ch.content.indexOf(text)
      if (at >= 0) {
        before = ch.content.slice(Math.max(0, at - 200), at).trim() || undefined
        after = ch.content.slice(at + text.length, at + text.length + 200).trim() || undefined
      }
      // 相关设定：拿选区+锚点当「正文」做一次确定性筛选，只给真正提到的几条
      const ctx = buildReviewContext({
        content: [before ?? '', text, after ?? ''].join('\n'),
        settings: settingsOf(domain, book.id),
        limit: 6,
      })
      const prompt = buildRewritePrompts({
        text,
        instruction,
        chapterNo: no,
        beatText: beat?.beat,
        hookText: beat?.hook,
        before,
        after,
        settings: ctx.settings.map(s => ({ kind: s.kind, name: s.name, summary: s.summary, knownBy: s.knownBy })),
        archetype,
        styleCard: book.styleCard || DEFAULT_STYLE_CARD,
      })

      const t0 = Date.now()
      const selection = resolveModelRef('write', domain, config)
      const result = await askSession(sessionCtrl(), {
        title: `改写：第${no}章`,
        prompt,
        signal: request.signal,
        sessionId: body.sessionId,
        baseline: body.baseline,
        // 改写属于「写正文」，与整章生成共用 write 任务模型（不新增配置项）
        task: 'write',
        selection,
      })
      const out = result.failure ? '' : parseRewriteText(result.text)
      if (out === '') {
        const info = result.failure ?? resolveLlmError('EMPTY_RESPONSE')
        void writeLog(domain, {
          bookId: book.id, no, stage: 'rewrite', ok: false, ms: Date.now() - t0,
          model: result.model ?? modelLabel(selection), ctxChars: prompt.length, err: info.code,
        })
        return json({ ok: true, data: { fail: info, sessionId: result.sessionId, baseline: result.baseline } })
      }
      const words = countWords(out)
      void writeLog(domain, {
        bookId: book.id, no, stage: 'rewrite', ok: true, ms: Date.now() - t0,
        model: result.model ?? modelLabel(selection), ctxChars: prompt.length,
      })
      return json({
        ok: true,
        data: {
          text: out,
          words,
          /** 原文与改写的字数差，前端直接用（不再各自算一遍）。 */
          sourceWords: countWords(text),
          anchored: at >= 0,
          sessionId: result.sessionId,
          baseline: result.baseline,
        },
      })
    }),

    // ---------------- 全书体检（跨章一致性快检） ----------------

    // 逐章快检「与前文/设定的矛盾」（人设/时间线/情节/伏笔/文风漂移）+ 程序侧免费检查
    // （字数明显偏短），SSE 进度。报告落 global KV（只存报告，不动正文/设定/记忆），
    // 中止也保存已检部分；LLM 上下文：设定面 + 近 3 章摘要/时间锚 + 未回收伏笔账。
    route('/api/writer/inspect/book', ['POST'], async (request) => {
      const body = await readJson<{ bookId?: string; from?: number; to?: number }>(request) ?? {}
      const book = getBook(domain, body.bookId)
      // 同一本书只允许一个体检：否则第二个窗口会重复烧额度，且后结束的会覆盖前一次报告。
      const running = inspectRuntimes.get(book.id)
      if (running) {
        return sseSingleFrame({
          type: 'error',
          code: 'BUSY',
          message: `这本书正在体检中（已检 ${running.inspected}/${running.total} 章${running.currentNo != null ? `，正在第 ${running.currentNo} 章` : ''}），请等它结束，或先点「停止」`,
          running: {
            startedAt: running.startedAt,
            total: running.total,
            inspected: running.inspected,
            failed: running.failed,
            issues: running.issues,
            currentNo: running.currentNo,
          },
        })
      }
      const maxNo = book.outline.beats.reduce((m, b) => Math.max(m, b.no), 0)
      const finalized = book.outline.beats.filter(b => b.status === 'finalized').length
      const outlineSig = outlineSignature({ bookChapters: maxNo, finalized, chapterWords: book.chapterWords })
      const from = Math.min(Math.max(Math.floor(body.from ?? 1), 1), Math.max(maxNo, 1))
      const to = Math.min(Math.max(Math.floor(body.to ?? maxNo), from), Math.max(maxNo, 1))
      // 待检章：已定稿且有正文（drafted 章还没定稿，随时可能重写，不检）。
      // 跳过原因分桶统计——前端要能说清「全书多少章、为什么只查了这些」。
      const nos: number[] = []
      const skipped: InspectSkipped = { notFinal: 0, empty: 0, noBeat: 0 }
      for (let n = from; n <= to; n++) {
        const beat = book.outline.beats.find(b => b.no === n)
        if (!beat) { skipped.noBeat++; continue }
        if (beat.status !== 'finalized') { skipped.notFinal++; continue }
        const ch = getChapter(domain, book.id, n)
        if (!ch || ch.content.trim() === '') { skipped.empty++; continue }
        nos.push(n)
      }
      // 未回收伏笔账（一次取，逐章注入；逾期未回收的汇总在 done 帧单独给前端展示）
      const openFores = [...domain.table('foreshadow').entries()]
        .map(([, v]) => v as { bookId: string; desc: string; plantedAt: number; suggestPayoffAt?: number; paidAt?: number })
        .filter(f => f.bookId === book.id && !f.paidAt)
      // 逾期未回收伏笔：全书口径，动辄几百条，只带「逾期最久的前 20 条 + 总数」。
      // 逐章送审时仍用全量 openFores（模型需要完整账本），只有回给前端的那份收窄。
      const staleFores = pickStaleForeshadows(
        openFores.filter(f => f.suggestPayoffAt != null && f.suggestPayoffAt < to),
      )
      const allSettings = settingsOf(domain, book.id)
      const stream = new ReadableStream({
        async start(controller) {
          const enc = new TextEncoder()
          let closed = false
          const send = (data: object): void => {
            if (closed) return
            try { controller.enqueue(enc.encode(sseEvent(data))) } catch { /* 流已断 */ }
          }
          const ping = setInterval(() => send({ type: 'ping', ts: Date.now() }), 15000)
          const startedAt = Date.now()
          const results: InspectChapterRec[] = []
          let issueTotal = 0
          let inspected = 0
          /** 客户端主动停止 / 服务端要求中止 → 报告标 aborted，已检部分照常落库。 */
          let aborted = false
          let report: InspectReportRec | null = null

          // 本地的中止信号：既跟随客户端断连，也能被服务端（清除记录）主动触发，
          // 这样正在跑的 LLM 调用会立刻中断，而不是等它跑完再丢弃。
          const ctrl = new AbortController()
          const onClientAbort = (): void => ctrl.abort()
          request.signal.addEventListener('abort', onClientAbort)
          const runtime: InspectRuntime = {
            bookId: book.id,
            startedAt,
            total: nos.length,
            inspected: 0,
            failed: 0,
            issues: 0,
            currentNo: null,
            stopped: false,
            discard: false,
            stop: mode => {
              runtime.stopped = true
              if (mode === 'discard') runtime.discard = true
              ctrl.abort()
            },
          }
          inspectRuntimes.set(book.id, runtime)
          /** 任何一方要求停：客户端断连 / 服务端停止。 */
          const canceled = (): boolean => ctrl.signal.aborted

          const buildReport = (): InspectReportRec => ({
            bookId: book.id,
            ts: startedAt,
            from,
            to,
            bookChapters: maxNo,
            total: nos.length,
            inspected,
            failed: results.filter(c => !c.ok).length,
            issueCount: issueTotal,
            aborted,
            elapsedMs: Date.now() - startedAt,
            skipped,
            outlineSig,
            // 全量指纹：让「原本没问题、后来被改」的章也能被判定为过期
            chapterHashes: results.filter(c => c.contentHash).map(c => ({ no: c.no, h: c.contentHash as string })),
            modelWarnings: [...new Set(results.flatMap(c => c.warns ?? []))],
            chapters: results,
            staleForeshadows: staleFores.kept.map(f => ({ desc: f.desc, plantedAt: f.plantedAt, suggestPayoffAt: f.suggestPayoffAt })),
            staleForeshadowTotal: staleFores.total,
          })

          /**
           * 单段送审。parsed=false 表示「没拿到可解析的 JSON」，调用方按失败处理并重试，
           * 不再把模型异常静默当成「本章没问题」。
           */
          const askSegment = async (
            no: number,
            ch: ChapterRec,
            reviewCtx: ReturnType<typeof buildReviewContext>,
            recentSummaries: { no: number; summary: string }[],
            recentTimelines: { no: number; anchors: NonNullable<ChapterRec['timeline']> }[],
            segText: string,
            segIndex: number,
            segCount: number,
          ): Promise<{ issues: InspectIssue[]; parsed: boolean; failure?: LlmErrorInfo; model?: string; warns: string[] }> => {
            /** 收 host 侧的控制帧：模型切换失败等提示要跟着本章结果一起回前端。 */
            const warns: string[] = []
            const result = await askSession(sessionCtrl(), {
              title: segCount > 1 ? `体检：第${no}章（${segIndex + 1}/${segCount}段）` : `体检：第${no}章`,
              prompt: buildInspectPrompts({
                bookName: book.name,
                chapterNo: no,
                chapterTitle: ch.title,
                content: segText,
                settings: reviewCtx.settings.map(s => ({ kind: s.kind, name: s.name, summary: s.summary, knownBy: s.knownBy })),
                recentSummaries,
                recentTimelines,
                openForeshadows: openFores.map(f => ({ desc: f.desc, plantedAt: f.plantedAt, suggestPayoffAt: f.suggestPayoffAt })),
                segment: segCount > 1 ? { index: segIndex + 1, count: segCount } : undefined,
              }),
              signal: ctrl.signal,
              task: 'review',
              selection: resolveModelRef('review', domain, config),
            }, frame => {
              const rec = frame as Record<string, unknown>
              if (rec['type'] === 'model/warn' && typeof rec['message'] === 'string') warns.push(rec['message'])
            })
            if (result.failure) return { issues: [], parsed: false, failure: result.failure, model: result.model, warns }
            const parsed = parseInspectResult(result.text)
            return { issues: parsed.issues, parsed: parsed.parsed, model: result.model, warns }
          }

          try {
            send({
              type: 'plan',
              total: nos.length,
              from,
              to,
              bookChapters: maxNo,
              skipped,
              staleCount: staleFores.total,
              segmentChars: INSPECT_SEGMENT_CHARS,
            })

            for (let i = 0; i < nos.length; i++) {
              const no = nos[i]
              if (canceled()) { aborted = true; break }
              const ch = getChapter(domain, book.id, no)
              // 体检过程中章节被删/正文被清空：不能让计数悄悄少一章，显式记成失败章。
              if (!ch || ch.content.trim() === '') {
                const gone: InspectChapterRec = {
                  no,
                  ok: false,
                  failureCode: 'CHAPTER_GONE',
                  failureZh: '体检过程中该章正文被删除或清空',
                  failureAction: '确认章节内容仍在后重新体检本章',
                  ms: 0,
                  words: 0,
                  segments: 0,
                  attempts: 0,
                  issues: [],
                }
                results.push(gone)
                inspected++
                runtime.inspected = inspected
                runtime.failed = results.filter(c => !c.ok).length
                void writeLog(domain, { bookId: book.id, no, stage: 'review', ok: false, ms: 0, issueCount: 0, err: 'CHAPTER_GONE' }).catch(() => {})
                send({ type: 'chapter/done', ...gone, index: i + 1, total: nos.length, issueCount: 0, issueTotal })
                continue
              }
              const segs = splitInspectSegments(ch.content)
              const words = ch.content.replace(/\s/g, '').length
              runtime.currentNo = no
              send({ type: 'chapter/start', no, index: i + 1, total: nos.length, words, segments: segs.length })

              const recentTimelines: { no: number; anchors: NonNullable<ChapterRec['timeline']> }[] = []
              const recentSummaries: { no: number; summary: string }[] = []
              for (let j = no - 1; j >= Math.max(1, no - 3); j--) {
                const prev = getChapter(domain, book.id, j)
                if (!prev) continue
                if (prev.timeline && prev.timeline.length > 0) recentTimelines.push({ no: j, anchors: prev.timeline })
                if (prev.summary && prev.summary.trim() !== '') recentSummaries.push({ no: j, summary: prev.summary })
              }
              const reviewCtx = buildReviewContext({ content: ch.content, settings: allSettings })
              const t0 = Date.now()
              let issues: InspectIssue[] = []
              let failure: LlmErrorInfo | undefined
              let attempts = 0
              let model: string | undefined
              /** host 侧控制帧里的提示（如「审稿模型不可用，已回退默认」）。 */
              const warns: string[] = []

              // 整章审查（含长章分段）+ 失败重试：拿不到可解析结果就重来一次，仍失败则记 ok=false
              for (;;) {
                issues = []
                failure = undefined
                let parsedOk = true
                for (let s = 0; s < segs.length; s++) {
                  if (canceled()) { aborted = true; break }
                  const r = await askSegment(no, ch, reviewCtx, recentSummaries, recentTimelines, segs[s], s, segs.length)
                  model = r.model ?? model
                  for (const w of r.warns) if (!warns.includes(w)) warns.push(w)
                  if (r.failure) { failure = r.failure; break }
                  if (!r.parsed) {
                    failure = {
                      code: 'BAD_OUTPUT',
                      zh: '审稿模型输出无法解析（未返回 JSON）',
                      action: '换用更强的审稿模型，或单独重检本章',
                    }
                    parsedOk = false
                    break
                  }
                  issues.push(...r.issues)
                }
                if (canceled()) { aborted = true; break }
                if (parsedOk && !failure) break
                if (attempts >= INSPECT_RETRY) break
                attempts++
                send({ type: 'chapter/retry', no, attempt: attempts, reason: failure?.zh ?? '输出无法解析' })
              }
              if (aborted) break

              const ok = failure == null
              const merged = mergeInspectIssues(issues)
              // 程序侧免费检查：字数明显偏短（与批量成书的质量闸同口径；失败章不加，避免误导）
              if (ok && words < Math.max(200, Math.floor(book.chapterWords * 0.55))) {
                merged.push({ severity: 'mid', type: 'LENGTH', message: `本章仅 ${words} 字，低于目标章字数（${book.chapterWords} 字）的 55%，疑似烂尾章` })
              }
              const rec: InspectChapterRec = {
                no,
                ok,
                failureCode: failure?.code,
                failureZh: failure?.zh,
                failureAction: failure?.action,
                ms: Date.now() - t0,
                words,
                segments: segs.length,
                attempts,
                warns: warns.length > 0 ? warns : undefined,
                contentHash: hashText(ch.content),
                issues: merged.slice(0, 30),
              }
              results.push(rec)
              inspected++
              issueTotal += rec.issues.length
              runtime.inspected = inspected
              runtime.issues = issueTotal
              runtime.failed = results.filter(c => !c.ok).length
              void writeLog(domain, {
                bookId: book.id,
                no,
                stage: 'review',
                ok,
                ms: rec.ms,
                issueCount: rec.issues.length,
                err: rec.failureCode,
                model: model ?? modelLabel(resolveModelRef('review', domain, config)),
              }).catch(() => { /* 日志失败不影响体检结果 */ })
              send({
                type: 'chapter/done',
                ...rec,
                index: i + 1,
                total: nos.length,
                issueCount: rec.issues.length,
                issueTotal,
              })
            }

            report = buildReport()
            send({
              type: 'done',
              ...report,
              // 兼容旧前端字段名
              issues: report.issueCount,
              staleForeshadows: report.staleForeshadows,
            })
          } catch (err) {
            send({ type: 'error', code: 'SERVER', message: err instanceof Error ? err.message : String(err) })
          } finally {
            clearInterval(ping)
            request.signal.removeEventListener('abort', onClientAbort)
            if (inspectRuntimes.get(book.id) === runtime) inspectRuntimes.delete(book.id)
            // 中止/异常也保存已检部分：下次打开能回看，不必整本重跑。
            // 只存「有问题的章 + 失败章」——通过章不占 KV 空间（统计字段已够）；
            // 用户点了「清除记录」则丢弃本次结果，避免刚删完又被写回来。
            if (!runtime.discard) {
              const finalReport = report ?? buildReport()
              try {
                await saveInspectReport(domain, finalReport)
              } catch { /* 落库失败不影响本次会话 */ }
            }
            closed = true
            try { controller.close() } catch { /* 流已被客户端取消 */ }
          }
        },
      })
      return sseResponse(stream)
    }),

    // 进行中的体检状态：多窗口/重进页面时判断「别处是不是正在体检」，避免重复开跑。
    route('/api/writer/inspect/status', ['GET'], async (request) => {
      const book = getBook(domain, queryOf(request).get('bookId'))
      const cur = inspectRuntimes.get(book.id)
      return json({
        ok: true,
        data: cur
          ? { running: true, startedAt: cur.startedAt, total: cur.total, inspected: cur.inspected, failed: cur.failed, issues: cur.issues, currentNo: cur.currentNo }
          : { running: false },
      })
    }),

    // 最近一次体检报告（跨会话回看：报告只存报告，不改正文/设定/记忆）。
    // stale 为读时计算，不写回：正文改过/被删/大纲变了都要让界面能提示。
    route('/api/writer/inspect/report', ['GET'], async (request) => {
      const book = getBook(domain, queryOf(request).get('bookId'))
      return json({ ok: true, data: readInspectReportWithStale(domain, book) })
    }),

    // 清空体检报告（前端「清除记录」；只删报告 KV，不动其他数据）。
    // 若此时正在体检，先中止并标记不落库，否则清完会被 finally 又写回来。
    route('/api/writer/inspect/report/clear', ['POST'], async (request) => {
      const body = await readJson<{ bookId?: string }>(request) ?? {}
      const book = getBook(domain, body.bookId)
      const running = inspectRuntimes.get(book.id)
      running?.stop('discard')
      await mutateGlobal(domain, cur => {
        const next = { ...cur }
        delete next[INSPECT_REPORT_KEY + book.id]
        return next
      })
      return json({ ok: true, stoppedRun: running != null })
    }),

    // ---------------- 支撑面：日志 / 导出 / 作者档案（二期 §11.6/§11.7）----------------

    // 创作日志：stage/耗时/issue 数/错误码一览（ts 降序，最近 200 条）。
    route('/api/writer/logs', ['GET'], async (request) => {
      const bookId = queryOf(request).get('bookId') ?? ''
      const logs = [...domain.table('log').entries()]
        .map(([, v]) => v as { id: string; bookId: string; no?: number; stage: string; ok: boolean; ms: number; issueCount?: number; err?: string; ts: number })
        .filter(l => l.bookId === bookId)
        .sort((a, b) => b.ts - a.ts)
        .slice(0, 200)
      return json({ ok: true, data: { logs } })
    }),

    // ---------------- 按任务分模型（plan ③）----------------

    // 读/写模型分工：global KV writer:llmModels 覆盖插件 config；未配置 = 跟随默认。
    route('/api/writer/llm/config', ['GET', 'POST'], async (request) => {
      // ctx.llm 未在 inject 里声明，直接取属性会被 host 的代理抛错（整个路由 500）。
      // 模型目录只是「锦上添花」，取不到就退化为手填 provider/model。
      const llmSvc = llmServiceOf(ctx)
      if (request.method === 'GET') {
        return json({
          ok: true,
          data: {
            current: modelConfigOf(domain, config),
            available: !!(llmSvc?.listModels),
            providers: llmSvc?.listProviders?.() ?? [],
          },
        })
      }
      const body = await readJson<Record<string, unknown>>(request) ?? {}
      const store: Record<string, unknown> = {}
      for (const task of ['write', 'review', 'utility'] as const) {
        const v = body[task]
        if (v === undefined || v === null) continue
        const ref = asModelRef(v)
        if (!ref) return fail('INVALID_REQUEST', `${task} 需提供非空 provider/model`)
        store[task] = ref
      }
      await mutateGlobal(domain, cur => {
        const raw = cur[LLM_MODELS_KEY]
        const base: Record<string, unknown> = raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>) } : {}
        for (const task of ['write', 'review', 'utility'] as const) {
          if (body[task] === null) delete base[task]
          else if (store[task]) base[task] = store[task]
        }
        return { ...cur, [LLM_MODELS_KEY]: base }
      })
      return json({ ok: true, data: { current: modelConfigOf(domain, config) } })
    }),

    // 模型目录：ctx 未注入 llm 时返回 available:false，前端退化为手填 provider/model。
    route('/api/writer/llm/models', ['GET'], async (request) => {
      const llmSvc = llmServiceOf(ctx)
      const provider = queryOf(request).get('provider') ?? ''
      if (!llmSvc?.listModels || !provider) return json({ ok: true, data: { available: false, models: [] } })
      try {
        const models = await llmSvc.listModels(provider)
        return json({ ok: true, data: { available: true, models: models.map(m => ({ id: m.id, name: m.name ?? m.id })) } })
      } catch (err) {
        return json({ ok: true, data: { available: false, models: [], message: err instanceof Error ? err.message : String(err) } })
      }
    }),

    // 导出：md（人读全稿）/ json（全量备份），附件下载（中文文件名 RFC 5987）。
    route('/api/writer/book/export', ['GET'], async (request) => {
      const q = queryOf(request)
      const book = getBook(domain, q.get('bookId'))
      const format = q.get('format') === 'json' ? 'json' : 'md'
      const settingRows = settingsOf(domain, book.id).sort((a, b) => a.name.localeCompare(b.name, 'zh'))
      const foreRows = [...domain.table('foreshadow').entries()]
        .map(([, v]) => v)
        .filter(f => f.bookId === book.id)
        .sort((a, b) => a.plantedAt - b.plantedAt)
      const chapterRows = [...domain.table('chapter').entries()]
        .map(([, v]) => v as ChapterRec)
        .filter(c => c.bookId === book.id)
        .sort((a, b) => a.no - b.no)
      const safeName = encodeURIComponent(`${book.name}.${format}`)
      const headers = { 'content-disposition': `attachment; filename*=UTF-8''${safeName}` }
      if (format === 'json') {
        const payload = { book, settings: settingRows, foreshadows: foreRows, chapters: chapterRows }
        return new Response(JSON.stringify(payload, null, 2), {
          headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
        })
      }
      const lines: string[] = []
      lines.push(`# ${book.name}`, '')
      lines.push(`- 题材：${book.genre}`)
      lines.push(`- 简介：${book.intro}`)
      lines.push(`- 单章字数：约 ${book.chapterWords}`)
      if (book.archetype) lines.push(`- 风格原型：${book.archetype}`)
      if (book.narrator) lines.push(`- 叙述契约：${book.narrator}`)
      lines.push('', '## 一句话', book.outline.logline, '', '## 核心冲突', book.outline.coreConflict, '')
      if (book.outline.volumes.length > 0) {
        lines.push('## 卷纲', '')
        for (const v of book.outline.volumes) lines.push(`### 卷${v.index} ${v.title}`, v.summary, '')
      }
      if (book.outline.beats.length > 0) {
        lines.push('## 章节 beat', '')
        lines.push('| 章 | 标题 | beat | 钩子 | 承诺 | 不确定性 | 回收 | 状态 |', '|---|---|---|---|---|---|---|---|')
        for (const b of book.outline.beats) {
          const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ')
          lines.push(`| ${b.no} | ${cell(b.title)} | ${cell(b.beat)} | ${cell(b.hook)} | ${cell(b.promise ?? '')} | ${cell(b.uncertainty ?? '')} | ${b.payoffOf ?? ''} | ${b.status} |`)
        }
        lines.push('')
      }
      if (settingRows.length > 0) {
        lines.push('## 设定', '')
        for (const s of settingRows) lines.push(`- 【${s.kind}】${s.name}：${s.summary}${s.stale === true ? '（待复核）' : ''}`)
        lines.push('')
      }
      if (foreRows.length > 0) {
        lines.push('## 伏笔', '')
        for (const f of foreRows) lines.push(`- 「${f.desc}」（第 ${f.plantedAt} 章埋${f.paidAt != null ? `，第 ${f.paidAt} 章收` : '，未回收'}）`)
        lines.push('')
      }
      for (const c of chapterRows) {
        if (c.content.trim() === '') continue
        lines.push(`## 第${c.no}章 ${c.title}`, '', c.content.trim(), '')
      }
      return new Response(lines.join('\n'), {
        headers: { 'content-type': 'text/markdown; charset=utf-8', ...headers },
      })
    }),

    // 作者档案：文风装配第二层（跨书复用的个人写作偏好），global KV 持久化。
    route('/api/writer/profile', ['GET', 'POST'], async (request) => {
      if (request.method === 'POST') {
        const body = await readJson<{ authorProfile?: string }>(request) ?? {}
        const text = typeof body.authorProfile === 'string' ? body.authorProfile : ''
        await mutateGlobal(domain, cur => ({ ...cur, [AUTHOR_PROFILE_KEY]: text }))
        return json({ ok: true, data: { authorProfile: text } })
      }
      return json({ ok: true, data: { authorProfile: authorProfileOf(domain) } })
    }),

    // 风格原型库摘要（建书向导选择 UI 用；不含 prompt/few-shot 内部层）。
    route('/api/writer/archetypes', ['GET'], async () => {
      return json({ ok: true, data: { archetypes: archetypeSummaries() } })
    }),

    // ---------------- 番茄：发布 / 对账 ----------------

    // 发布（plan §5）：质量闸 → 幂等 → 额度 → 浏览器提交 → 台账记账。
    // 合规红线：逐章人工触发（无批量）、同章已发布拒绝覆盖。
    route('/api/writer/fanqie/publish', ['POST'], async (request) => {
      const body = await readJson<{
        accountId?: string
        bookId?: string
        chapterNo?: number
        mode?: 'draft' | 'now'
        force?: boolean
      }>(request) ?? {}
      const account = requireAccount(domain, body.accountId)
      const book = getBook(domain, body.bookId)
      if (book.accountId !== account.id) return fail('BOOK_BOUND_TO_OTHER_ACCOUNT', '作品不属于该账号')
      if (!book.fanqieBookId) return fail('BOOK_NOT_BOUND', '作品尚未绑定平台书，请先在发布页完成绑定')
      const fbId: string = book.fanqieBookId
      const no = body.chapterNo
      if (typeof no !== 'number' || !Number.isInteger(no) || no <= 0) return fail('INVALID_REQUEST', 'chapterNo 必填')
      const mode = body.mode
      if (mode !== 'draft' && mode !== 'now') return fail('INVALID_REQUEST', 'mode 必须是 draft 或 now')
      const ch = getChapter(domain, book.id, no)
      if (!ch || ch.content.trim() === '') return fail('CHAPTER_EMPTY', '本章还没有正文')
      // 质量闸：优先用生成时的质检结果，否则现场重算（未过闸 fail-closed 拒发）
      const savedQuality = ch.quality as { passed?: boolean } | undefined
      const quality = savedQuality && typeof savedQuality.passed === 'boolean'
        ? savedQuality
        : analyzeChapter(ch.content, { chapterNo: no, hookOk: ch.hookOk, fingerprint: resolveArchetype(book.archetype ?? '')?.fingerprint })
      if (quality.passed !== true) {
        return fail('QUALITY_GATE', '本章未通过质量闸，请先在编辑器处理质检问题', { quality })
      }
      const words = ch.words > 0 ? ch.words : countWords(ch.content)
      // 幂等：同章同稿已成功 → 拒绝重复提交
      const key = idempotencyKey(account.id, book.id, no, ch.content)
      const dup = findSuccessLog(domain, key)
      if (dup) {
        return fail('DUPLICATE_SUBMIT', '该章同内容已发布成功，请勿重复提交', { logId: dup.id, itemId: dup.itemId })
      }
      // 同章已有别的成功版本 → 一期不支持覆盖已发布章节
      const latest = findLatestLog(domain, account.id, book.id, no)
      if (latest?.status === 'success') {
        return fail('CHAPTER_ALREADY_PUBLISHED', '该章已有已发布版本，一期不支持覆盖已发布章节')
      }
      // 额度（存草稿箱不占额度；force 跳过校验，台账照记）
      if (mode === 'now' && body.force !== true) {
        const check = checkQuota(domain, account.id, config, words, book.id)
        if (!check.ok) {
          return fail('QUOTA_EXCEEDED', check.message, { reason: check.reason, usage: check.usage })
        }
      }
      let createdDraft: { itemId: string; volumeId: string } | null = null
      try {
        const done = await browserPool.withPage(account.id, browserOpts(config), async page => {
          await gotoWriterHome(page)
          let itemId = ch!.itemId ?? ''
          let volumeId = book.fanqieVolumeId ?? ''
          // 建稿复用：上次失败的 itemId 直接续用（不留空草稿排）
          if (itemId === '') {
            createdDraft = await createArticle(page, fbId, volumeId || undefined)
            itemId = createdDraft.itemId
            volumeId = createdDraft.volumeId
          }
          if (volumeId === '') {
            const volumes = await fetchVolumes(page, fbId)
            volumeId = volumes[0]?.volumeId ?? ''
            if (volumeId === '') throw new PublishError('DOM_CHANGED', '作品没有可用分卷')
          }
          await publishArticle(page, { itemId, volumeId, no, title: ch!.title, content: ch!.content, mode })
          return { itemId, volumeId }
        })
        const nextCh: ChapterRec = {
          ...ch!,
          itemId: done.itemId,
          publishState: mode === 'now' ? 'submitted' : 'draft',
          updatedAt: Date.now(),
        }
        await chapters.put(nextCh.id, nextCh)
        if (book.fanqieVolumeId !== done.volumeId) {
          await books.update(book.id, b => ({ ...b, fanqieVolumeId: done.volumeId }))
        }
        const log: PublishLogRec = {
          id: newId('pl'),
          accountId: account.id,
          bookId: book.id,
          chapterNo: no,
          itemId: done.itemId,
          mode,
          words,
          status: 'success',
          idempotencyKey: key,
          ts: Date.now(),
        }
        await publishLogs.put(log.id, log)
        return json({ ok: true, data: { chapter: nextCh, log } })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        // 闭包内的赋值不参与外层 CFA：按声明类型读回（建稿已发生 → itemId 落库，重试复用）
        const draft = createdDraft as { itemId: string; volumeId: string } | null
        if (draft && !ch!.itemId) {
          const draftId = draft.itemId
          await chapters.update(ch!.id, c => ({ ...c, itemId: draftId, updatedAt: Date.now() }))
        }
        // 失败也记账（failed 不占额度，供台账展示与排查）
        const logId = newId('pl')
        await publishLogs.put(logId, {
          id: logId,
          accountId: account.id,
          bookId: book.id,
          chapterNo: no,
          itemId: draft?.itemId,
          mode,
          words,
          status: 'failed',
          idempotencyKey: key,
          error: message.slice(0, 500),
          ts: Date.now(),
        })
        if (isLoginExpired(err)) {
          await accounts.put(account.id, { ...account, status: 'expired', lastLoginCheckAt: Date.now() })
        }
        throw err // 统一走 errorResponse → {ok:false, code}
      }
    }),

    // 状态对账：平台章节列表命中 itemId → submitted 升级 live（保守口径，草稿不对账）
    route('/api/writer/fanqie/sync', ['POST'], async (request) => {
      const body = await readJson<{ accountId?: string; bookId?: string }>(request) ?? {}
      const account = requireAccount(domain, body.accountId)
      const book = getBook(domain, body.bookId)
      if (book.accountId !== account.id) return fail('BOOK_BOUND_TO_OTHER_ACCOUNT', '作品不属于该账号')
      if (!book.fanqieBookId) return fail('BOOK_NOT_BOUND', '作品尚未绑定平台书')
      const fbId: string = book.fanqieBookId
      const remote = await browserPool.withPage(account.id, browserOpts(config), async page => {
        await gotoWriterHome(page)
        return fetchChapterList(page, fbId)
      })
      const remoteIds = new Set(remote.map(c => c.itemId))
      const updated: ChapterRec[] = []
      for (const c of [...chapters.entries()].map(([, v]) => v)) {
        if (c.bookId !== book.id) continue
        if (c.publishState === 'submitted' && c.itemId && remoteIds.has(c.itemId)) {
          const next: ChapterRec = { ...c, publishState: 'live', updatedAt: Date.now() }
          await chapters.put(next.id, next)
          updated.push(next)
        }
      }
      return json({ ok: true, data: { updated, remoteCount: remote.length } })
    }),

    // ---------------- 配额台账 ----------------

    route('/api/writer/quota', ['GET'], async (request) => {
      const accountId = queryOf(request).get('accountId')
      const limits = {
        dailyWordLimit: config.publish.dailyWordLimit,
        monthlyWordLimit: config.publish.monthlyWordLimit,
        dailyUpdateWorksLimit: config.publish.dailyUpdateWorksLimit,
      }
      if (accountId) {
        const account = requireAccount(domain, accountId)
        return json({
          ok: true,
          data: { accountId: account.id, name: account.name, usage: quotaUsage(domain, account.id), limits },
        })
      }
      const list = [...accounts.entries()].map(([, v]) => v)
        .sort((a, b) => a.createdAt - b.createdAt)
        .map(a => ({ accountId: a.id, name: a.name, usage: quotaUsage(domain, a.id), limits }))
      return json({ ok: true, data: { accounts: list } })
    }),

    // 标记返还：仅「立即发布成功」的记录；refunded 不占额度
    route('/api/writer/quota/refund', ['POST'], async (request) => {
      const body = await readJson<{ logId?: string }>(request) ?? {}
      if (!body.logId) return fail('INVALID_REQUEST', '缺少 logId')
      const log = publishLogs.get(body.logId) as PublishLogRec | null
      if (!log) return fail('INVALID_REQUEST', '台账记录不存在')
      if (log.mode !== 'now' || log.status !== 'success') {
        return fail('INVALID_REQUEST', '仅「立即发布成功」的记录可以标记返还')
      }
      const next: PublishLogRec = { ...log, status: 'refunded' }
      await publishLogs.put(next.id, next)
      return json({ ok: true, data: next })
    }),

    // ---------------- 浏览器 ----------------

    route('/api/writer/browser/close-all', ['POST'], async () => {
      await browserPool.closeAll()
      return json({ ok: true })
    }),
  ]
}
