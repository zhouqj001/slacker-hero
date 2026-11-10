/**
 * 对话（核心界面）：一个账号一段常驻对话，排期 / 查数 / 发布 / 调策略 / 问原因都在这里说完。
 *
 * 版式严格对齐 `media-flow-v2.html` 的 `#p-talk`，三列 250 / 1fr / 268：
 *
 * - 左：`对话` + `新对话`，`按账号` / `全部记录` 两页签；账号行有头像、时间、最后一句。
 *   记录页按「今天 / 昨天 / 月-日」分组，可按 排期 / 发布 / 策略 / 失败 过滤并导出 CSV。
 * - 中：会话头（头像 + 账号 + 「只影响这个账号」 + 导出/记录）、消息流（按天分段、
 *   每条带头像与时间、助手消息可复制）、快捷意图胶囊、输入框 + 圆形发送键 + 键位提示。
 * - 右：当前账号（目标进度条 / 空档 / 登录态 / 自动发布时段）、本对话改动、能做什么。
 *
 * 三条硬规则（改之前先看原型里的「设计说明」页）：
 *
 * 1. **每句话都落成卡片。** 助手说「我给你排了 5 条」不是一句文本，而是一张可确认的
 *    提案卡；点「确认排入日程」才调 `/plan/apply` 写库。对话本身不构成合同。
 * 2. **按账号分线。** 头条的「别太硬广」不该影响公众号，所以一条账号一条会话；
 *    跨账号的事放「全局」。切会话不共享上下文。
 * 3. **全过程留痕。** 消息落 `/chat/thread`（后端 global KV），换页 / 刷新 / 换端都能读回来；
 *    卡片存的是**当时的快照**，之后计划再变也不回写历史。
 *
 * 意图分流刻意**不用大模型**：只有「排期」这一件需要重算整期的事走 `/plan/chat`，
 * 查数 / 发布 / 问原因 / 改时段 / **单条改期**都是确定性路由 + 真实数据。这样每条结论
 * 都能指出数据来源，也不会出现「模型编了一个数字」或「模型理解错你要挪哪一条」的情况。
 * 单条改期的解析在 `../../plan-move.ts`（纯函数，带单测）。
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  apiGet, apiPost, apiPostRaw, fmtSlot, PLATFORM_LABEL, s, type Account, type Plan,
} from '../common.ts'
import type { PlanChatProposal } from '../PlanChat.tsx'
import { findClash, moveSentence, parseMove, type MoveParse, type MovePlanRef } from '../../plan-move.ts'

/** 卡片形态。`proposal` 与 `/plan/chat` 的返回同构，`applied` 是确认后的状态快照。 */
type TalkCard =
  | { type: 'proposal'; proposal: PlanChatProposal; applied: boolean; appliedNote?: string }
  | { type: 'data'; title: string; bars: { label: string; value: number }[]; nums: { k: string; v: string }[]; foot: string }
  | { type: 'run'; title: string; planId: string; when: string; state: 'wait' | 'ok' | 'bad'; note: string }
  /** 单条改期：`from → to`，只改时间不动内容。`clash` 非空 = 目标时段已经有别的计划。 */
  | {
    type: 'move'; accountId: string; planId: string; from: number; to: number
    title: string | null; empty: boolean; clash: string | null
    state: 'wait' | 'ok' | 'bad'; note: string
  }
  /** 认出了目标时段但认不出哪一条：把候选摆出来让用户点，不猜。 */
  | {
    type: 'pick'; label: string
    picks: { id: string; title: string | null; empty: boolean; from: number; to: number; clash: boolean }[]
  }
  /** 策略：旧值 → 新值，确认后写进账号的发布目标（只影响以后新排的档期）。 */
  | {
    type: 'strategy'; accountId: string; platform: string; displayName: string
    rows: { k: string; old: string; now: string; why: string }[]
    foot: string; state: 'wait' | 'ok' | 'bad'; note: string
    payload: { period: 'week' | 'month'; target: number; slots: string[] }
  }
  | { type: 'receipt'; text: string }
  | { type: 'note'; text: string }

interface TalkMsg {
  id: string
  role: 'user' | 'assistant' | 'system'
  at: number
  text: string
  card?: TalkCard
  /** 模型正在吐字：气泡上挂光标，且这一条还不算「说完」（不落库，见 persist 的跳过条件）。 */
  streaming?: boolean
}

interface ThreadPayload {
  messages: TalkMsg[]
  updatedAt: number | null
}

/** `/plan/chat` 的返回（与 PlanChat.tsx 保持一致，只取这里用到的字段）。 */
interface PlanChatData {
  reply: string | null
  proposal: PlanChatProposal | null
  pillarSuggestions?: string[]
  fail?: { code: string; message: string }
  sessionId?: string | null
  baseline?: number
}

/** `/chat/ask/stream` 的 SSE 帧（服务端逐字推，见 api.ts 的 chatAskStream）。 */
type AskFrame =
  | { type: 'session'; sessionId: string }
  | { type: 'reset' }
  | { type: 'delta'; text: string }
  | { type: 'done'; reply: string; sessionId: string | null; baseline: number }
  | { type: 'error'; code: string; message: string; reply?: string | null; sessionId?: string | null; baseline?: number }
  | { type: 'ping'; at: number }

/** 跨账号会话的固定 id。 */
const GLOBAL_ID = 'all'

/** 记录页的筛选项，与原型一致。 */
const REC_FILTERS = ['全部', '排期', '发布', '策略', '失败'] as const
type RecFilter = typeof REC_FILTERS[number]
type RecTag = Exclude<RecFilter, '全部'>

interface RecRow { at: number; tag: RecTag; who: string; text: string }

const uid = (): string => `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`

const nowMs = (): number => Date.now()

/* ------------------------------------------------------------------ 版式小工具 */

const WEEK_LABEL = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/** 平台色：与账号页同一套，别在对话里另发明一版。 */
const PLAT_TONE: Record<string, string> = {
  wechat: '#07c160', toutiao: '#fe2c55', zhihu: '#0066ff', xiaohongshu: '#ff2442', douyin: '#161823',
}
/** 头像里的单字：取平台里最有辨识度的那一个，不是首字（「微」看不出是公众号）。 */
const PLAT_AV: Record<string, string> = {
  wechat: '公', toutiao: '头', zhihu: '知', xiaohongshu: '红', douyin: '抖',
}
const toneOf = (platform: string): string => PLAT_TONE[platform] ?? '#8a90a0'
const avOf = (platform: string): string => PLAT_AV[platform] ?? (PLATFORM_LABEL[platform] ?? platform).slice(0, 1)

const startOfDay = (ts: number): number => {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

const dayDiff = (ts: number): number => Math.round((startOfDay(Date.now()) - startOfDay(ts)) / 86_400_000)

const hhmm = (ts: number): string => {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** 分段标签：今天 / 昨天 / 11-08。 */
function fmtDay(ts: number): string {
  const diff = dayDiff(ts)
  if (diff === 0) return '今天'
  if (diff === 1) return '昨天'
  const d = new Date(ts)
  return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')}`
}

/** 卡片里的时间：「今天 20:00」/「周三 20:00」/「11/20 20:00」。 */
function fmtWhen(ts: number): string {
  const d = new Date(ts)
  const diff = dayDiff(ts)
  if (diff === 0) return `今天 ${hhmm(ts)}`
  if (diff === 1) return `明天 ${hhmm(ts)}`
  if (diff > 1 && diff < 7) return `${WEEK_LABEL[d.getDay()]} ${hhmm(ts)}`
  return `${d.getMonth() + 1}/${d.getDate()} ${hhmm(ts)}`
}

/** 提案行左侧的两段：日子在上、时刻在下（原型 `.prow .pw b` + 时分）。 */
function whenParts(ts: number): [string, string] {
  const text = fmtWhen(ts)
  const cut = text.lastIndexOf(' ')
  return [text.slice(0, cut), text.slice(cut + 1)]
}

/** 会话列表里的「最后一句」：优先原文，卡片给一句概括。 */
function previewOf(msgs: TalkMsg[]): string {
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i]
    if (m === undefined) continue
    if (m.text.trim() !== '') return m.text.replace(/\s+/g, ' ')
    const c = m.card
    if (c === undefined) continue
    if (c.type === 'proposal') return `排期提案：新增 ${c.proposal.add.length} 条`
    if (c.type === 'data') return `数据：${c.title}`
    if (c.type === 'run') return `发布：${c.title}`
    if (c.type === 'move') return `改期：${fmtSlot(c.from)} → ${fmtSlot(c.to)}`
    if (c.type === 'pick') return `待选：${c.picks.length} 条候选`
    if (c.type === 'strategy') return `策略：${c.rows.map(r => r.k).join('、')}`
    if (c.type === 'receipt') return c.text
    if (c.type === 'note') return c.text
  }
  return '还没有对话'
}

/** 卡片导成 Markdown 的一小段（导出对话用，不是给人看的最终稿）。 */
function cardText(c: TalkCard): string {
  if (c.type === 'proposal') {
    const rows = c.proposal.add.map((ts, i) => `- ${fmtWhen(ts)} ${c.proposal.topics[i] ?? '（选题待定）'}`)
    const del = c.proposal.remove.map(r => `- 移除 ${fmtWhen(r.scheduledAt)} ${r.title ?? '空档'}`)
    return [`排期提案：${c.proposal.periodLabel}目标 ${c.proposal.target} 篇${c.applied ? '（已写入）' : '（未确认）'}`, ...rows, ...del].join('\n')
  }
  if (c.type === 'data') return [`数据：${c.title}`, ...c.bars.map(b => `- ${b.label} ${b.value} 条`), c.foot].join('\n')
  if (c.type === 'run') return `发布：${c.when} ${c.title} · ${c.state === 'ok' ? '已发出' : c.state === 'bad' ? '失败' : '待执行'}`
  if (c.type === 'move') return `改期：${fmtSlot(c.from)} → ${fmtSlot(c.to)}（${c.title ?? '空档'}）· ${c.state === 'ok' ? '已挪' : c.state === 'bad' ? '失败' : '未确认'}`
  if (c.type === 'pick') return `候选：${c.picks.map(p => `${fmtSlot(p.from)} → ${fmtSlot(p.to)}`).join('；')}`
  if (c.type === 'strategy') return [`策略：`, ...c.rows.map(r => `- ${r.k} ${r.old} → ${r.now}`), c.foot].join('\n')
  return c.text
}

