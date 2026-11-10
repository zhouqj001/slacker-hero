/**
 * 对话（核心界面）：一个账号一段常驻对话，排期 / 查数 / 发布 / 问原因都在这里说完。
 *
 * 三条硬规则（与 media-flow-v2.html 原型一致，改之前先看原型里的「设计说明」页）：
 *
 * 1. **每句话都落成卡片。** 助手说「我给你排了 5 条」不是一句文本，而是一张可确认的
 *    提案卡；点「确认排入日程」才调 `/plan/apply` 写库。对话本身不构成合同。
 * 2. **按账号分线。** 头条的「别太硬广」不该影响公众号，所以一条账号一条会话；
 *    跨账号的事放「全局」。切会话不共享上下文。
 * 3. **全过程留痕。** 消息落 `/chat/thread`（后端 global KV），换页 / 刷新 / 换端都能读回来；
 *    卡片存的是**当时的快照**，之后计划再变也不回写历史。
 *
 * 意图分流刻意**不用大模型**：只有「排期」这一件需要重算整期的事走 `/plan/chat`，
 * 查数 / 发布 / 问原因 / **单条改期**都是确定性路由 + 真实数据。这样每条结论都能指出
 * 数据来源，也不会出现「模型编了一个数字」或「模型理解错你要挪哪一条」的情况。
 * 单条改期的解析在 `../../plan-move.ts`（纯函数，带单测）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
  | { type: 'receipt'; text: string }
  | { type: 'note'; text: string }

interface TalkMsg {
  id: string
  role: 'user' | 'assistant' | 'system'
  at: number
  text: string
  card?: TalkCard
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

/** 跨账号会话的固定 id。 */
const GLOBAL_ID = 'all'

const uid = (): string => `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`

const nowMs = (): number => Date.now()

/** 用户说这句话想干什么。顺序即优先级：越具体的越靠前。 */
function classify(text: string): 'why' | 'data' | 'publish' | 'plan' | 'unknown' {
  if (/为什么.*(没发|不发|失败)|没发出去|发不出|没发成|失败|报错/.test(text)) return 'why'
  if (/数据|阅读|表现|效果|涨|掉|粉丝|多少/.test(text)) return 'data'
  if (/现在发|立刻发|马上发|帮我发|直接发|发布这篇/.test(text)) return 'publish'
  if (/排|节奏|档期|几篇|时段|篇|时间/.test(text)) return 'plan'
  return 'unknown'
}

const ROLE_LABEL: Record<string, string> = { planned: '待排', 'pending-review': '待审', approved: '已批待发', publishing: '发送中', published: '已发出', failed: '失败', degraded: '需人工', skipped: '已跳过' }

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
  /** 跳到发布节奏（提案写入后去核对，或要看完整日历）。 */
  onOpenRhythm: (accountId: string) => void
}): JSX.Element {
  const { accounts, reloadAccounts, onError, onOpenRhythm } = props
  const [cur, setCur] = useState<string>('')
  const [messages, setMessages] = useState<TalkMsg[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [input, setInput] = useState('')
  const [plans, setPlans] = useState<Plan[]>([])
  const [applyingId, setApplyingId] = useState<string | null>(null)
  const [runningId, setRunningId] = useState<string | null>(null)
  const [movingId, setMovingId] = useState<string | null>(null)
  const scroller = useRef<HTMLDivElement | null>(null)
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
    dirtyFor.current = null
    persist(forId, messages)
  }, [messages, persist])

  useEffect(() => {
    const el = scroller.current
    if (el !== null) el.scrollTop = el.scrollHeight
  }, [messages, busy])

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
      if (isGlobal) {
        await replyGlobal(intent, text)
      } else if (intent === 'why') {
        await replyWhy()
      } else if (intent === 'data') {
        await replyData()
      } else if (intent === 'publish') {
        await replyPublish()
      } else {
        // 「挪一条」优先于整期重排：改期是确定的（一条计划、一个新时间），
        // 不该为了它把整期交给模型重算一遍。整期的话术由 parseMove 内部挡掉。
        const movable = movableNow()
        const mv = account === undefined ? { kind: 'none' as const } : parseMove(text, { now: Date.now(), plans: movable })
        if (mv.kind !== 'none') await replyMove(mv)
        else if (intent === 'plan') await replyPlan(text)
        else if (movable.length === 0 && /挪|移|改到|改成|调到|提前|推迟|延后/.test(text)) {
          // 说了要挪但一条都没有：别回「接不住」，直接说清是没档期可挪。
          push([{ role: 'assistant', text: '这个账号现在没有可挪的档期（本期还没排，或者都已经发出去了）。先在「发布节奏」里排几条，或者直接说「这周排 5 篇，晚上 8 点」。' }])
        } else {
          push([{ role: 'assistant', text: '这件事我还接不住。现在能做的是：排/改发布节奏、把某一条挪个时间、看这周的数字、把某条发出去、查为什么没发出去。换个说法说其中一件，我立刻办。' }])
        }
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
        : `${account.periodLabel ?? '本期'}目标 ${target} 篇，已发出 ${published} 篇。下面是未来 7 天的档期分布——柱子是「有稿的」条数，空档没算进去。`,
      card: {
        type: 'data',
        title: `${account.displayName} · ${account.periodLabel ?? '本期'}`,
        bars: buckets,
        nums: [
          { k: '已发出', v: `${published}` },
          { k: '目标', v: target === 0 ? '未设' : `${target}` },
          { k: '还差', v: target === 0 ? '—' : `${gap}` },
          { k: '空档', v: `${empty}` },
        ],
        foot: empty > 0
          ? `有 ${empty} 个时段占了位置但没选文章，这类到点也发不出去`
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

  /** 全局会话：只给跨账号视角，不代替某个账号做具体动作。 */
  const replyGlobal = async (intent: string, text: string): Promise<void> => {
    if (intent === 'data' || intent === 'unknown') {
      const total = accounts.reduce((n, a) => n + (a.periodPublished ?? 0), 0)
      const target = accounts.reduce((n, a) => n + (a.cadence?.target ?? 0), 0)
      const empty = plans.filter(p => p.articleId === null && p.state !== 'published').length
      push([{
        role: 'assistant',
        text: `跨 ${accounts.length} 个账号看：本期已发出 ${total} 篇${target > 0 ? ` / 目标 ${target}` : ''}，档期里还有 ${empty} 个空档。具体到某个账号的写法偏好和排期，切到那个账号的对话里说。`,
      }])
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

  // ---------------------------------------------------------------- 渲染

  const changes = useMemo(
    () => messages.filter(m => m.card?.type === 'receipt').slice(-5).reverse(),
    [messages],
  )

  const sessionList = (
    <div className={s.talkSessions}>
      <div className={s.talkSideHead}>对话</div>
      <button
        className={cur === GLOBAL_ID ? `${s.talkThread} ${s.talkThreadOn}` : s.talkThread}
        type="button"
        onClick={() => { picked.current = true; setCur(GLOBAL_ID) }}
      >
        <span className={s.talkAv} style={{ background: '#5a6274' }}>全</span>
        <span className={s.talkThreadBody}>
          <span className={s.talkThreadName}>全局 · 跨账号</span>
          <span className={s.talkThreadSub}>撞题材、整体节奏</span>
        </span>
      </button>
      {accounts.map(a => {
        const on = a.id === cur
        return (
          <button
            key={a.id}
            className={on ? `${s.talkThread} ${s.talkThreadOn}` : s.talkThread}
            type="button"
            onClick={() => { picked.current = true; setCur(a.id) }}
          >
            <span className={`${s.talkAv} ${a.status === 'active' ? '' : s.talkAvWarn}`}>
              {(PLATFORM_LABEL[a.platform] ?? a.platform).slice(0, 1)}
            </span>
            <span className={s.talkThreadBody}>
              <span className={s.talkThreadName}>{a.displayName}</span>
              <span className={s.talkThreadSub}>
                {PLATFORM_LABEL[a.platform] ?? a.platform}
                {a.cadence?.target ? ` · ${a.periodPublished ?? 0}/${a.cadence.target}` : ''}
              </span>
            </span>
            {a.status !== 'active' && <span className={s.talkBadgeWarn}>!</span>}
          </button>
        )
      })}
    </div>
  )

  const context = (
    <aside className={s.talkCtx}>
      {isGlobal ? (
        <>
          <div className={s.talkCtxSec}>
            <div className={s.talkCtxT}>这段对话的范围</div>
            <div className={s.talkCtxCard}>
              跨账号视角，只处理<b>撞题材、跨平台节奏</b>这类事。具体到某个账号的排期和写法偏好，切到那个账号。
            </div>
          </div>
          <div className={s.talkCtxSec}>
            <div className={s.talkCtxT}>本周总量</div>
            <div className={s.talkCtxCard}>
              {accounts.map(a => (
                <div key={a.id} className={s.talkCtxRow}>
                  <span>{a.displayName}</span>
                  <span>{a.periodPublished ?? 0}{a.cadence?.target ? `/${a.cadence.target}` : ''}</span>
                </div>
              ))}
            </div>
          </div>
        </>
      ) : account === undefined ? null : (
        <>
          <div className={s.talkCtxSec}>
            <div className={s.talkCtxT}>当前账号</div>
            <div className={s.talkCtxCard}>
              <div className={s.talkCtxAcct}>
                <span className={s.talkAv}>{(PLATFORM_LABEL[account.platform] ?? account.platform).slice(0, 1)}</span>
                <span>
                  <span className={s.talkThreadName}>{account.displayName}</span>
                  <span className={s.talkThreadSub}>{PLATFORM_LABEL[account.platform] ?? account.platform}</span>
                </span>
              </div>
              <div className={s.talkCtxRow}><span>本期进度</span><span>{account.periodPublished ?? 0}/{account.cadence?.target ?? '未设'}</span></div>
              <div className={s.talkCtxRow}><span>空档</span><span className={emptyCount > 0 ? s.talkWarnText : ''}>{emptyCount} 个</span></div>
              <div className={s.talkCtxRow}><span>登录态</span><span className={account.status === 'active' ? s.talkOkText : s.talkWarnText}>{account.status === 'active' ? '正常' : '已失效'}</span></div>
              <div className={s.talkCtxMode}>{modeSentence(account).text}</div>
            </div>
          </div>
          <div className={s.talkCtxSec}>
            <div className={s.talkCtxT}>本对话改动 <span className={s.talkCtxHint}>可回溯</span></div>
            <div className={s.talkCtxCard}>
              {changes.length === 0
                ? <div className={s.talkCtxEmpty}>这一段里还没写库的动作。对话里点「确认」才会真的改数据。</div>
                : changes.map(m => (
                  <div key={m.id} className={s.talkChg}>
                    <span className={s.talkChgTm}>{new Date(m.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span>
                    <span className={s.talkChgTx}>{m.card?.type === 'receipt' ? m.card.text : ''}</span>
                  </div>
                ))}
            </div>
          </div>
          <div className={s.talkCtxSec}>
            <button className={s.btn} type="button" onClick={() => onOpenRhythm(cur)}>去发布节奏看完整日历</button>
          </div>
        </>
      )}
    </aside>
  )

  return (
    <div className={s.talkWrap}>
      {sessionList}
      <div className={s.talkMain}>
        <div className={s.talkHead}>
          <div>
            <div className={s.talkHeadName}>
              {isGlobal ? '全局 · 跨账号' : (account?.displayName ?? '对话')}
            </div>
            <div className={s.talkHeadSub}>
              {isGlobal ? '跨账号只处理撞题材与整体节奏' : `${PLATFORM_LABEL[account?.platform ?? ''] ?? ''} · 这段对话只影响这个账号`}
            </div>
          </div>
        </div>

        <div className={s.talkBody} ref={scroller}>
          {loading && <div className={s.talkEmpty}>读对话记录…</div>}
          {!loading && messages.length === 0 && (
            <div className={s.talkEmpty}>
              <div className={s.talkEmptyT}>{isGlobal ? '跨账号的事在这儿说' : '说一句就动手，或者先问'}</div>
              <div className={s.talkEmptyS}>
                {isGlobal
                  ? '比如「这周三平台别撞题材」「本周整体还差几篇」。'
                  : '比如「这周排 5 篇，晚上 8 点左右」「这周还差几篇」「把周四那条挪到周六」「双十一那篇现在能发吗」。'}
              </div>
            </div>
          )}
          {messages.map(m => renderMsg(m, {
            applyingId, runningId, movingId,
            onApply: () => { void applyProposal(m) },
            onRun: () => { void runPlan(m) },
            onRunMove: () => { void runMove(m) },
            onPick: (planId, to) => pickOne(m, planId, to),
          }))}
          {busy && <div className={s.talkThinking}>在想…</div>}
        </div>

        <div className={s.talkComposer}>
          <textarea
            className={s.talkInput}
            value={input}
            rows={2}
            placeholder={isGlobal ? '说点跨账号的事…' : '说一句想做的事，例如「这周排 5 篇，晚上 8 点」'}
            onChange={e => setInput(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void send(input)
              }
            }}
          />
          <button className={s.btnPrimary} type="button" disabled={busy || input.trim() === ''} onClick={() => { void send(input) }}>
            {busy ? '执行中…' : '发送'}
          </button>
        </div>
      </div>
      {context}
    </div>
  )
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

/** 一条消息（含卡片）的渲染。卡片按钮的回调都从外部注入，组件本身不持状态。 */function renderMsg(m: TalkMsg, act: {
  applyingId: string | null
  runningId: string | null
  movingId: string | null
  onApply: () => void
  onRun: () => void
  onRunMove: () => void
  onPick: (planId: string, to: number) => void
}): JSX.Element {
  const mine = m.role === 'user'
  const card = m.card
  return (
    <div key={m.id} className={mine ? `${s.talkMsg} ${s.talkMsgMine}` : s.talkMsg}>
      <span className={mine ? `${s.talkAv} ${s.talkAvMe}` : s.talkAv}>
        {mine ? '我' : (m.role === 'system' ? '·' : 'AI')}
      </span>
      <div className={s.talkMsgBody}>
        {m.text !== '' && <div className={s.talkBubble}>{m.text}</div>}
        {card?.type === 'proposal' && (
          <div className={s.talkCard}>
            <div className={s.talkCardHead}>
              <span>{card.proposal.periodLabel}目标 {card.proposal.target} 篇</span>
              <span className={card.applied ? s.talkTagOk : s.talkTagPending}>{card.applied ? '已写入' : '待你确认'}</span>
            </div>
            <div className={s.talkCardNums}>
              <span>已发 {card.proposal.published}</span>
              <span>保留 {card.proposal.keep.length}</span>
              <span>移除 {card.proposal.remove.length}</span>
              <span>新增 <b>{card.proposal.add.length}</b></span>
            </div>
            {card.proposal.shortfall > 0 && (
              <div className={s.talkWarnBox}>本期剩余时段排不下目标，还差 {card.proposal.shortfall} 个</div>
            )}
            {card.proposal.add.length > 0 && (
              <div className={s.talkCardList}>
                {card.proposal.add.map((ts, i) => (
                  <div key={ts} className={s.talkCardRow}>
                    <span className={s.talkCardWhen}>{fmtSlot(ts)}</span>
                    <span className={s.talkCardT}>{i < card.proposal.topics.length ? card.proposal.topics[i] : '（选题待定）'}</span>
                  </div>
                ))}
              </div>
            )}
            {card.proposal.remove.length > 0 && (
              <div className={s.talkCardList}>
                {card.proposal.remove.map(r => (
                  <div key={r.id} className={`${s.talkCardRow} ${s.talkCardRowDel}`}>
                    <span className={s.talkCardWhen}>{fmtSlot(r.scheduledAt)}</span>
                    <span className={s.talkCardT}>移除 {r.title ?? '空档'}</span>
                  </div>
                ))}
              </div>
            )}
            <div className={s.talkCardFoot}>
              {card.applied
                ? <span className={s.talkCardNote}>{card.appliedNote ?? '已写入'}</span>
                : <button className={s.btnPrimary} type="button" disabled={act.applyingId !== null} onClick={act.onApply}>
                  {act.applyingId === m.id ? '写入中…' : '确认排入日程'}
                </button>}
            </div>
          </div>
        )}
        {card?.type === 'data' && (
          <div className={s.talkCard}>
            <div className={s.talkCardHead}><span>{card.title}</span><span className={s.talkTagIdle}>未来 7 天</span></div>
            <div className={s.talkBars}>
              {card.bars.map(b => {
                const max = Math.max(1, ...card.bars.map(x => x.value))
                return (
                  <div key={b.label} className={s.talkBarCol}>
                    <div className={s.talkBarTrack}>
                      <i className={s.talkBarFill} style={{ height: `${Math.round(b.value / max * 100)}%` }} />
                    </div>
                    <span className={s.talkBarNum}>{b.value}</span>
                    <span className={s.talkBarLabel}>{b.label}</span>
                  </div>
                )
              })}
            </div>
            <div className={s.talkCardNums}>
              {card.nums.map(n => <span key={n.k}>{n.k} <b>{n.v}</b></span>)}
            </div>
            <div className={s.talkCardFoot}><span className={s.talkCardNote}>{card.foot}</span></div>
          </div>
        )}
        {card?.type === 'run' && (
          <div className={s.talkCard}>
            <div className={s.talkCardHead}>
              <span>{card.when} · {card.title}</span>
              <span className={card.state === 'ok' ? s.talkTagOk : card.state === 'bad' ? s.talkTagBad : s.talkTagPending}>
                {card.state === 'ok' ? '已发出' : card.state === 'bad' ? '没成功' : '等你点'}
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
              <span>{card.title ?? (card.empty ? '空档时段' : '未命名')}</span>
              <span className={card.state === 'ok' ? s.talkTagOk : card.state === 'bad' ? s.talkTagBad : s.talkTagPending}>
                {card.state === 'ok' ? '已挪' : card.state === 'bad' ? '没成功' : '待你确认'}
              </span>
            </div>
            <div className={s.talkMoveBar}>
              <span className={s.talkMoveAt}>{fmtSlot(card.from)}</span>
              <span className={s.talkMoveArrow}>→</span>
              <span className={s.talkMoveAtOn}>{fmtSlot(card.to)}</span>
            </div>
            {card.clash !== null && card.state === 'wait' && (
              <div className={s.talkWarnBox}>{card.clash}</div>
            )}
            {card.state === 'wait' && (
              <div className={s.talkCardFoot}>
                {/* 非冲突时这里留空：上面的气泡已经说过「只改时间」，别在按钮边再复述一遍 */}
                <span className={s.talkCardNote}>
                  {card.clash === null ? '' : '确认后两条会排在同一分钟'}
                </span>
                <button className={s.btnPrimary} type="button" disabled={act.movingId !== null} onClick={act.onRunMove}>
                  {act.movingId === m.id ? '挪动中…' : card.clash === null ? '确认挪期' : '仍然挪过去'}
                </button>
              </div>
            )}
            {card.state === 'bad' && (
              <div className={s.talkCardFoot}><span className={s.talkCardNote}>{card.note}</span></div>
            )}
          </div>
        )}
        {card?.type === 'pick' && (
          <div className={s.talkCard}>
            <div className={s.talkCardHead}>
              <span>是哪一条？</span>
              <span className={s.talkTagIdle}>挪到 {card.label}</span>
            </div>
            <div className={s.talkCardList}>
              {card.picks.map(p => (
                <div key={p.id} className={s.talkPickRow}>
                  <span className={s.talkCardWhen}>{fmtSlot(p.from)}</span>
                  <span className={s.talkCardT}>{p.title ?? '空档（没选文章）'}</span>
                  {p.clash && <span className={s.talkPickClash}>时段已占</span>}
                  <button className={s.chipBtn} type="button" onClick={() => act.onPick(p.id, p.to)}>
                    → {fmtSlot(p.to)}
                  </button>
                </div>
              ))}
            </div>
            <div className={s.talkCardFoot}>
              <span className={s.talkCardNote}>点一条就出改期确认卡，不会直接写库。</span>
            </div>
          </div>
        )}
        {card?.type === 'receipt' && (
          <div className={s.talkReceipt}><span className={s.talkReceiptDot} />{card.text}</div>
        )}
        {card?.type === 'note' && <div className={s.talkNote}>{card.text}</div>}
      </div>
    </div>
  )
}