const csvCell = (text: string): string => `"${text.replace(/"/g, '""')}"`

/**
 * 「发布时段改成 22:15」——认得出返回 `HH:mm`，认不出返回 null。
 *
 * 只认带「时段 / 时间 / 几点」的话：`把周四那条改到 22:15` 是改某一条，不是改策略，
 * 两者混起来会把用户的单条改期变成全局时段。
 */
function parseSlotChange(text: string): string | null {
  if (!/(时段|时间|几点|发布时刻)/.test(text)) return null
  const hhmm1 = /([01]?\d|2[0-3])[:：]([0-5]\d)/.exec(text)
  if (hhmm1 !== null) {
    return `${String(Number(hhmm1[1])).padStart(2, '0')}:${hhmm1[2]}`
  }
  const point = /(晚上|下午|傍晚|中午|早上|上午)?\s*([01]?\d|2[0-3])\s*点\s*(\d{1,2})?/.exec(text)
  if (point === null) return null
  let hour = Number(point[2])
  const minute = point[3] === undefined ? 0 : Number(point[3])
  const pre = point[1] ?? ''
  if ((pre === '晚上' || pre === '下午' || pre === '傍晚') && hour < 12) hour += 12
  if (pre === '中午' && hour < 11) hour += 12
  if (minute > 59) return null
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

/** 用户说这句话想干什么。顺序即优先级：越具体的越靠前。 */
function classify(text: string): 'why' | 'data' | 'publish' | 'plan' | 'unknown' {
  if (/为什么.*(没发|不发|失败)|没发出去|发不出|没发成|失败|报错/.test(text)) return 'why'
  // 「还差几篇」问的是数，不是让我重排——必须先于 篇/排 判成 data
  if (/还差|差几篇|几篇没|发了几篇|发了几条|发几篇|已经发了|进度|数据|阅读|表现|效果|涨|掉|粉丝|多少/.test(text)) return 'data'
  if (/现在发|立刻发|马上发|帮我发|直接发|发布这篇/.test(text)) return 'publish'
  if (/排|节奏|档期|几篇|时段|篇|时间/.test(text)) return 'plan'
  return 'unknown'
}

/**
 * 这句话是不是在「要主张」而不只是「要数字」。
 *
 * 「还差几篇」是查数，数据卡最快最准；「还差几篇，怎么补」要的是判断，数据卡答不了。
 * 这类词一旦出现，整句交给模型——它手里有同一份数字，能连着给出下一步。
 */
function wantsAdvice(text: string): boolean {
  return /怎么|如何|建议|该不该|要不要|值不值|你觉得|你看|帮我看看|帮我分析|分析一下|为什么|要不然|该怎么|有什么问题|有没有问题|怎么样/.test(text)
}

/** 发布档位的三句话——UI 只认这三句，别的地方不要再各写一套。 */
function modeSentence(a: Account): { text: string; tone: 'ok' | 'warn' | 'idle' } {
  if (a.status !== 'active') return { text: '登录态失效，先扫码', tone: 'warn' }
  if (a.publishMode === 'full') return { text: `全自动：到点程序自己点「${a.actionLabel ?? '发布'}」`, tone: 'ok' }
  if (a.publishMode === 'semi') {
    return {
      text: a.publishModeMax === 'full'
        ? '半自动：稿子填好后等你点最后一下（全自动开关没开）'
        : '半自动：稿子填好后等你点最后一下',
      tone: 'warn',
    }
  }
  return { text: '只导出草稿：程序不碰平台', tone: 'idle' }
}

export function TalkPage(props: {
  accounts: Account[]
  reloadAccounts: () => Promise<void> | void
  onError: (msg: string) => void
  /** 成功提示（导出落到哪个文件这种「做成了，但要告诉你结果」）。不传就退回 onError。 */
  onToast?: (msg: string) => void
  /** 跳到发布节奏（提案写入后去核对，或要看完整日历）。 */
  onOpenRhythm: (accountId: string) => void
}): JSX.Element {
  const { accounts, reloadAccounts, onError, onToast, onOpenRhythm } = props
  const notify = onToast ?? onError
  const [cur, setCur] = useState<string>('')
  const [messages, setMessages] = useState<TalkMsg[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  /** 模型正在吐字（气泡里有光标）。与 busy 分开：busy 是「这一轮没结束」，它只管占位要不要显示。 */
  const [streaming, setStreaming] = useState(false)
  const [input, setInput] = useState('')
  const [plans, setPlans] = useState<Plan[]>([])
  const [applyingId, setApplyingId] = useState<string | null>(null)
  const [runningId, setRunningId] = useState<string | null>(null)
  const [movingId, setMovingId] = useState<string | null>(null)
  const [strategizingId, setStrategizingId] = useState<string | null>(null)
  const [leftTab, setLeftTab] = useState<'threads' | 'records'>('threads')
  const [recFilter, setRecFilter] = useState<RecFilter>('全部')
  /** 所有会话的流水：左侧列表的「最后一句」和记录页都靠它。 */
  const [threads, setThreads] = useState<Record<string, TalkMsg[]>>({})
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const scroller = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  /** 每个会话的 dsh 句柄：切走再切回来仍续用同一会话。 */
  const sessions = useRef<Record<string, { sessionId: string | null; baseline: number }>>({})

  /** 用户自己点过会话就不再自作主张切走。 */
  const picked = useRef(false)

  // 默认落在第一个正常账号上。账号是异步来的：第一轮可能还是空数组，
  // 所以空数组时先停在「全局」，等账号到了再切——除非用户已经自己点过。
  useEffect(() => {
    if (picked.current || accounts.length === 0) return
    if (cur !== '' && cur !== GLOBAL_ID) return
    const first = accounts.find(a => a.status === 'active') ?? accounts[0]
    if (first !== undefined) setCur(first.id)
  }, [accounts, cur])

  const account = useMemo(() => accounts.find(a => a.id === cur), [accounts, cur])
  const isGlobal = cur === GLOBAL_ID

  /** 当前 messages 属于哪个会话：flush 前拿它对一次，防止把 A 的消息写进 B。 */
  const loadedFor = useRef<string>('')

  /** 拉会话流水。 */
  useEffect(() => {
    if (cur === '') return
    let alive = true
    setLoading(true)
    void apiGet<ThreadPayload>(`/api/media/chat/thread?accountId=${encodeURIComponent(cur)}`)
      .then(r => {
        if (!alive) return
        loadedFor.current = cur
        setMessages(Array.isArray(r.messages) ? r.messages : [])
      })
      .catch(() => {
        if (!alive) return
        loadedFor.current = cur
        setMessages([])
      })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [cur])

  /** 计划列表：右侧空档与「现在发」都靠它，切换会话时重拉一次。 */
  const loadPlans = useCallback(async (): Promise<void> => {
    try {
      const rows = await apiGet<Plan[]>('/api/media/plan')
      setPlans(Array.isArray(rows) ? rows : [])
    } catch { /* 拉不到就当作没有计划，不阻塞对话 */ }
  }, [])

  useEffect(() => { void loadPlans() }, [loadPlans, cur])

  /**
   * 全部会话的流水（左侧列表 + 记录页）。
   * 只有「全局 + 每个账号」这点量，一次并发拉完；失败了就当空，不影响当前对话。
   */
  const threadIds = useMemo(() => [GLOBAL_ID, ...accounts.map(a => a.id)], [accounts])
  const loadThreads = useCallback(async (ids: string[]): Promise<void> => {
    const pairs = await Promise.all(ids.map(async id => {
      try {
        const r = await apiGet<ThreadPayload>(`/api/media/chat/thread?accountId=${encodeURIComponent(id)}`)
        return [id, Array.isArray(r.messages) ? r.messages : []] as [string, TalkMsg[]]
      } catch {
        return [id, []] as [string, TalkMsg[]]
      }
    }))
    setThreads(Object.fromEntries(pairs))
  }, [])

  useEffect(() => { void loadThreads(threadIds) }, [loadThreads, threadIds])

  // 当前会话的消息是唯一真相：发完一条要立刻反映到左侧列表与记录页
  useEffect(() => {
    if (cur === '') return
    setThreads(prev => (prev[cur] === messages ? prev : { ...prev, [cur]: messages }))
  }, [messages, cur])

  /**
   * 写回留痕（失败只提示一次，不打断对话）。
   *
   * `forId` 显式传入而不是读 `cur`：消息有可能在切换会话的那一刻才 flush，
   * 那时 `cur` 已经是新账号——用 `cur` 会把这批消息写进别人的对话里。
   */
  const persist = useCallback((forId: string, next: TalkMsg[]): void => {
    if (forId === '') return
    void apiPost('/api/media/chat/thread', { accountId: forId, messages: next }).catch(() => {
      onError('对话记录没存上（不影响本次操作，但刷新后可能看不到这段）')
    })
  }, [onError])

  /**
   * 追加消息并持久化：所有出口都走这里，避免有的存有的不存。
   *
   * 持久化放在 `useEffect` 里做（而不是塞进 `setMessages` 的 updater）：
   * updater 必须是纯函数，StrictMode 下会被调用两次，副作用写在那儿等于发两遍请求。
   * `dirtyFor` 只记「这批消息属于哪个会话」，避免「刚加载出来就把空数组写回去」，
   * 也避免切会话时把 A 的消息写进 B。
   */
  /**
   * 流式期间置真：中间态不落库（见下面 persist 的 useEffect），收尾时复位。
   * 用 ref 而不是 state——它只影响副作用判定，不需要为它重渲染。
   */
  const streamingRef = useRef(false)
  const dirtyFor = useRef<string | null>(null)
  const markDirty = useCallback((): void => { dirtyFor.current = cur }, [cur])
  const push = useCallback((items: Omit<TalkMsg, 'id' | 'at'>[]): TalkMsg[] => {
    const added = items.map(it => ({ ...it, id: uid(), at: nowMs() }))
    markDirty()
    setMessages(prev => [...prev, ...added])
    return added
  }, [markDirty])

  useEffect(() => {
    const forId = dirtyFor.current
    if (forId === null || messages.length === 0) return
    // 换会话的瞬间 messages 已经是别人的了，这批就不再写（宁可丢一次，不可串号）
    if (forId !== loadedFor.current) { dirtyFor.current = null; return }
    // 模型还在吐字：这中间每来一小块都会 setMessages，照写等于一秒几十次 POST。
    // 不清 dirtyFor——收尾那次（streaming 已置 false）会把最终全文写一次。
    if (streamingRef.current) return
    dirtyFor.current = null
    persist(forId, messages)
  }, [messages, persist])

  useEffect(() => {
    const el = scroller.current
    if (el !== null) el.scrollTop = el.scrollHeight
  }, [messages, busy])

  // 输入框跟着内容长，最高 88px（原型里也是这个上限）
  useEffect(() => {
    const el = inputRef.current
    if (el === null) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 88)}px`
  }, [input])

  const myPlans = useMemo(
    () => plans.filter(p => p.accountId === cur).sort((a, b) => a.scheduledAt - b.scheduledAt),
    [plans, cur],
  )
  /** 空档 = 占了时段但还没选文章（articleId 为 null）。这类一篇都发不出去，必须单独数。 */
  const emptyCount = myPlans.filter(p => p.articleId === null && (p.state === 'planned' || p.state === 'pending-review' || p.state === 'approved')).length

  /**
   * 改期候选：已发出 / 发送中 / 已跳过的不能挪——挪它没意义，还会把状态带歪。
   * 冲突判定另用全量（`allRefs`）：挪到一个已经发过的时段，同样是同一分钟两篇。
   */
  const movableRefs = useMemo<MovePlanRef[]>(
    () => myPlans
      .filter(p => p.state !== 'published' && p.state !== 'publishing' && p.state !== 'skipped')
      .map(p => ({ id: p.id, scheduledAt: p.scheduledAt, title: p.topic ?? null, empty: p.articleId === null })),
    [myPlans],
  )
  const allRefs = useMemo<MovePlanRef[]>(
    () => myPlans.map(p => ({ id: p.id, scheduledAt: p.scheduledAt, title: p.topic ?? null, empty: p.articleId === null })),
    [myPlans],
  )

  /**
   * 当前真正能挪的档期：只算**今天及以后**。
   *
   * 过期空档（10/31 那种两周前还没选文章的位置）不是「可挪」，是该清理的垃圾：
   * 把它们列进候选，用户点一下就等于把两周前的东西复活到今天，语义完全错。
   * 不放进 useMemo：页面常驻过夜时，这个边界要跟着日期走。
   */
  const movableNow = (): MovePlanRef[] => {
    const d = new Date()
    d.setHours(0, 0, 0, 0)
    return movableRefs.filter(r => r.scheduledAt >= d.getTime())
  }

  // ---------------------------------------------------------------- 发送

  const send = async (raw: string): Promise<void> => {
    const text = raw.trim()
    if (text === '' || busy || cur === '') return
    setInput('')
    push([{ role: 'user', text }])
    setBusy(true)
    try {
      const intent = classify(text)
      const advice = wantsAdvice(text)
      // 分流顺序就是「确定 → 不确定」：能解析成动作的先做（快且准），
      // 求建议的交给模型，纯问数的给数据卡，最后才是兜底。
      const slot = parseSlotChange(text)
      const movable = movableNow()
      const mv = account === undefined ? { kind: 'none' as const } : parseMove(text, { now: Date.now(), plans: movable })
      if (isGlobal) {
        await replyGlobal(intent, text, advice)
      } else if (intent === 'why') {
        await replyWhy()
      } else if (intent === 'publish') {
        await replyPublish()
      } else if (slot !== null) {
        // 「发布时段改到 22:15」是改规则，不是改某一条——先于单条改期判，
        // 否则会被 parseMove 当成「把某条挪到 22:15」。
        await replyStrategy(slot)
      } else if (mv.kind !== 'none') {
        // 「挪一条」优先于整期重排：改期是确定的（一条计划、一个新时间），
        // 不该为了它把整期交给模型重算一遍。整期的话术由 parseMove 内部挡掉。
        await replyMove(mv)
      } else if (movable.length === 0 && /挪|移|改到|改成|调到|提前|推迟|延后/.test(text)) {
        // 说了要挪但一条都没有：别回「接不住」，直接说清是没档期可挪。
        push([{ role: 'assistant', text: '这个账号现在没有可挪的档期（本期还没排，或者都已经发出去了）。先在「发布节奏」里排几条，或者直接说「这周排 5 篇，晚上 8 点」。' }])
      } else if (advice) {
        // 「还差几篇？怎么补」这种，数据卡答得了前半句、答不了后半句——整句交给模型，
        // 它手里有同样的数字，还能把「缺什么、先补哪个」一起说清。
        await replyAsk(text)
      } else if (intent === 'data') {
        await replyData()
      } else if (intent === 'plan') {
        await replyPlan(text)
      } else {
        // 认不出固定动作不等于接不住：交给模型，它拿着这个账号的真实现状回答
        await replyAsk(text)
      }
    } catch (e) {
      push([{ role: 'assistant', text: `没办成：${e instanceof Error ? e.message : String(e)}` }])
    } finally {
      setBusy(false)
      void loadPlans()
    }
  }

  /** 排期：走 `/plan/chat`（唯一需要理解人话的事），出可确认的提案卡。 */
  const replyPlan = async (text: string): Promise<void> => {
    if (account === undefined) return
    const history = messages.filter(m => m.role === 'user' || m.role === 'assistant').slice(-8)
      .map(m => ({ role: m.role, text: m.text }))
    history.push({ role: 'user', text })
    const sess = sessions.current[cur] ?? { sessionId: null, baseline: 0 }
    const res = await apiPostRaw<PlanChatData>('/api/media/plan/chat', {
      accountId: cur,
      messages: history,
      sessionId: sess.sessionId ?? undefined,
      baseline: sess.baseline,
    })
    if (!res.ok) {
      push([{ role: 'assistant', text: `没排出来：${res.message ?? '请求失败'}${res.code === 'NO_SESSION' ? '（dsh 会话服务没就绪，重启后再试）' : ''}` }])
      return
    }
    const data = res.data ?? { reply: null, proposal: null }
    if (data.sessionId) sessions.current[cur] = { sessionId: data.sessionId, baseline: data.baseline ?? 0 }
    if (data.fail) {
      push([{ role: 'assistant', text: `没排出来：${data.fail.message}` }])
      return
    }
    if (data.proposal === null) {
      push([{ role: 'assistant', text: data.reply?.trim() || '收到。要动排期的话，说清「几篇、什么时间」，我给你出提案。' }])
      return
    }
    push([{
      role: 'assistant',
      text: data.reply?.trim() || '这是调整后的整期提案。数一遍新增/移除，没问题再点确认。',
      card: { type: 'proposal', proposal: data.proposal, applied: false },
    }])
  }

  /** 查数：全部来自真实表，不编。 */
  const replyData = async (): Promise<void> => {
    if (account === undefined) return
    const period = account.cadence?.period ?? 'week'
    const days = period === 'week' ? 7 : 30
    const start = new Date()
    start.setHours(0, 0, 0, 0)
    const buckets = Array.from({ length: Math.min(days, 7) }, (_, i) => {
      const d = new Date(start)
      d.setDate(d.getDate() + i)
      const from = d.getTime()
      const to = from + 86_400_000
      const list = myPlans.filter(p => p.scheduledAt >= from && p.scheduledAt < to)
      return {
        label: `${d.getMonth() + 1}/${d.getDate()}`,
        value: list.filter(p => p.articleId !== null).length,
      }
    })
    const empty = emptyCount
    const published = account.periodPublished ?? 0
    const target = account.cadence?.target ?? 0
    const gap = Math.max(0, target - published - myPlans.filter(p => p.articleId !== null && p.state !== 'published').length)
    push([{
      role: 'assistant',
      text: published === 0 && target === 0
        ? '这个账号还没定发布目标，所以「差几篇」算不出来。先说一句「这周想发几篇、大概几点」，我出提案顺便把目标定下来。'
        : `${account.periodLabel ?? '本期'}目标 ${target} 篇，已发出 ${published} 篇。下面是未来 7 天的档期分布——柱子上是「有稿的」条数，空档没算进去；「还缺稿」扣掉了已排好、还没到点发的。`,
      card: {
        type: 'data',
        title: `${account.displayName} · ${account.periodLabel ?? '本期'}`,
        bars: buckets,
        nums: [
          { k: '已发出', v: `${published}` },
          { k: '目标', v: target === 0 ? '未设' : `${target}` },
          { k: '还缺稿', v: target === 0 ? '—' : `${gap}` },
        ],
        foot: empty > 0
          ? `还有 ${empty} 个空档：占了时段没选文章，到点也发不出去`
          : '没有空档，已排的都有稿',
      },
    }])
  }

  /** 发布：把「现在能发的」列出来，一条一个按钮，绝不自己批量点。 */
  const replyPublish = async (): Promise<void> => {
    const ready = myPlans.filter(p => p.articleId !== null && (p.state === 'approved' || p.state === 'pending-review' || p.state === 'planned' || p.state === 'degraded'))
    if (ready.length === 0) {
      push([{ role: 'assistant', text: emptyCount > 0
        ? `现在一条都发不了：${emptyCount} 个档期还是空档（占了时间没选文章）。先在发布节奏里给它们排文章。`
        : '现在没有可发的条目。排期加上之后，这里会出现「现在发」。' }])
      return
    }
    push([{
      role: 'assistant',
      text: `能发的是 ${ready.length} 条，你说哪条我发哪条，不替你批量点。`,
      card: { type: 'run', title: ready[0]?.topic ?? '（未命名）', planId: ready[0]?.id ?? '', when: fmtSlot(ready[0]?.scheduledAt ?? 0), state: 'wait', note: '点「现在发」立刻执行一次' },
    }])
    for (const p of ready.slice(1)) {
      push([{ role: 'assistant', text: '', card: { type: 'run', title: p.topic ?? '（未命名）', planId: p.id, when: fmtSlot(p.scheduledAt), state: 'wait', note: '点「现在发」立刻执行一次' } }])
    }
  }

  /** 问原因：读计划状态与最近发布记录，说清卡在哪。 */
  const replyWhy = async (): Promise<void> => {
    if (account === undefined) return
    const mode = modeSentence(account)
    const problems = myPlans.filter(p => p.state === 'degraded' || p.state === 'failed')
    const notApproved = myPlans.filter(p => p.state === 'planned' || p.state === 'pending-review')
    const lines: string[] = []
    if (account.status !== 'active') lines.push('登录态失效——任何自动发布都会停在第一步。')
    else if (account.publishMode === 'semi') lines.push(`发布档位是半自动：稿子会填好，但最后那一下要你点。${account.publishModeMax === 'full' ? '要全自动得去设置里打开「全自动发布」。' : ''}`)
    else if (account.publishMode === 'full') lines.push('档位是全自动，程序会自己点发布。')
    if (emptyCount > 0) lines.push(`${emptyCount} 个档期是空档（没选文章），调度器不会去发它们。`)
    if (notApproved.length > 0) lines.push(`${notApproved.length} 条还没通过审批，到点也不会动。`)
    if (problems.length > 0) lines.push(`${problems.length} 条出过问题（${problems.slice(0, 3).map(p => fmtSlot(p.scheduledAt)).join('、')}），得手动重跑一次。`)
    if (lines.length === 0) lines.push('这个账号最近没有失败记录，也没卡住的档期。如果是某一篇的具体问题，把标题发我。')
    push([{
      role: 'assistant',
      text: `查了一遍，按影响排：\n${lines.map((l, i) => `${i + 1}. ${l}`).join('\n')}`,
      card: { type: 'note', text: mode.text },
    }])
  }

  /**
   * 改默认发布时段：做成「规则」而不是一次改动，所以出策略卡。
   *
   * 只说清一件事：**已排的档期不会跟着动**。用户以为改时段会一起挪，是这里最容易
   * 误解的地方，所以卡片底部必须写明，并给出单条挪期的说法。
   */
  const replyStrategy = async (slot: string): Promise<void> => {
    if (account === undefined) return
    const cad = account.cadence
    if (cad === undefined || cad.target < 1) {
      push([{ role: 'assistant', text: '这个账号还没定发布目标，改时段没有参照。先说「这周排 5 篇，晚上 8 点」，把目标和时段一起定下来。' }])
      return
    }
    if (cad.slots.length === 1 && cad.slots[0] === slot) {
      push([{ role: 'assistant', text: `默认时段本来就是 ${slot}，不用改。` }])
      return
    }
    const pending = movableNow().length
    push([{
      role: 'assistant',
      text: '这条我做成规则，不只是一次性改动——以后新排的档期都按新时段来：',
      card: {
        type: 'strategy',
        accountId: account.id,
        platform: account.platform,
        displayName: account.displayName,
        rows: [{ k: '发布时段', old: cad.slots.length > 0 ? cad.slots.join(' / ') : '未设', now: slot, why: '以后新排的档期' }],
        foot: pending > 0
          ? `已排的 ${pending} 条时间不变。要一起挪，说「把 ${fmtSlot(myPlans[0]?.scheduledAt ?? Date.now())} 那条挪到 ${slot}」这种。`
          : '本期末已排档期，改完即生效。',
        state: 'wait',
        note: '',
        payload: { period: cad.period, target: cad.target, slots: [slot] },
      },
    }])
  }

  /**
   * 单条改期：先摆出「from → to」，点确认才写库。
   *
   * 三种「办不了」都要说清而不是含糊兜底：
   * 认不出哪一条 → 把候选摆出来点；没说时间 → 回去问；目标已过去 → 让用户改口。
   * 撞时段 → 卡片上写明撞的是哪一条，按钮照旧可点（这是用户的判断，不是我们替他决定）。
   */
  const replyMove = (mv: MoveParse): void => {
    if (account === undefined) return
    if (mv.kind === 'pick-time') {
      push([{ role: 'assistant', text: `「${mv.title ?? '这一条'}」现在排在 ${fmtSlot(mv.from)}。要挪到哪天几点？给个时间我立刻办。` }])
      return
    }
    if (mv.kind === 'pick') {
      push([{
        role: 'assistant',
        text: `挪到「${mv.label}」的话，能对上的有 ${mv.picks.length} 条，你说的是哪一条？`,
        card: {
          type: 'pick',
          label: mv.label,
          picks: mv.picks.map(p => ({
            id: p.plan.id, title: p.plan.title, empty: p.plan.empty,
            from: p.plan.scheduledAt, to: p.to,
            // 候选阶段就说清「这条挪过去会撞」，别等点了确认才发现。
            clash: findClash(p.to, p.plan.id, allRefs) !== null,
          })),
        },
      }])
      return
    }
    if (mv.kind !== 'move') return
    if (mv.unchanged) {
      push([{ role: 'assistant', text: `它本来就在 ${fmtSlot(mv.to)}，不用挪。` }])
      return
    }
    if (mv.to <= Date.now()) {
      push([{ role: 'assistant', text: `${fmtSlot(mv.to)} 已经过去了，说个晚一点的时间。` }])
      return
    }
    push([{
      role: 'assistant',
      text: moveCardText(mv.to, findClash(mv.to, mv.planId, allRefs)),
      card: {
        type: 'move', accountId: cur, planId: mv.planId, from: mv.from, to: mv.to,
        title: mv.title, empty: mv.empty,
        clash: clashText(findClash(mv.to, mv.planId, allRefs)),
        state: 'wait', note: moveSentence(mv.from, mv.to),
      },
    }])
  }

  /** 候选卡里点了一条：把它变成同一张改期确认卡，不在候选上直接写库。 */
  const pickOne = (msg: TalkMsg, planId: string, to: number): void => {
    const card = msg.card
    if (card?.type !== 'pick') return
    const hit = card.picks.find(p => p.id === planId)
    if (hit === undefined) return
    const clash = findClash(to, planId, allRefs)
    push([{
      role: 'assistant',
      text: moveCardText(to, clash),
      card: {
        type: 'move', accountId: cur, planId, from: hit.from, to,
        title: hit.title, empty: hit.empty,
        clash: clashText(clash),
        state: 'wait', note: moveSentence(hit.from, to),
      },
    }])
  }

  const runMove = async (msg: TalkMsg): Promise<void> => {
    const card = msg.card
    if (card?.type !== 'move' || card.state !== 'wait' || movingId !== null) return
    setMovingId(msg.id)
    const setState = (state: 'ok' | 'bad', note: string): void => {
      markDirty()
      setMessages(prev => {
        const next = prev.map(m => m.id === msg.id && m.card?.type === 'move'
          ? { ...m, card: { ...m.card, state, note } }
          : m)
        next.push({ id: uid(), at: nowMs(), role: 'system', text: '', card: { type: 'receipt', text: note } })
        return next
      })
    }
    try {
      await apiPost('/api/media/plan/save', { id: card.planId, accountId: card.accountId, scheduledAt: card.to })
      setState('ok', `已挪到 ${fmtSlot(card.to)}`)
      await loadPlans()
    } catch (e) {
      setState('bad', `没挪成：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setMovingId(null)
    }
  }

  /**
   * 兜底问诊：不是任何一个固定动作的话，交给模型（dsh 会话）回答。
   *
   * 为什么必须走模型而不是再写一段模板：用户问「你看一下当前这个账号」，模板只能回
   * 「我接不住」——可他手上明明有这个账号的全部真实数据。这类开放式问句的**问法**是
   * 无穷的，只有模型接得住；而数据是有限且真实的，所以由服务端把现状快照塞进 prompt，
   * 模型只负责解释、判断、给建议，不碰任何写操作。
   *
   * 走 SSE 逐字读（`/chat/ask/stream`）：dsh 那边 `assistantStream` 一吐字就转成 delta 帧。
   * 先摆一条空消息、边收边改它——不是等 8 秒蹦出一整段。半路失败就把已经吐出来的话留着，
   * 后面补一句说明：模型想的和它说的不该被一起吞掉。
   */
  const replyAsk = async (text: string): Promise<void> => {
    const history = messages
      .filter(m => (m.role === 'user' || m.role === 'assistant') && m.text.trim() !== '')
      .slice(-8)
      .map(m => ({ role: m.role as 'user' | 'assistant', text: m.text }))
    history.push({ role: 'user', text })

    const id = uid()
    const at = nowMs()
    const patch = (fn: (cur: TalkMsg) => TalkMsg): void => {
      setMessages(prev => prev.map(m => (m.id === id ? fn(m) : m)))
    }
    // 先占位再请求：请求本身也要时间（拼快照 + 派 prompt），空着等就是白等
    streamingRef.current = true
    setStreaming(true)
    markDirty()
    setMessages(prev => [...prev, { id, at, role: 'assistant', text: '', streaming: true }])

    let acc = ''
    let settled = false
    try {
      const res = await fetch('/api/media/chat/ask/stream', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accountId: cur, messages: history }),
      })
      // 准备阶段就被否掉的（没账号 / 没会话服务）还是 JSON，不是流
      if (!(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
        const j = await res.json().catch(() => null) as { message?: string; code?: string } | null
        const why = j?.message ?? `HTTP ${res.status}`
        acc = `没问成：${why}${j?.code === 'NO_SESSION' ? '（dsh 会话服务没就绪，重启后再试）' : ''}`
        patch(m => ({ ...m, text: acc }))
        settled = true
        return
      }
      if (!res.body) throw new Error('响应没有流式 body')
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        const frames = buf.split('\n\n')
        buf = frames.pop() ?? ''
        for (const chunk of frames) {
          const line = chunk.match(/^data: (.+)$/m)
          if (!line) continue
          let frame: AskFrame
          try { frame = JSON.parse(line[1]) as AskFrame } catch { continue }
          if (frame.type === 'delta') {
            acc += frame.text
            patch(m => ({ ...m, text: acc }))
          } else if (frame.type === 'reset') {
            // 模型重试了一次：把上一条说废的开头清掉，别接成两截
            acc = ''
            patch(m => ({ ...m, text: '' }))
          } else if (frame.type === 'done') {
            acc = frame.reply
            patch(m => ({ ...m, text: acc }))
            settled = true
          } else if (frame.type === 'error') {
            const head = (frame.reply ?? acc).trim()
            acc = head === '' ? frame.message : `${head}\n\n（${frame.message}）`
            patch(m => ({ ...m, text: acc }))
            settled = true
          }
        }
        if (settled) break
      }
      if (!settled) {
        // 流断了（切走页面 / 网络断）：已收到的留着，说清这条没说完
        acc = acc.trim() === '' ? '模型这次没说完就断了，再说一遍试试。' : `${acc}\n\n（这条没说完，连接断了）`
        patch(m => ({ ...m, text: acc }))
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      acc = acc.trim() === '' ? `没问成：${msg}` : `${acc}\n\n（没说完：${msg}）`
      patch(m => ({ ...m, text: acc }))
    } finally {
      streamingRef.current = false
      setStreaming(false)
      // 关键：复位流式标记后再落一次 messages，触发持久化写最终全文
      setMessages(prev => prev.map(m => (m.id === id ? { ...m, streaming: false } : m)))
    }
  }

  /** 全局会话：只给跨账号视角，不代替某个账号做具体动作。 */
  const replyGlobal = async (intent: string, text: string, advice: boolean): Promise<void> => {
    if (intent === 'data' && !advice) {
      const total = accounts.reduce((n, a) => n + (a.periodPublished ?? 0), 0)
      const target = accounts.reduce((n, a) => n + (a.cadence?.target ?? 0), 0)
      const empty = plans.filter(p => p.articleId === null && p.state !== 'published').length
      push([{
        role: 'assistant',
        text: `跨 ${accounts.length} 个账号看：本期已发出 ${total} 篇${target > 0 ? ` / 目标 ${target}` : ''}，档期里还有 ${empty} 个空档。具体到某个账号的写法偏好和排期，切到那个账号的对话里说。`,
      }])
      return
    }
    if (intent === 'unknown' || advice) {
      // 开放式问句照样交给模型，只是快照换成跨账号汇总视图
      await replyAsk(text)
      return
    }
    push([{ role: 'assistant', text: `跨账号只处理撞题材、整体节奏这类事；「${text.slice(0, 12)}」这种具体操作请切到对应账号的对话——切过去上下文才不会串。` }])
  }

  // ---------------------------------------------------------------- 卡片动作

  const applyProposal = async (msg: TalkMsg): Promise<void> => {
    const card = msg.card
    if (card?.type !== 'proposal' || card.applied || applyingId !== null) return
    setApplyingId(msg.id)
    try {
      const p = card.proposal
      const res = await apiPost<{ removed: number; created: number; shortfall: number }>('/api/media/plan/apply', {
        accountId: cur,
        period: p.period,
        target: p.target,
        slots: p.slots,
        removePlanIds: p.remove.map(r => r.id),
        topics: p.topics,
      })
      const note = `已写入：新增 ${res.created} 条、移除 ${res.removed} 条${res.shortfall > 0 ? `，还差 ${res.shortfall} 条排不下` : ''}`
      markDirty()
      setMessages(prev => {
        const next = prev.map(m => m.id === msg.id && m.card?.type === 'proposal'
          ? { ...m, card: { ...m.card, applied: true, appliedNote: note } }
          : m)
        next.push({ id: uid(), at: nowMs(), role: 'system', text: '', card: { type: 'receipt', text: note } })
        return next
      })
      await reloadAccounts()
      await loadPlans()
    } catch (e) {
      onError(`写入失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setApplyingId(null)
    }
  }

  const applyStrategy = async (msg: TalkMsg): Promise<void> => {
    const card = msg.card
    if (card?.type !== 'strategy' || card.state !== 'wait' || strategizingId !== null) return
    setStrategizingId(msg.id)
    const setState = (state: 'ok' | 'bad', note: string): void => {
      markDirty()
      setMessages(prev => {
        const next = prev.map(m => m.id === msg.id && m.card?.type === 'strategy'
          ? { ...m, card: { ...m.card, state, note } }
          : m)
        if (state === 'ok') {
          next.push({
            id: uid(), at: nowMs(), role: 'system', text: '',
            card: { type: 'receipt', text: `默认时段已改为 ${card.payload.slots.join(' / ')}，以后新排的档期按新时段来` },
          })
        }
        return next
      })
    }
    try {
      await apiPost('/api/media/account/save', {
        id: card.accountId,
        platform: card.platform,
        displayName: card.displayName,
        cadence: card.payload,
      })
      // 卡面写短、回执写全：两处都写全会在同一条消息下面重复两遍
      setState('ok', `已生效 · 想在账号设置里改回也行`)
      await reloadAccounts()
    } catch (e) {
      setState('bad', `没改成：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setStrategizingId(null)
    }
  }

  const runPlan = async (msg: TalkMsg): Promise<void> => {
    const card = msg.card
    if (card?.type !== 'run' || runningId !== null || card.state !== 'wait') return
    setRunningId(msg.id)
    const setState = (state: 'ok' | 'bad', note: string): void => {
      markDirty()
      setMessages(prev => {
        const next = prev.map(m => m.id === msg.id && m.card?.type === 'run'
          ? { ...m, card: { ...m.card, state, note } }
          : m)
        next.push({ id: uid(), at: nowMs(), role: 'system', text: '', card: { type: 'receipt', text: note } })
        return next
      })
    }
    try {
      const res = await apiPost<{ state: string; note?: string }>('/api/media/plan/run', { planId: card.planId, force: true })
      const ok = res.state === 'published' || res.state === 'success'
      setState(ok ? 'ok' : 'bad', ok ? '已发出，回执核对通过' : `没发出去：${res.note ?? `状态 ${res.state}`}`)
      await reloadAccounts()
    } catch (e) {
      setState('bad', `执行失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setRunningId(null)
    }
  }

  // ---------------------------------------------------------------- 左栏动作

  /** 新对话 = 把这个账号这段流水清空重来（已写库的排期不受影响）。 */
  const newThread = async (): Promise<void> => {
    if (cur === '') return
    const name = isGlobal ? '全局 · 跨账号' : (account?.displayName ?? cur)
    const ok = window.confirm(`清空「${name}」这段对话（${messages.length} 条），从头开始？\n\n已经写进发布节奏的排期不受影响，操作记录里也会留痕。`)
    if (!ok) return
    dirtyFor.current = null
    loadedFor.current = cur
    setMessages([])
    setThreads(prev => ({ ...prev, [cur]: [] }))
    try {
      await apiPost('/api/media/chat/thread', { accountId: cur, messages: [] })
    } catch {
      onError('新对话没存上（重启后可能还看得到旧记录）')
    }
  }

  /**
   * 导出 = 交给服务端写进工作文件夹的「导出」目录，再把真实路径说出来。
   *
   * 为什么不用 `<a download>`：tauri 的 webview 没有实现下载委托，那个 a 点下去
   * 是**完全静默**的——用户看到的就是「导出按钮点了没效果」。落到工作文件夹还顺带
   * 解决了「下载到哪儿了」：路径直接回显，去文件管理器就能拿到。
   */
  const exportText = async (filename: string, text: string): Promise<void> => {
    try {
      const out = await apiPost<{ rel: string; abs: string }>('/api/media/export', { filename, text })
      notify(`已导出到 ${out.abs}`)
    } catch (e) {
      const code = (e as { code?: string }).code
      onError(code === 'NO_WORKSPACE'
        ? '导出要落成本机文件：先在「设置」里选一个工作文件夹，再点导出。'
        : `导出没成：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const exportThread = async (): Promise<void> => {
    const name = isGlobal ? '全局 · 跨账号' : (account?.displayName ?? '账号')
    const lines: string[] = [`# ${name} · 对话记录`, `导出时间：${new Date().toLocaleString('zh-CN')}`, '']
    for (const m of messages) {
      const who = m.role === 'user' ? '我' : m.role === 'system' ? '系统' : name
      lines.push(`## ${who} · ${new Date(m.at).toLocaleString('zh-CN')}`)
      if (m.text !== '') lines.push(m.text)
      if (m.card !== undefined) lines.push('', cardText(m.card))
      lines.push('')
    }
    await exportText(`${name}-对话-${new Date().toISOString().slice(0, 10)}.md`, lines.join('\n'))
  }

  const copyText = (m: TalkMsg): void => {
    void navigator.clipboard.writeText(m.text).then(() => {
      setCopiedId(m.id)
      window.setTimeout(() => { setCopiedId(prev => (prev === m.id ? null : prev)) }, 1200)
    }).catch(() => { onError('复制失败，浏览器没给剪贴板权限') })
  }

  // ---------------------------------------------------------------- 派生数据

  /** 操作记录：把每段会话里的卡片状态翻出来，按时间倒序。 */
  const records = useMemo<RecRow[]>(() => {
    const nameOf = (id: string): string => (id === GLOBAL_ID
      ? '全局'
      : (accounts.find(a => a.id === id)?.displayName ?? id))
    const out: RecRow[] = []
    for (const [id, list] of Object.entries(threads)) {
      for (const m of list) {
        const c = m.card
        if (c === undefined) continue
        if (c.type === 'proposal' && c.applied) {
          out.push({ at: m.at, tag: '排期', who: nameOf(id), text: c.appliedNote ?? `写入排期 ${c.proposal.target} 篇` })
        } else if (c.type === 'move' && c.state === 'ok') {
          out.push({ at: m.at, tag: '排期', who: nameOf(id), text: `${c.title ?? '空档'} ${fmtSlot(c.from)} → ${fmtSlot(c.to)}` })
        } else if (c.type === 'move' && c.state === 'bad') {
          out.push({ at: m.at, tag: '失败', who: nameOf(id), text: c.note })
        } else if (c.type === 'strategy' && c.state === 'ok') {
          out.push({ at: m.at, tag: '策略', who: nameOf(id), text: c.rows.map(r => `${r.k} ${r.old} → ${r.now}`).join('；') })
        } else if (c.type === 'run' && c.state === 'ok') {
          out.push({ at: m.at, tag: '发布', who: nameOf(id), text: `${c.when}《${c.title}》已发出` })
        } else if (c.type === 'run' && c.state === 'bad') {
          out.push({ at: m.at, tag: '失败', who: nameOf(id), text: `《${c.title}》没发出去：${c.note}` })
        }
      }
    }
    return out.sort((a, b) => b.at - a.at)
  }, [threads, accounts])

  const recGroups = useMemo(() => {
    const keep = records.filter(r => recFilter === '全部' || r.tag === recFilter)
    const groups: { label: string; items: RecRow[] }[] = []
    for (const r of keep) {
      const label = fmtDay(r.at)
      const last = groups[groups.length - 1]
      if (last !== undefined && last.label === label) last.items.push(r)
      else groups.push({ label, items: [r] })
    }
    return groups
  }, [records, recFilter])

  const recTotal = recGroups.reduce((n, g) => n + g.items.length, 0)

  const exportRecords = async (): Promise<void> => {
    const keep = records.filter(r => recFilter === '全部' || r.tag === recFilter)
    const csv = ['时间,账号,动作,内容']
      .concat(keep.map(r => [new Date(r.at).toLocaleString('zh-CN'), r.who, r.tag, r.text].map(csvCell).join(',')))
      .join('\n')
    // BOM 不能省：Excel 打开无 BOM 的 UTF-8 CSV 会把中文读成乱码
    await exportText(`媒体操作记录-${new Date().toISOString().slice(0, 10)}.csv`, `\ufeff${csv}`)
  }

  /** 消息按天分段：跨天的会话没有「今天」这条分隔线就会看混。 */
  const msgGroups = useMemo(() => {
    const groups: { label: string; items: TalkMsg[] }[] = []
    for (const m of messages) {
      const label = fmtDay(m.at)
      const last = groups[groups.length - 1]
      if (last !== undefined && last.label === label) last.items.push(m)
      else groups.push({ label, items: [m] })
    }
    return groups
  }, [messages])

  /**
   * 快捷意图：只放**真能办**的四件事，且带上这个账号的真实数值。
   * 原型里那四条是写死的文案；这里按当前账号算，点了立刻能跑。
   */
  const quickChips = useMemo<string[]>(() => {
    if (isGlobal) return ['本周整体还差几篇', '三平台别撞题材', '下周怎么排']
    const target = account?.cadence?.target ?? 0
    const slot = account?.cadence?.slots?.[0] ?? '20:00'
    const period = account?.periodLabel ?? '本周'
    const list = target > 0
      ? [`${period}还差几篇`, `这周排 ${target} 篇，${slot}`, '现在发哪条', '为什么没发出去']
      : [`${period}排 5 篇，${slot}`, '看下最近阅读', '现在发哪条', '为什么没发出去']
    return [...new Set(list)]
  }, [account, isGlobal])

  const changes = useMemo(
    () => messages.filter(m => m.card?.type === 'receipt').slice(-5).reverse(),
    [messages],
  )

  const emptyNow = messages.length === 0 && !loading

  // ---------------------------------------------------------------- 渲染：左栏

  const threadList = (
    <>
      <div className={s.talkGroup}>按账号</div>
      <button
        className={cur === GLOBAL_ID ? `${s.talkThread} ${s.talkThreadOn}` : s.talkThread}
        type="button"
        onClick={() => { picked.current = true; setCur(GLOBAL_ID) }}
      >
        <span className={s.talkAv} style={{ background: '#8a90a0' }}>全</span>
        <span className={s.talkThreadBody}>
          <span className={s.talkThreadName}>
            全局 · 跨账号
            <span className={s.talkThreadTime}>
              {(threads[GLOBAL_ID] ?? []).length > 0 ? fmtDay((threads[GLOBAL_ID] ?? [])[(threads[GLOBAL_ID] ?? []).length - 1]?.at ?? Date.now()) : ''}
            </span>
          </span>
          <span className={s.talkThreadSub}>{previewOf(threads[GLOBAL_ID] ?? [])}</span>
        </span>
      </button>
      {accounts.map(a => {
        const list = threads[a.id] ?? []
        const last = list[list.length - 1]
        return (
          <button
            key={a.id}
            className={a.id === cur ? `${s.talkThread} ${s.talkThreadOn}` : s.talkThread}
            type="button"
            onClick={() => { picked.current = true; setCur(a.id) }}
          >
            <span className={s.talkAv} style={{ background: toneOf(a.platform) }}>{avOf(a.platform)}</span>
            <span className={s.talkThreadBody}>
              <span className={s.talkThreadName}>
                {a.displayName}
                <span className={s.talkThreadTime}>{last === undefined ? '' : fmtDay(last.at)}</span>
              </span>
              <span className={s.talkThreadSub}>
                {a.status === 'active' ? previewOf(list) : `登录态失效 · 先扫码`}
              </span>
            </span>
          </button>
        )
      })}
    </>
  )

  const recordList = (
    <>
      <div className={s.talkRecFilter}>
        {REC_FILTERS.map(f => (
          <button
            key={f}
            className={recFilter === f ? `${s.talkRecChip} ${s.talkRecChipOn}` : s.talkRecChip}
            type="button"
            onClick={() => setRecFilter(f)}
          >
            {f}
          </button>
        ))}
      </div>
      <div className={s.talkRecList}>
        {recGroups.length === 0 && (
          <div className={s.talkRecEmpty}>
            还没有记录。对话里点过「确认」的动作才会出现在这儿——这也是和「聊天」的区别。
          </div>
        )}
        {recGroups.map(g => (
          <Fragment key={g.label}>
            <div className={s.talkGroup}>{g.label}</div>
            {g.items.map(r => (
              <div key={`${r.at}_${r.text}`} className={s.talkRec}>
                <span className={s.talkRecTm}>{hhmm(r.at)}</span>
                <span className={`${s.talkTag} ${recTagCls(r.tag)}`}>{r.tag}</span>
                <span className={s.talkRecText}><b>{r.who}</b> {r.text}</span>
              </div>
            ))}
          </Fragment>
        ))}
        <div className={s.talkRecFoot}>
          <button className={s.btn} type="button" disabled={recTotal === 0} onClick={() => { void exportRecords() }}>
            导出{recFilter === '全部' ? '全部' : recFilter}记录（{recTotal} 条）
          </button>
        </div>
      </div>
    </>
  )

  // ---------------------------------------------------------------- 渲染：右栏

  const pct = account?.cadence?.target ? Math.min(100, Math.round((account.periodPublished ?? 0) / account.cadence.target * 100)) : 0
  const slotText = (account?.cadence?.slots?.length ?? 0) > 0 ? (account?.cadence?.slots ?? []).join(' / ') : '未设时段'

  const context = (
    <aside className={s.talkCtx}>
      {isGlobal ? (
        <>
          <div className={s.talkCtxSec}>
            <div className={s.talkCtxT}>这段对话的范围</div>
            <div className={s.talkCtxCard}>
              跨账号视角。适合处理<b>撞题材、跨平台排期、整体节奏</b>这类事；具体到某个账号的写法偏好，请切到对应账号的对话。
            </div>
          </div>
          <div className={s.talkCtxSec}>
            <div className={s.talkCtxT}>本周总量</div>
            <div className={s.talkCtxCard}>
              <div className={s.talkCtxRow}><span>计划总数</span><span>{plans.filter(p => p.state !== 'published').length} 条</span></div>
              <div className={s.talkCtxRow}><span>已发出</span><span className={s.talkOkText}>{accounts.reduce((n, a) => n + (a.periodPublished ?? 0), 0)} 条</span></div>
              <div className={s.talkCtxRow}><span>待你处理</span><span className={s.talkWarnText}>{plans.filter(p => p.state === 'pending-review').length} 条</span></div>
              <div className={s.talkCtxRow}><span>空档</span><span>{plans.filter(p => p.articleId === null && p.state !== 'published').length} 条</span></div>
            </div>
          </div>
          <div className={s.talkCtxSec}>
            <div className={s.talkCtxT}>每个账号</div>
            <div className={s.talkCtxCard}>
              {accounts.map(a => (
                <div key={a.id} className={s.talkCtxRow}>
                  <span>{a.displayName}</span>
                  <span>{a.periodPublished ?? 0}{a.cadence?.target ? `/${a.cadence.target}` : ''}</span>
                </div>
              ))}
              {accounts.length === 0 && <div className={s.talkCtxEmpty}>还没有账号。</div>}
            </div>
          </div>
        </>
      ) : account === undefined ? null : (
        <>
          <div className={s.talkCtxSec}>
            <div className={s.talkCtxT}>当前账号</div>
            <div className={s.talkCtxCard}>
              <div className={s.talkCtxAcct}>
                <span className={s.talkAv} style={{ background: toneOf(account.platform) }}>{avOf(account.platform)}</span>
                <span className={s.talkCtxAcctText}>
                  <span className={s.talkCtxAcctName}>{account.displayName}</span>
                  <span className={s.talkCtxAcctMeta}>{PLATFORM_LABEL[account.platform] ?? account.platform}</span>
                </span>
              </div>
              <div className={s.talkCtxRow}>
                <span>本期目标</span>
                <span>{account.cadence?.target ? `${account.periodPublished ?? 0}/${account.cadence.target} 篇` : '未设目标'}</span>
              </div>
              <div className={s.talkCtxBar}><i style={{ width: `${pct}%` }} /></div>
              <div className={s.talkCtxRow}><span>空档</span><span className={emptyCount > 0 ? s.talkWarnText : ''}>{emptyCount} 个</span></div>
              <div className={s.talkCtxRow}><span>登录态</span><span className={account.status === 'active' ? s.talkOkText : s.talkWarnText}>{account.status === 'active' ? '正常' : '已过期'}</span></div>
              <div className={s.talkCtxRow}><span>自动发布</span><span>{slotText}</span></div>
              <div className={s.talkCtxRow}><span>本期已排</span><span>{myPlans.filter(p => p.state !== 'published').length} 条</span></div>
              <div className={s.talkCtxMode}>{modeSentence(account).text}</div>
            </div>
          </div>
          <div className={s.talkCtxSec}>
            <div className={s.talkCtxT}>本对话改动</div>
            <div className={s.talkCtxCard}>
              {changes.length === 0
                ? <div className={s.talkCtxEmpty}>对话里点「确认」才写库，未确认的不落任何改动。</div>
                : changes.map(m => (
                  <div key={m.id} className={s.talkChg}>
                    <span className={s.talkChgTm}>{hhmm(m.at)}</span>
                    <span className={s.talkChgTx}>{m.card?.type === 'receipt' ? m.card.text : ''}</span>
                  </div>
                ))}
            </div>
          </div>
          <div className={s.talkCtxSec}>
            <div className={s.talkCtxT}>这个账号能做什么</div>
            <div className={s.talkCtxCard}>
              <div className={s.talkCapList}>
                排 / 改发布节奏<br />单条改期，不动其他<br />查本期进度与档期分布<br />调默认时段（规则级）<br />手动发一条 / 查为什么没发
              </div>
            </div>
          </div>
          <div className={s.talkCtxSec}>
            <button className={s.btn} type="button" onClick={() => onOpenRhythm(cur)}>去发布节奏看完整日历</button>
          </div>
        </>
      )}
    </aside>
  )

  // ---------------------------------------------------------------- 渲染：整页

  return (
    <div className={s.talkWrap}>
      <aside className={s.talkLeft}>
        <div className={s.talkLeftHead}>
          <div className={s.talkLeftTop}>
            <h2 className={s.talkLeftT}>对话</h2>
            <button className={`${s.btnPrimary} ${s.talkNewBtn}`} type="button" onClick={() => { void newThread() }}>新对话</button>
          </div>
          <div className={s.talkTabs}>
            <button
              className={leftTab === 'threads' ? `${s.talkTab} ${s.talkTabOn}` : s.talkTab}
              type="button"
              onClick={() => setLeftTab('threads')}
            >
              按账号
            </button>
            <button
              className={leftTab === 'records' ? `${s.talkTab} ${s.talkTabOn}` : s.talkTab}
              type="button"
              onClick={() => setLeftTab('records')}
            >
              全部记录
            </button>
          </div>
        </div>
        <div className={s.talkLeftScroll}>{leftTab === 'threads' ? threadList : recordList}</div>
      </aside>

      <div className={s.talkMain} style={{ '--talk-av': account === undefined ? '#8a90a0' : toneOf(account.platform) } as CSSProperties}>
        <div className={s.talkHead}>
          {account !== undefined && !isGlobal && (
            <span className={s.talkHeadAv} style={{ background: toneOf(account.platform) }}>{avOf(account.platform)}</span>
          )}
          {isGlobal && <span className={s.talkHeadAv} style={{ background: '#8a90a0' }}>全</span>}
          <span className={s.talkHeadText}>
            <span className={s.talkHeadName}>{isGlobal ? '全局 · 跨账号' : (account?.displayName ?? '对话')}</span>
            <span className={s.talkHeadSub}>
              {isGlobal
                ? '跨账号 · 只处理撞题材与整体节奏'
                : `${PLATFORM_LABEL[account?.platform ?? ''] ?? ''} · 这段对话只影响这个账号`}
            </span>
          </span>
          <span className={s.talkHeadRight}>
            <button className={s.btn} type="button" disabled={messages.length === 0} onClick={() => { void exportThread() }}>导出</button>
            <button className={s.btn} type="button" onClick={() => setLeftTab('records')}>记录</button>
          </span>
        </div>

        <div className={s.talkBody} ref={scroller}>
          {loading && <div className={s.talkEmpty}>读对话记录…</div>}
          {emptyNow && (
            <div className={s.talkEmpty}>
              <div className={s.talkEmptyT}>{isGlobal ? '跨账号的事在这儿说' : '说一句就动手，或者先问'}</div>
              <div className={s.talkEmptyS}>
                {isGlobal
                  ? '比如「这周三平台别撞题材」「本周整体还差几篇」。'
                  : '比如「这周排 5 篇，晚上 8 点左右」「这周还差几篇」「把周四那条挪到周六」「发布时段改到 22:15」。'}
              </div>
            </div>
          )}
          {msgGroups.map(g => (
            <Fragment key={`${g.label}_${g.items[0]?.id ?? ''}`}>
              <div className={s.talkDaySep}>{g.label}</div>
              {g.items.map(m => renderMsg(m, {
                applyingId, runningId, movingId, strategizingId, copiedId,
                onApply: () => { void applyProposal(m) },
                onRun: () => { void runPlan(m) },
                onRunMove: () => { void runMove(m) },
                onPick: (planId, to) => pickOne(m, planId, to),
                onStrategy: () => { void applyStrategy(m) },
                onCopy: () => copyText(m),
              }))}
            </Fragment>
          ))}
          {busy && !streaming && <div className={s.talkThinking}>在想…</div>}
        </div>

        <div className={s.talkComposer}>
          <div className={s.talkChips}>
            {quickChips.map(t => (
              <button key={t} className={s.talkChip} type="button" onClick={() => { void send(t) }}>{t}</button>
            ))}
          </div>
          <div className={s.talkInputRow}>
            <textarea
              ref={inputRef}
              className={s.talkInput}
              value={input}
              rows={1}
              placeholder={isGlobal ? '说点跨账号的事…' : '说一句要它做的事，比如「这周排 5 篇，晚上 8 点」'}
              onChange={e => setInput(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void send(input)
                }
              }}
            />
            <button
              className={s.talkSend}
              type="button"
              title="发送"
              disabled={busy || input.trim() === ''}
              onClick={() => { void send(input) }}
            >
              {busy ? '·' : '↑'}
            </button>
          </div>
          <div className={s.talkHint}>
            <span><span className={s.talkKbd}>Enter</span> 发送 · <span className={s.talkKbd}>Shift</span>+<span className={s.talkKbd}>Enter</span> 换行</span>
            <span>切换账号即切换对话，上下文不串</span>
          </div>
        </div>
      </div>

      {context}
    </div>
  )
}

/** 记录页标签配色：排期=品牌色、发布=成功、策略=警告、失败=错误。 */
function recTagCls(tag: RecTag): string {
  if (tag === '发布') return s.talkTagOk
  if (tag === '失败') return s.talkTagErr
  if (tag === '策略') return s.talkTagWarn
  return s.talkTagInfo
}

/** 改期卡上方的说明：撞了就直说会撞，细节留给卡片上的黄框，别在气泡里复述一遍。 */
function moveCardText(to: number, clash: MovePlanRef | null): string {
  if (clash === null) return '只改时间，文章和选题都不动。确认一下：'
  return `挪到 ${fmtSlot(to)} 会撞上另一条，先看一眼再决定：`
}

/** 卡片上那行红字：撞上的是哪一条。 */
function clashText(clash: MovePlanRef | null): string | null {
  return clash === null ? null : `已占用：${fmtSlot(clash.scheduledAt)} · ${clash.title ?? '空档'}`
}

interface MsgActions {
  applyingId: string | null
  runningId: string | null
  movingId: string | null
  strategizingId: string | null
  copiedId: string | null
  onApply: () => void
  onRun: () => void
  onRunMove: () => void
  onPick: (planId: string, to: number) => void
  onStrategy: () => void
  onCopy: () => void
}

/** 一条消息（含卡片）的渲染。卡片按钮的回调都从外部注入，组件本身不持状态。 */
function renderMsg(m: TalkMsg, act: MsgActions): JSX.Element {
  const mine = m.role === 'user'
  const card = m.card

  // 系统消息（回执 / 说明）居中，不占一整个头像位——原型里也是这样
  if (m.role === 'system') {
    return (
      <div key={m.id} className={s.talkSysRow}>
        {card?.type === 'receipt' && <div className={s.talkReceipt}><span className={s.talkReceiptDot} />{card.text}</div>}
        {card?.type === 'note' && <div className={s.talkNote}>{card.text}</div>}
        {m.text !== '' && <div className={s.talkNote}>{m.text}</div>}
      </div>
    )
  }

  return (
    <div key={m.id} className={mine ? `${s.talkMsg} ${s.talkMsgMine}` : s.talkMsg}>
      <span className={mine ? `${s.talkAv} ${s.talkAvMe}` : `${s.talkAv} ${s.talkAvAi}`}>
        {mine ? '我' : 'AI'}
      </span>
      <div className={s.talkMsgBody}>
        {m.text !== '' && (
          <div className={s.talkBubble}>
            {m.text}
            {m.streaming === true && <span className={s.talkStreamCur} />}
          </div>
        )}
        {m.text === '' && m.streaming === true && (
          <div className={s.talkBubble}>
            <span className={s.talkStreamHint}>正在读这个账号的现状…</span>
            <span className={s.talkStreamCur} />
          </div>
        )}

        {card?.type === 'proposal' && (
          <div className={s.talkCard}>
            <div className={s.talkCardHead}>
              <span className={s.talkCardTitle}>{card.proposal.periodLabel}目标 {card.proposal.target} 篇</span>
              <span className={`${s.talkTag} ${card.applied ? s.talkTagOk : s.talkTagPending}`}>
                <span className={s.talkTagDot} />{card.applied ? '已写入' : '待你确认'}
              </span>
            </div>
            {card.proposal.shortfall > 0 && (
              <div className={s.talkWarnBox}>本期剩余时段排不下目标，还差 {card.proposal.shortfall} 个；确认后能排多少排多少。</div>
            )}
            <div className={s.talkCardBody}>
              {card.proposal.add.map((ts, i) => {
                const [day, time] = whenParts(ts)
                const topic = card.proposal.topics[i]
                return (
                  <div key={`add_${ts}`} className={s.talkRrow}>
                    <span className={s.talkRck}>✓</span>
                    <span className={s.talkRwhen}><b>{day}</b>{time}</span>
                    <span className={s.talkRtitle}>
                      <span>{topic ?? '（选题待定）'}</span>
                      <span className={s.talkRsrc}>{topic === undefined ? '待写' : '新写'}</span>
                    </span>
                  </div>
                )
              })}
              {card.proposal.remove.map(r => {
                const [day, time] = whenParts(r.scheduledAt)
                return (
                  <div key={`del_${r.id}`} className={`${s.talkRrow} ${s.talkRrowDel}`}>
                    <span className={s.talkRck}>−</span>
                    <span className={s.talkRwhen}><b>{day}</b>{time}</span>
                    <span className={s.talkRtitle}><span>移除 {r.title ?? '空档'}</span></span>
                  </div>
                )
              })}
            </div>
            <div className={s.talkCardFoot}>
              <span className={s.talkCardSum}>
                新增 <b>{card.proposal.add.length}</b> 条 · 移除 <b>{card.proposal.remove.length}</b> 条 · 已发 <b>{card.proposal.published}</b> 条
              </span>
              {card.applied
                ? <span className={s.talkCardNote}>{card.appliedNote ?? '已写入'}</span>
                : (
                  <button className={s.btnPrimary} type="button" disabled={act.applyingId !== null} onClick={act.onApply}>
                    {act.applyingId === m.id ? '写入中…' : '确认排入日程'}
                  </button>
                )}
            </div>
          </div>
        )}

        {card?.type === 'data' && (
          <div className={s.talkCard}>
            <div className={s.talkCardHead}>
              <span className={s.talkCardTitle}>{card.title}</span>
              <span className={`${s.talkTag} ${s.talkTagIdle}`}>未来 7 天</span>
            </div>
            {card.bars.every(b => b.value === 0) ? (
              <div className={s.talkBarsEmpty}>未来 7 天一条有稿的都没有——先把空档填上稿，这张图才有东西看。</div>
            ) : (
            <div className={s.talkBars}>
              {card.bars.map(b => {
                const max = Math.max(1, ...card.bars.map(x => x.value))
                const hi = b.value === max && max > 1
                return (
                  <div key={b.label} className={s.talkBarCol} title={`${b.label} · ${b.value} 条`}>
                    <i
                      className={hi ? `${s.talkBarFill} ${s.talkBarHi}` : s.talkBarFill}
                      style={{ height: `${Math.round(b.value / max * 100)}%` }}
                    />
                    <u className={s.talkBarNum}>{b.value}</u>
                  </div>
                )
              })}
            </div>
            )}
            <div className={s.talkBarFoot}><span className={s.talkBarDot} />{card.foot}</div>
            <div className={s.talkNumRow}>
              {card.nums.map(n => (
                <div key={n.k}>
                  <div className={s.talkNumK}>{n.k}</div>
                  <div className={s.talkNumV}>{n.v}</div>
                </div>
              ))}
            </div>
          </div>
        )}

        {card?.type === 'strategy' && (
          <div className={s.talkCard}>
            <div className={s.talkCardHead}>
              <span className={s.talkCardTitle}>{card.displayName} · 投放策略</span>
              <span className={`${s.talkTag} ${card.state === 'ok' ? s.talkTagOk : card.state === 'bad' ? s.talkTagErr : s.talkTagWarn}`}>
                <span className={s.talkTagDot} />{card.state === 'ok' ? '已生效' : card.state === 'bad' ? '没改成' : '建议'}
              </span>
            </div>
            <div className={s.talkCardBody}>
              {card.rows.map(r => (
                <div key={r.k} className={s.talkStrow}>
                  <span className={s.talkStK}>{r.k}</span>
                  <span className={s.talkStV}>
                    <span className={s.talkStOld}>{r.old}</span>
                    <span className={s.talkStArr}>→</span>
                    <span className={s.talkStNew}>{r.now}</span>
                    <span className={s.talkStWhy}>{r.why}</span>
                  </span>
                </div>
              ))}
            </div>
            <div className={s.talkCardFoot}>
              <span className={s.talkCardSum}>{card.state === 'ok' ? card.note : card.foot}</span>
              {card.state === 'wait' && (
                <button className={s.btnPrimary} type="button" disabled={act.strategizingId !== null} onClick={act.onStrategy}>
                  {act.strategizingId === m.id ? '应用中…' : '确认改时段'}
                </button>
              )}
            </div>
            {card.state === 'bad' && <div className={s.talkWarnBox}>{card.note}</div>}
          </div>
        )}

        {card?.type === 'run' && (
          <div className={s.talkCard}>
            <div className={s.talkCardHead}>
              <span className={s.talkCardTitle}>{card.when} · {card.title}</span>
              <span className={`${s.talkTag} ${card.state === 'ok' ? s.talkTagOk : card.state === 'bad' ? s.talkTagErr : s.talkTagPending}`}>
                <span className={s.talkTagDot} />{card.state === 'ok' ? '已发出' : card.state === 'bad' ? '没成功' : '等你点'}
              </span>
            </div>
            <div className={s.talkCardFoot}>
              <span className={s.talkCardNote}>{card.note}</span>
              {card.state === 'wait' && (
                <button className={s.btnPrimary} type="button" disabled={act.runningId !== null} onClick={act.onRun}>
                  {act.runningId === m.id ? '执行中…' : '现在发'}
                </button>
              )}
            </div>
          </div>
        )}

        {card?.type === 'move' && (
          <div className={s.talkCard}>
            <div className={s.talkCardHead}>
              <span className={s.talkCardTitle}>{card.title ?? (card.empty ? '空档时段' : '未命名')}</span>
              <span className={`${s.talkTag} ${card.state === 'ok' ? s.talkTagOk : card.state === 'bad' ? s.talkTagErr : s.talkTagPending}`}>
                <span className={s.talkTagDot} />{card.state === 'ok' ? '已挪' : card.state === 'bad' ? '没成功' : '待你确认'}
              </span>
            </div>
            <div className={s.talkCardBody}>
              <div className={s.talkRrow}>
                <span className={s.talkRck}>→</span>
                <span className={s.talkRwhen}><b>{whenParts(card.from)[0]}</b>{whenParts(card.from)[1]}</span>
                <span className={`${s.talkRtitle} ${s.talkMoveTo}`}>
                  <b className={s.talkMoveAtOn}>{fmtWhen(card.to)}</b>
                </span>
              </div>
            </div>
            {card.clash !== null && card.state === 'wait' && (
              <div className={s.talkWarnBox}>{card.clash}</div>
            )}
            {card.state === 'wait' && (
              <div className={s.talkCardFoot}>
                {/* 非冲突时这里留空：上面的气泡已经说过「只改时间」，别在按钮边再复述一遍 */}
                <span className={s.talkCardSum}>
                  {card.clash === null ? '只改时间' : '确认后两条会排在同一分钟'}
                </span>
                <button className={s.btnPrimary} type="button" disabled={act.movingId !== null} onClick={act.onRunMove}>
                  {act.movingId === m.id ? '挪动中…' : card.clash === null ? '确认挪期' : '仍然挪过去'}
                </button>
              </div>
            )}
            {card.state !== 'wait' && (
              <div className={s.talkCardFoot}><span className={s.talkCardNote}>{card.note}</span></div>
            )}
          </div>
        )}

        {card?.type === 'pick' && (
          <div className={s.talkCard}>
            <div className={s.talkCardHead}>
              <span className={s.talkCardTitle}>是哪一条？</span>
              <span className={`${s.talkTag} ${s.talkTagIdle}`}>挪到 {card.label}</span>
            </div>
            <div className={s.talkCardBody}>
              {card.picks.map(p => (
                <div key={p.id} className={s.talkPickRow}>
                  <span className={s.talkRwhen}><b>{whenParts(p.from)[0]}</b>{whenParts(p.from)[1]}</span>
                  <span className={s.talkRtitle}>
                    <span>{p.title ?? '空档（没选文章）'}</span>
                    {p.clash && <span className={s.talkPickClash}>时段已占</span>}
                  </span>
                  <button className={s.chipBtn} type="button" onClick={() => act.onPick(p.id, p.to)}>
                    → {fmtSlot(p.to)}
                  </button>
                </div>
              ))}
            </div>
            <div className={s.talkCardFoot}>
              <span className={s.talkCardSum}>点一条就出改期确认卡，不会直接写库。</span>
            </div>
          </div>
        )}

        <div className={s.talkMsgFoot}>
          <span>{hhmm(m.at)}</span>
          {!mine && m.text !== '' && (
            <button className={s.talkMsgAct} type="button" onClick={act.onCopy}>
              {act.copiedId === m.id ? '已复制' : '复制'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
