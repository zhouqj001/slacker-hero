/**
 * 作品工作台：章节写作 / 大纲 / 设定 / 记忆 四页签。
 * 章节写作 = 左章纲列表 + 右编辑器（流式生成、保存/快照恢复、定稿回写、删章、质检盒）；
 * 大纲 = 卷/章纲总览 + 续排与开新卷（SSE 提案人工确认）+ 伏笔账；
 * 设定 = 只读（由向导与定稿回写维护）；记忆 = 全局摘要编辑 + 待确认条目逐条入册。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  BeatsProposal,
  BookDetail,
  Chapter,
  ChapterListItem,
  ChapterReview,
  InspectChapterResult,
  InspectIssue,
  InspectReportRec,
  InspectSkipped,
  InspectStatus,
  PendingRec,
  QualityGrade,
  QualityReport,
  SseFrame,
  WriterAccount,
  WriterLog,
} from '../common.ts'
import {
  BEAT_STATUS_LABEL,
  INSPECT_SEVERITY_LABEL,
  INSPECT_TYPE_LABEL,
  LOG_STAGE_LABEL,
  PENDING_KIND_LABEL,
  PUBLISH_STATE_LABEL,
  REVIEW_LEVEL_LABEL,
  SETTING_KIND_LABEL,
  apiGet,
  apiPost,
  fmtTime,
  fmtWords,
  frameNum,
  frameObj,
  frameStr,
  getSse,
  postSse,
  s,
} from '../common.ts'
import { ConfirmModal, Modal } from '../ui.tsx'

export interface BookPageProps {
  bookId: string
  accounts: WriterAccount[]
  showToast: (msg: string, err?: boolean) => void
  onBack: () => void
}

type Tab = 'write' | 'outline' | 'settings' | 'memory' | 'logs'

const TAB_META: { id: Tab; label: string }[] = [
  { id: 'write', label: '章节写作' },
  { id: 'outline', label: '大纲' },
  { id: 'settings', label: '设定' },
  { id: 'memory', label: '记忆' },
  { id: 'logs', label: '日志' },
]

/** 质量分级展示文案（旧稿无 grade 时回退 passed）。 */
const GRADE_LABEL: Record<QualityGrade, string> = {
  gold: '金稿',
  silver: '银稿',
  bronze: '铜稿',
  reject: '不合格',
}

/** 质检结论：优先 grade，旧稿回退 passed。 */
function qualityAccepted(q: QualityReport): boolean {
  return q.grade ? q.grade !== 'reject' : q.passed
}

/** 章纲续排/开新卷进行态。 */
interface BeatsRun {
  kind: 'more' | 'volume'
  text: string
  err: string | null
}

/** 一键成书批量任务的前端进度态。 */
interface BookRunState {
  target: number
  current: number | null
  generated: number
  skipped: number
  words: number
  failures: number
  /** 质检不合格被跳过的章数（不计入 failures）。 */
  rejected: number
  message: string
  phase: 'run' | 'done'
  finished: boolean
}

/** 全书体检的前端进度态（逐章累积，中止也保留已检部分）。 */
interface InspectRunState {
  /** 计划体检章数。 */
  total: number
  /** 已完成审查章数（含失败章）。 */
  inspected: number
  /** 失败章数（模型报错/输出不可解析）。 */
  failed: number
  /** 累计问题数。 */
  issues: number
  message: string
  phase: 'run' | 'done'
  /** 已检结果：每章 done 即追加，停止后可直接查看，不必等整体完成。 */
  report: InspectChapterResult[]
  skipped: InspectSkipped | null
  /** 体检区间（plan 帧回给；中止报告也要能显示范围）。 */
  from: number
  to: number
  /** 全书章纲最大章号（解释「总共多少章、为什么只检这些」）。 */
  bookChapters: number
  startedAt: number
  elapsedMs: number
  currentNo: number | null
  currentIndex: number
  aborted: boolean
  /** host 侧提示（模型回退等），有值说明结论未必来自你配的审稿模型。 */
  warns: string[]
}

/** 历史摘要补全的运行态（一章一次 LLM，串行；可中断）。 */
interface SummaryRunState {
  total: number
  done: number
  failed: number
  /** 上次收尾后仍待补的章数（完成后按钮文案要靠它）。 */
  remaining: number
  message: string
  phase: 'run' | 'done'
  currentNo: number | null
  currentIndex: number
  startedAt: number
  elapsedMs: number
  /** 失败章（章号 + 原因），完成后列出来让人知道哪几章没补上。 */
  failures: { no: number; message: string }[]
}

/** 摘要缺口（缺摘要 / 待复核）。 */
interface SummaryGap {
  total: number
  missing: number
  stale: number
  pending: number
  nos: number[]
  running: { total: number; done: number; failed: number; currentNo: number | null; startedAt: number } | null
}

/** 体检报告筛选维度。 */
type InspectFilter = 'all' | 'high' | 'mid' | 'low' | 'failed'

const INSPECT_FILTERS: { id: InspectFilter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'high', label: '严重' },
  { id: 'mid', label: '疑似' },
  { id: 'low', label: '轻微' },
  { id: 'failed', label: '审查失败' },
]

/** 报告被体积兜底裁剪时的说明（哪种精简方式）。 */
const INSPECT_TRIM_LABEL: Record<NonNullable<InspectReportRec['trimmed']>, string> = {
  evidence: '已省略原文摘录',
  issues: '每章只保留前 12 条问题',
  chapters: '只保留问题最多/失败的章',
  all: '明细全部省略',
}

/** 章号列表 → 一句话（过长只列前 8 个，避免横幅刷屏）。 */
function fmtNoList(list: number[]): string {
  return list.length <= 8 ? list.join('、') : `${list.slice(0, 8).join('、')} 等 ${list.length} 章`
}

/** 毫秒 → 人读耗时。 */
function fmtDur(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  return `${min} 分 ${sec % 60} 秒`
}

/** 未检章原因 → 一句话（空串 = 全书都已检）。 */
function skippedText(sk: InspectSkipped | null | undefined): string {
  if (!sk) return ''
  const parts: string[] = []
  if (sk.notFinal > 0) parts.push(`${sk.notFinal} 章未定稿`)
  if (sk.empty > 0) parts.push(`${sk.empty} 章无正文`)
  if (sk.noBeat > 0) parts.push(`${sk.noBeat} 章无章纲`)
  return parts.join(' · ')
}

/**
 * 报告明细为空时的说明文案。
 * 落库前 compactInspectReport 会丢掉所有「通过章」（只留统计），所以「零问题」的报告
 * chapters 本来就该是空数组——不能因此显示「没有结果」，否则一次成功的体检看起来像失败了。
 */
function reportEmptyText(rep: InspectReportRec): string {
  if (rep.inspected === 0) {
    return rep.aborted ? '本次体检已停止，尚未审查任何章节。' : '没有可展示的章节结果。'
  }
  if (rep.failed > 0) {
    return `已检 ${rep.inspected} 章：${rep.failed} 章审查失败（切到「审查失败」查看原因），其余未发现问题。`
  }
  if (rep.issueCount > 0) {
    return `已检 ${rep.inspected} 章，共 ${rep.issueCount} 个问题，但明细未保留（报告过大已精简，统计仍为全量）。`
  }
  return `已检 ${rep.inspected} 章，未发现问题。${rep.aborted ? '（本次中途停止，其余章未检）' : ''}`
}

/** 按任务分模型（plan ③）三档。 */
type LlmTaskKey = 'write' | 'review' | 'utility'

const LLM_TASK_LABEL: Record<LlmTaskKey, string> = {
  write: '正文',
  review: '审稿',
  utility: '辅助',
}

type LlmCfgDraft = Record<LlmTaskKey, { provider: string; model: string }>

const EMPTY_LLM_CFG: LlmCfgDraft = {
  write: { provider: '', model: '' },
  review: { provider: '', model: '' },
  utility: { provider: '', model: '' },
}

interface LlmConfigResp {
  current?: Partial<Record<LlmTaskKey, { provider: string; model: string }>>
  available?: boolean
  providers?: { id: string; name?: string }[]
}

/** 改写面板的常用要求（一键填入输入框，用户仍可改）。 */
const REWRITE_PRESETS = ['更紧凑', '加强冲突', '去解说腔', '增加细节', '改成对白'] as const

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function BookPage({ bookId, accounts, showToast, onBack }: BookPageProps): JSX.Element {
  const [detail, setDetail] = useState<BookDetail | null>(null)
  const [chapters, setChapters] = useState<ChapterListItem[]>([])
  const [tab, setTab] = useState<Tab>('write')
  const [loadErr, setLoadErr] = useState('')

  // ── 章节写作 ──
  const [selNo, setSelNo] = useState<number | null>(null)
  const [ch, setCh] = useState<Chapter | null>(null)
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [dirty, setDirty] = useState(false)
  const [quality, setQuality] = useState<QualityReport | null>(null)
  const [review, setReview] = useState<ChapterReview | null>(null)
  const [reviewBusy, setReviewBusy] = useState(false)
  const [gen, setGen] = useState<{ no: number; err: string | null } | null>(null)
  const [finBusy, setFinBusy] = useState(false)
  const [delConfirm, setDelConfirm] = useState(false)
  const [saveBusy, setSaveBusy] = useState(false)
  const chSess = useRef<{ sessionId?: string; baseline?: number }>({})
  const genAbort = useRef<AbortController | null>(null)
  // 段级改写（M2）：选区快照 + 上一次改写前的整篇稿，供一键撤销
  const [rwPanel, setRwPanel] = useState<{ start: number; end: number; text: string } | null>(null)
  const [rwInstruction, setRwInstruction] = useState('')
  const [rwBusy, setRwBusy] = useState(false)
  const [rwUndo, setRwUndo] = useState<{ start: number; end: number; text: string; source: string } | null>(null)
  const contentRef = useRef<HTMLTextAreaElement | null>(null)

  // ── 大纲 ──
  const [beatsRun, setBeatsRun] = useState<BeatsRun | null>(null)
  const [beatsProp, setBeatsProp] = useState<{ proposal: BeatsProposal; kind: 'more' | 'volume' } | null>(null)
  const [beatsBusy, setBeatsBusy] = useState(false)
  const olSess = useRef<{ sessionId?: string; baseline?: number }>({})
  const beatsAbort = useRef<AbortController | null>(null)

  // ── 记忆 ──
  const [memDraft, setMemDraft] = useState('')
  const [memBusy, setMemBusy] = useState(false)
  const [confirmBusy, setConfirmBusy] = useState<string | null>(null)
  const memSess = useRef<{ sessionId?: string; baseline?: number }>({})
  /** 历史摘要补全：缺口统计（进入「记忆」页时拉一次）与本次运行态。 */
  const [sumGap, setSumGap] = useState<SummaryGap | null>(null)
  const [sumRun, setSumRun] = useState<SummaryRunState | null>(null)
  const sumAbort = useRef<AbortController | null>(null)
  /** 同 inspectMine：完成后 abort ref 不会自动清空，不能拿它判断「本窗口是否在跑」。 */
  const sumMine = useRef(false)
  /** 全局前情摘要重建（按现有章摘要压缩成一段；会覆盖手改内容，因此要二次确认）。 */
  const [rebuildBusy, setRebuildBusy] = useState(false)
  const [rebuildConfirm, setRebuildConfirm] = useState(false)
  const [rebuildMsg, setRebuildMsg] = useState('')
  const rebuildAbort = useRef<AbortController | null>(null)

  // ── 一键成书 ──
  const [bookFrom, setBookFrom] = useState(1)
  const [bookTarget, setBookTarget] = useState(100)
  const [bookConfirm, setBookConfirm] = useState(false)
  const [bookRun, setBookRun] = useState<BookRunState | null>(null)
  const bookAbort = useRef<AbortController | null>(null)

  // ── 全书体检（与批量成书互斥；报告落库，可跨会话回看） ──
  const [inspectConfirm, setInspectConfirm] = useState(false)
  /** 体检区间下限（默认全书）。整本重跑太贵，长书按段落体检才实用。 */
  const [inspectFrom, setInspectFrom] = useState(1)
  /** 体检区间上限；0 表示「到全书最后一章」（后端缺省即 maxNo）。 */
  const [inspectTo, setInspectTo] = useState(0)
  const inspectAbort = useRef<AbortController | null>(null)
  /**
   * 本窗口是否正在体检。
   * 不能靠 inspectAbort.current 推断：它完成后不会自动变空，
   * 会导致「本窗口跑过一次后，另一窗口开跑时这里始终认为自己在跑」，
   * 横幅与按钮禁用全部失效。
   */
  const inspectMine = useRef(false)
  const [inspectRun, setInspectRun] = useState<InspectRunState | null>(null)
  /** 弹窗展示的报告（完成帧 / 上次历史 / 中止时的已检部分）。 */
  const [inspectReport, setInspectReport] = useState<InspectReportRec | null>(null)
  /** 逾期伏笔列表是否展开（默认折叠，几十条时会淹没正文问题）。 */
  const [foresOpen, setForesOpen] = useState(false)
  /** 服务端保存的最近一次报告（章节列表标记 + 「上次报告」入口）。 */
  const [inspectHistory, setInspectHistory] = useState<InspectReportRec | null>(null)
  /** 别处（另一个窗口/上一个页面实例）正在跑这本书的体检。 */
  const [inspectAway, setInspectAway] = useState<InspectStatus | null>(null)
  /** 触发「别处体检」状态重新轮询（收到 BUSY 帧时说明另一个窗口刚开跑）。 */
  const [awayPoll, setAwayPoll] = useState(0)
  const [inspectFilter, setInspectFilter] = useState<InspectFilter>('all')
  const [inspectElapsed, setInspectElapsed] = useState(0)

  /** 记忆复核：正在处理哪个条目（`kind:id:action`），用于禁用按钮与显示进度。 */
  const [memoryBusy, setMemoryBusy] = useState<string | null>(null)
  /** 设定/伏笔只看待复核条目（出处章被重写后需要人工过一遍）。 */
  const [staleOnly, setStaleOnly] = useState(false)

  // ── 日志 ──
  const [logs, setLogs] = useState<WriterLog[]>([])
  const logsLoaded = useRef(false)

  // ── 模型分工（plan ③；空 = 跟随默认模型）──
  const [llmCfg, setLlmCfg] = useState<LlmCfgDraft>(EMPTY_LLM_CFG)
  const [llmCfgExtra, setLlmCfgExtra] = useState<LlmConfigResp>({})
  const [llmBusy, setLlmBusy] = useState(false)

  const book = detail?.book ?? null
  const account = accounts.find(a => a.id === book?.accountId) ?? null
  /** 章纲最大章号：体检区间输入的上限。 */
  const maxBeatNo = useMemo(
    () => book?.outline.beats.reduce((m, b) => Math.max(m, b.no), 0) ?? 0,
    [book],
  )

  /** 章节列表上的体检标记：优先用本次会话结果，其次用上次落库的报告。 */
  const inspectMarks = useMemo(() => {
    const src = inspectRun && inspectRun.report.length > 0 ? inspectRun.report : (inspectHistory?.chapters ?? [])
    const map = new Map<number, { high: number; mid: number; low: number; failed: boolean }>()
    for (const c of src) {
      const m = { high: 0, mid: 0, low: 0, failed: !c.ok }
      for (const it of c.issues) m[it.severity]++
      map.set(c.no, m)
    }
    return map
  }, [inspectHistory, inspectRun])

  /** 报告筛选计数（弹窗筛选 chip 角标）。 */
  const inspectCounts = useMemo(() => {
    const counts: Record<InspectFilter, number> = { all: 0, high: 0, mid: 0, low: 0, failed: 0 }
    if (!inspectReport) return counts
    for (const c of inspectReport.chapters) {
      if (!c.ok) counts.failed++
      for (const it of c.issues) {
        counts[it.severity]++
        counts.all++
      }
    }
    return counts
  }, [inspectReport])

  const reloadDetail = useCallback(() => {
    void apiGet<BookDetail>(`/api/writer/book?id=${encodeURIComponent(bookId)}`)
      .then(r => {
        setDetail(r)
        setLoadErr('')
      })
      .catch(err => setLoadErr(errMsg(err)))
  }, [bookId])

  const reloadChapters = useCallback(() => {
    void apiGet<ChapterListItem[]>(`/api/writer/chapters?bookId=${encodeURIComponent(bookId)}`)
      .then(setChapters)
      .catch(() => {})
  }, [bookId])

  useEffect(() => {
    reloadDetail()
    reloadChapters()
    return () => {
      genAbort.current?.abort()
      beatsAbort.current?.abort()
      bookAbort.current?.abort()
      inspectAbort.current?.abort()
      sumAbort.current?.abort()
      rebuildAbort.current?.abort()
    }
  }, [reloadChapters, reloadDetail])

  // 上次体检报告：打开页面即回读（章节列表标记 + 「上次报告」入口）
  const reloadInspectHistory = useCallback(() => {
    void apiGet<InspectReportRec | null>(`/api/writer/inspect/report?bookId=${encodeURIComponent(bookId)}`)
      .then(r => setInspectHistory(r && Array.isArray(r.chapters) ? r : null))
      .catch(() => { /* 无历史报告不影响写作 */ })
  }, [bookId])

  useEffect(() => {
    setInspectHistory(null)
    reloadInspectHistory()
  }, [reloadInspectHistory])

  // 别处正在体检？进页面/切书时查一次，运行中则轮询跟随——避免第二个窗口再开一遍（重复扣额度、
  // 后结束的那次还会覆盖前一次报告）。本地自己发起的那次不算「别处」。
  useEffect(() => {
    setInspectAway(null)
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let wasRunning = false
    const poll = (): void => {
      void apiGet<InspectStatus>(`/api/writer/inspect/status?bookId=${encodeURIComponent(bookId)}`)
        .then(st => {
          if (stopped) return
          const mine = inspectMine.current
          if (st.running && !mine) {
            wasRunning = true
            setInspectAway(st)
            timer = setTimeout(poll, 3000)
            return
          }
          setInspectAway(null)
          // 别处刚跑完：把落库的报告读回来（否则列表标记/上次报告还是旧的）
          if (wasRunning) { wasRunning = false; reloadInspectHistory() }
        })
        .catch(() => { /* 查询失败不影响写作 */ })
    }
    poll()
    return () => { stopped = true; if (timer) clearTimeout(timer) }
  }, [awayPoll, bookId, reloadInspectHistory])

  // 体检计时（仅 run 阶段跳秒；不参与进度帧更新）
  useEffect(() => {
    if (!inspectRun || inspectRun.phase !== 'run') return
    const startedAt = inspectRun.startedAt
    setInspectElapsed(Date.now() - startedAt)
    const timer = setInterval(() => setInspectElapsed(Date.now() - startedAt), 1000)
    return () => clearInterval(timer)
  }, [inspectRun?.phase, inspectRun?.startedAt])

  useEffect(() => {
    setMemDraft(book?.memorySummary ?? '')
  }, [book?.memorySummary])

  useEffect(() => {
    if (tab !== 'logs' || logsLoaded.current) return
    logsLoaded.current = true
    void apiGet<{ logs: WriterLog[] }>(`/api/writer/logs?bookId=${encodeURIComponent(bookId)}`)
      .then(d => setLogs(Array.isArray(d.logs) ? d.logs : []))
      .catch(() => { logsLoaded.current = false })
  }, [bookId, tab])

  useEffect(() => {
    void apiGet<LlmConfigResp>('/api/writer/llm/config')
      .then(d => {
        setLlmCfgExtra(d)
        setLlmCfg({
          write: { provider: d.current?.write?.provider ?? '', model: d.current?.write?.model ?? '' },
          review: { provider: d.current?.review?.provider ?? '', model: d.current?.review?.model ?? '' },
          utility: { provider: d.current?.utility?.provider ?? '', model: d.current?.utility?.model ?? '' },
        })
      })
      .catch(() => {})
  }, [])

  const saveLlmCfg = useCallback(async () => {
    setLlmBusy(true)
    try {
      const body: Record<string, unknown> = {}
      for (const task of ['write', 'review', 'utility'] as const) {
        const p = llmCfg[task].provider.trim()
        const m = llmCfg[task].model.trim()
        body[task] = p !== '' && m !== '' ? { provider: p, model: m } : null
      }
      const d = await apiPost<LlmConfigResp>('/api/writer/llm/config', body)
      setLlmCfgExtra(prev => ({ ...prev, current: d.current }))
      showToast('模型分工已保存（新会话生效，未填 = 跟随默认模型）')
    } catch (err) {
      showToast(errMsg(err), true)
    } finally {
      setLlmBusy(false)
    }
  }, [llmCfg, showToast])

  const beatOf = useCallback((no: number) => book?.outline.beats.find(b => b.no === no) ?? null, [book])
  const chapterMetaOf = useCallback((no: number) => chapters.find(c => c.no === no) ?? null, [chapters])

  /* ── 章节写作 ─────────────────────────────────────────── */

  const openChapter = useCallback((no: number) => {
    if (gen) {
      showToast('正在生成本章，请先停止或等待完成', true)
      return
    }
    setSelNo(no)
    const beat = beatOf(no)
    setTitle(beat?.title ?? `第${no}章`)
    setContent('')
    setQuality(null)
    setReview(null)
    setDirty(false)
    void apiGet<Chapter | null>(`/api/writer/chapter?bookId=${encodeURIComponent(bookId)}&no=${no}`)
      .then(c => {
        setCh(c)
        if (c) {
          setTitle(c.title)
          setContent(c.content)
          const q = c.quality as QualityReport | undefined
          setQuality(q && typeof q.passed === 'boolean' ? q : null)
          setReview(q?.review ?? null)
        }
      })
      .catch(err => showToast(errMsg(err), true))
  }, [beatOf, bookId, gen, showToast])

  const applyChapterResult = useCallback((next: Chapter, q: QualityReport | null) => {
    setCh(next)
    setTitle(next.title)
    setContent(next.content)
    setQuality(q)
    setReview(q?.review ?? null)
    setDirty(false)
  }, [])

  const genChapter = useCallback((no: number) => {
    if (bookRun?.phase === 'run') {
      showToast('一键成书进行中，请先停止批量任务', true)
      return
    }
    if (!beatOf(no)) {
      showToast(`大纲里没有第 ${no} 章的章纲，请先到「大纲」页续排`, true)
      return
    }
    genAbort.current?.abort()
    const ctrl = new AbortController()
    genAbort.current = ctrl
    setSelNo(no)
    setGen({ no, err: null })
    setTitle(beatOf(no)?.title ?? `第${no}章`)
    setContent('')
    setQuality(null)
    setReview(null)
    setDirty(false)
    const sess = chSess.current
    void postSse('/api/writer/generate/chapter', {
      bookId, no, sessionId: sess.sessionId, baseline: sess.baseline,
    }, (frame: SseFrame) => {
      if (frame['type'] === 'session') {
        chSess.current = { sessionId: frameStr(frame, 'sessionId'), baseline: frameNum(frame, 'baseline') }
        return false
      }
      if (frame['type'] === 'text') {
        const t = frameStr(frame, 'text')
        setContent(t)
        return false
      }
      if (frame['type'] === 'done') {
        const chapter = frameObj<Chapter>(frame, 'chapter')
        const q = frameObj<QualityReport>(frame, 'quality') ?? null
        if (chapter) applyChapterResult(chapter, q)
        setGen(null)
        showToast(`第 ${no} 章生成完成${q && qualityAccepted(q) ? `（${q.grade ? GRADE_LABEL[q.grade] : '已通过质量闸'}）` : '，请注意下方质检提示'}；确认无误后可「定稿回写」`)
        reloadChapters()
        reloadDetail()
        return true
      }
      if (frame['type'] === 'error') {
        const partial = frame['partial'] === true
        const msg = frameStr(frame, 'message') || '生成失败'
        const action = frameStr(frame, 'action')
        setGen({ no, err: action ? `${msg}（${action}）` : msg })
        if (partial) {
          showToast('本次生成中断，已有部分稿保留在编辑器，可编辑后保存或重新生成', true)
          reloadChapters()
        }
        return true
      }
      return false
    }, ctrl.signal).catch(err => {
      if (!ctrl.signal.aborted) setGen({ no, err: errMsg(err) })
    })
  }, [applyChapterResult, beatOf, bookId, bookRun, reloadChapters, reloadDetail, showToast])

  const stopGen = useCallback(() => {
    genAbort.current?.abort()
    setGen(g => (g ? { ...g, err: '已手动停止；编辑器中为中断前的内容，可编辑后保存' } : g))
  }, [])

  const saveChapter = useCallback(async () => {
    if (selNo == null) return
    setSaveBusy(true)
    try {
      const next = await apiPost<Chapter>('/api/writer/chapter/save', { bookId, no: selNo, title, content })
      setCh(next)
      setDirty(false)
      showToast(`第 ${selNo} 章已保存（${fmtWords(next.words)}）`)
      reloadChapters()
    } catch (err) {
      showToast(errMsg(err), true)
    } finally {
      setSaveBusy(false)
    }
  }, [bookId, content, reloadChapters, selNo, showToast, title])

  const restorePrev = useCallback(() => {
    const snap = ch?.snapshots?.[ch.snapshots.length - 1]
    if (!snap) {
      showToast('没有可恢复的历史版本', true)
      return
    }
    setContent(snap.content)
    setDirty(true)
    showToast('已把上一版填入编辑器；点「保存」才会生效')
  }, [ch, showToast])

  const finalizeChapter = useCallback(async () => {
    if (selNo == null || content.trim() === '') return
    setFinBusy(true)
    try {
      const mem = memSess.current
      const r = await apiPost<{
        pending: PendingRec[]
        paidForeshadows?: { id: string; desc: string }[]
        fail?: { zh: string; action?: string }
        sessionId: string | null
        baseline: number
      }>('/api/writer/chapter/finalize', {
        bookId, no: selNo, sessionId: mem.sessionId, baseline: mem.baseline,
      })
      memSess.current = { sessionId: r.sessionId ?? undefined, baseline: r.baseline }
      if (r.fail) {
        showToast(`回写失败：${r.fail.zh}${r.fail.action ? `（${r.fail.action}）` : ''}；可稍后重试`, true)
      } else {
        const paid = r.paidForeshadows?.length ?? 0
        const tail = r.pending.length > 0
          ? `${r.pending.length} 条记忆待确认，请到「记忆」页逐条确认`
          : '无新增待确认记忆'
        showToast(`第 ${selNo} 章定稿完成：摘要已更新${paid > 0 ? `，自动销账 ${paid} 条伏笔` : ''}；${tail}`)
        reloadDetail()
        reloadChapters()
      }
    } catch (err) {
      showToast(errMsg(err), true)
    } finally {
      setFinBusy(false)
    }
  }, [bookId, content, reloadChapters, reloadDetail, selNo, showToast])

  const deleteChapter = useCallback(async () => {
    if (selNo == null) return
    try {
      await apiPost('/api/writer/chapter/delete', { bookId, no: selNo })
      setDelConfirm(false)
      setCh(null)
      setSelNo(null)
      setContent('')
      setQuality(null)
      setReview(null)
      showToast(`第 ${selNo} 章已删除`)
      reloadChapters()
      reloadDetail()
    } catch (err) {
      showToast(errMsg(err), true)
    }
  }, [bookId, reloadChapters, reloadDetail, selNo, showToast])

  /** 一键成书：批量写到目标章数。后端自动续纲/质检重试/定稿/记忆入册，SSE 只报进度帧。 */
  const handleBookFrame = useCallback((frame: SseFrame): boolean | void => {
    const type = frame['type']
    if (type === 'plan') {
      const t = frameNum(frame, 'target') ?? 100
      setBookRun(r => r ? { ...r, target: t, message: `目标 ${t} 章，已完成 ${frameNum(frame, 'already') ?? 0} 章，接着写…` } : r)
      return false
    }
    if (type === 'beats/start') {
      setBookRun(r => r ? { ...r, message: `章纲不够，正在续排约 ${frameNum(frame, 'count')} 章新章纲…` } : r)
      return false
    }
    if (type === 'beats/done') {
      setBookRun(r => r ? { ...r, message: `章纲已续排 ${frameNum(frame, 'added')} 章` } : r)
      reloadDetail()
      return false
    }
    if (type === 'chapter/skip') {
      const no = frameNum(frame, 'no') ?? 0
      const rejected = frameStr(frame, 'reason') === 'QUALITY_REJECT'
      setBookRun(r => r ? {
        ...r, current: no, skipped: r.skipped + 1,
        message: rejected ? `第 ${no} 章质检不合格，已跳过` : `第 ${no} 章已是定稿，跳过`,
      } : r)
      return false
    }
    if (type === 'chapter/start') {
      const no = frameNum(frame, 'no') ?? 0
      setBookRun(r => r ? { ...r, current: no, message: `正在写第 ${no} 章「${frameStr(frame, 'title')}」…` } : r)
      return false
    }
    if (type === 'chapter/retry') {
      const no = frameNum(frame, 'no')
      const reason = frameStr(frame, 'reason')
      const grade = frameStr(frame, 'grade') as QualityGrade | null
      const attempt = frameNum(frame, 'attempt')
      const why = grade
        ? (GRADE_LABEL[grade] ?? grade)
        : reason === 'WORDS_SHORT' ? '字数偏短' : reason === 'HOOK_WEAK' ? '章末钩子偏弱' : reason
      setBookRun(r => r ? {
        ...r,
        message: `第 ${no} 章质检未过（${why}）${attempt ? `，定向重写第 ${attempt} 次…` : '，自动重写…'}`,
      } : r)
      return false
    }
    if (type === 'chapter/accept') {
      const no = frameNum(frame, 'no') ?? 0
      const grade = frameStr(frame, 'grade') as QualityGrade | null
      const n = frameNum(frame, 'acceptedAfterRewrites') ?? 0
      setBookRun(r => r ? {
        ...r,
        message: `第 ${no} 章重写 ${n} 次后接受${grade ? `（${GRADE_LABEL[grade] ?? grade}）` : ''}`,
      } : r)
      return false
    }
    if (type === 'chapter/reject') {
      const no = frameNum(frame, 'no') ?? 0
      setBookRun(r => r ? {
        ...r, rejected: r.rejected + 1,
        message: `第 ${no} 章重写后仍不合格，跳过（可稍后单独重写）`,
      } : r)
      return false
    }
    if (type === 'chapter/done') {
      const no = frameNum(frame, 'no') ?? 0
      const w = frameNum(frame, 'words') ?? 0
      const retried = frameNum(frame, 'retried') ?? 0
      const grade = frameStr(frame, 'grade') as QualityGrade | null
      setBookRun(r => r ? {
        ...r,
        generated: r.generated + 1, words: r.words + w,
        message: `第 ${no} 章初稿完成${grade ? `（${GRADE_LABEL[grade] ?? grade}）` : ''}（${fmtWords(w)}${retried > 0 ? `，重写 ${retried} 次` : ''}）`,
      } : r)
      return false
    }
    if (type === 'finalize/start') {
      setBookRun(r => r ? { ...r, message: `第 ${frameNum(frame, 'no')} 章定稿回写并自动入册…` } : r)
      return false
    }
    if (type === 'finalize/fail') {
      setBookRun(r => r ? {
        ...r, failures: r.failures + 1,
        message: `第 ${frameNum(frame, 'no')} 章定稿失败：${frameStr(frame, 'message')}，继续下一章`,
      } : r)
      return false
    }
    if (type === 'finalize/done') {
      const paid = frameNum(frame, 'paid') ?? 0
      setBookRun(r => r ? {
        ...r,
        message: `第 ${frameNum(frame, 'no')} 章已定稿，摘要已更新${paid > 0 ? `，销账 ${paid} 条伏笔` : ''}，记忆自动入册 ${frameNum(frame, 'applied')}/${frameNum(frame, 'total')} 条`,
      } : r)
      reloadDetail()
      reloadChapters()
      return false
    }
    if (type === 'error') {
      setBookRun(r => r ? { ...r, message: frameStr(frame, 'message') || '批量生成出错' } : r)
      return false
    }
    if (type === 'done') {
      const aborted = frame['aborted'] === true
      const finished = frame['finished'] === true
      const generated = frameNum(frame, 'generated') ?? 0
      const skipped = frameNum(frame, 'skipped') ?? 0
      const failures = frameNum(frame, 'failures') ?? 0
      const rejected = frameNum(frame, 'qualityFailures') ?? 0
      setBookRun(r => r ? {
        ...r,
        generated, skipped, failures, rejected, words: frameNum(frame, 'words') ?? 0,
        current: null, phase: 'done', finished,
        message: finished
          ? `全书完成！目标 ${frameNum(frame, 'target')} 章已全部定稿${failures > 0 ? `（${failures} 章定稿失败，可单独重试）` : ''}${rejected > 0 ? `（${rejected} 章质检跳过，可单独重写）` : ''}`
          : aborted
            ? `已停止：本轮生成 ${generated} 章、跳过 ${skipped} 章，进度已保存，可随时继续`
            : `本轮结束：生成 ${generated} 章、跳过 ${skipped} 章${failures > 0 ? `，${failures} 章失败` : ''}${rejected > 0 ? `，${rejected} 章质检跳过` : ''}`,
      } : r)
      reloadDetail()
      reloadChapters()
      return true
    }
    return false
  }, [reloadChapters, reloadDetail])

  const startBookRun = useCallback((from: number, target: number) => {
    if (gen) {
      showToast('正在生成单章，请先完成或停止', true)
      return
    }
    bookAbort.current?.abort()
    const ctrl = new AbortController()
    bookAbort.current = ctrl
    setBookRun({ target, current: null, generated: 0, skipped: 0, words: 0, failures: 0, rejected: 0, message: '正在准备…', phase: 'run', finished: false })
    // 任务在服务端常驻：断线/刷新只取消订阅，生成继续；重新进入页面会自动接回。
    void postSse('/api/writer/generate/book', { bookId, target, from }, handleBookFrame, ctrl.signal).catch(err => {
      if (!ctrl.signal.aborted) {
        setBookRun(r => r ? { ...r, phase: 'done', message: `连接中断：${errMsg(err)}` } : r)
      }
    })
  }, [bookId, gen, handleBookFrame, showToast])

  /** 接回正在运行的一键成书任务（回放已发生的进度帧）。 */
  const attachBookRun = useCallback((target: number) => {
    if (bookAbort.current && !bookAbort.current.signal.aborted) return
    const ctrl = new AbortController()
    bookAbort.current = ctrl
    setBookRun(r => r ?? { target, current: null, generated: 0, skipped: 0, words: 0, failures: 0, rejected: 0, message: '正在接回后台任务…', phase: 'run', finished: false })
    void getSse(`/api/writer/generate/book/follow?bookId=${encodeURIComponent(bookId)}`, handleBookFrame, ctrl.signal)
      .then(() => {
        // 订阅自然结束而没收到 done（如任务刚好已收尾）→ 不留死在「接回中」
        if (ctrl.signal.aborted) return
        setBookRun(r => r && r.phase === 'run' ? { ...r, phase: 'done', message: '后台任务已结束（可能本轮已收尾）' } : r)
      })
      .catch(err => {
        if (!ctrl.signal.aborted) {
          setBookRun(r => r ? { ...r, phase: 'done', message: `接回失败：${errMsg(err)}` } : r)
        }
      })
  }, [bookId, handleBookFrame])

  // 进入作品页时自动接回后台仍在跑的一键成书任务
  useEffect(() => {
    let cancelled = false
    void apiGet<{ running: boolean; target?: number }>(`/api/writer/generate/book/status?bookId=${encodeURIComponent(bookId)}`)
      .then(r => {
        if (cancelled || !r.running) return
        attachBookRun(r.target ?? 100)
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [attachBookRun, bookId])

  const stopBookRun = useCallback(() => {
    setBookRun(r => r ? { ...r, message: '正在停止…（等当前章节收尾）' } : r)
    // 终止服务端任务；本页订阅保持打开，收到 done{aborted:true} 后正常收尾
    void apiPost('/api/writer/generate/book/stop', { bookId }).catch(err => showToast(errMsg(err), true))
  }, [bookId, showToast])

  // ── 全书体检 ──

  /** 全书体检：逐章跨章一致性快检（报告落库，不写正文；完成后弹报告，中止也保留已检部分）。 */
  const startInspect = useCallback(() => {
    if (bookRun?.phase === 'run' || gen) {
      showToast('正在写作中，请先完成再体检', true)
      return
    }
    inspectAbort.current?.abort()
    const ctrl = new AbortController()
    inspectAbort.current = ctrl
    inspectMine.current = true
    const results: InspectChapterResult[] = []
    const startedAt = Date.now()
    setInspectReport(null)
    setInspectFilter('all')
    setInspectElapsed(0)
    setInspectRun({
      total: 0, inspected: 0, failed: 0, issues: 0, message: '正在准备…', phase: 'run',
      report: [], warns: [], skipped: null, from: 0, to: 0, bookChapters: 0, startedAt, elapsedMs: 0, currentNo: null, currentIndex: 0, aborted: false,
    })
    const range = {
      ...(inspectFrom > 1 ? { from: inspectFrom } : {}),
      ...(inspectTo > 0 ? { to: inspectTo } : {}),
    }
    void postSse('/api/writer/inspect/book', { bookId, ...range }, frame => {
      const type = frameStr(frame, 'type')
      if (type === 'plan') {
        const total = frameNum(frame, 'total') ?? 0
        const bookChapters = frameNum(frame, 'bookChapters') ?? 0
        const skipped = frameObj<InspectSkipped>(frame, 'skipped') ?? { notFinal: 0, empty: 0, noBeat: 0 }
        const from = frameNum(frame, 'from') ?? 0
        const to = frameNum(frame, 'to') ?? 0
        if (total === 0) {
          // 没有可检的章时服务端会立刻结束流：这里必须自己把 phase 转 done，
          // 否则进度条与「停止」按钮会一直挂在页面上（readSse 结束后没有其它回调）。
          const why = skippedText(skipped)
          setInspectRun(r => r ? {
            ...r,
            phase: 'done',
            total: 0, bookChapters, skipped, from, to,
            message: why === ''
              ? '没有可检的章：区间内没有已定稿且带正文的章节'
              : `没有可检的章：${why}（只检已定稿且有正文的章节）`,
          } : r)
          return true
        }
        setInspectRun(r => r ? {
          ...r, total, bookChapters, skipped, from, to,
          message: `共 ${total} 章待检…`,
        } : r)
        return false
      }
      if (type === 'chapter/start') {
        const no = frameNum(frame, 'no') ?? 0
        const index = frameNum(frame, 'index') ?? 0
        setInspectRun(r => r ? { ...r, currentNo: no, currentIndex: index, message: `正在体检第 ${no} 章…` } : r)
        return false
      }
      if (type === 'chapter/retry') {
        const no = frameNum(frame, 'no') ?? 0
        const attempt = frameNum(frame, 'attempt') ?? 1
        const reason = frameStr(frame, 'reason') || '输出不可解析'
        setInspectRun(r => r ? { ...r, message: `第 ${no} 章审查失败（${reason}），第 ${attempt} 次重试…` } : r)
        return false
      }
      if (type === 'chapter/done') {
        const rec: InspectChapterResult = {
          no: frameNum(frame, 'no') ?? 0,
          ok: frame['ok'] === true,
          failureCode: frameStr(frame, 'failureCode') || undefined,
          failureZh: frameStr(frame, 'failureZh') || undefined,
          failureAction: frameStr(frame, 'failureAction') || undefined,
          ms: frameNum(frame, 'ms') ?? 0,
          words: frameNum(frame, 'words') ?? 0,
          segments: frameNum(frame, 'segments') ?? 1,
          attempts: frameNum(frame, 'attempts') ?? 0,
          warns: frameObj<string[]>(frame, 'warns') ?? undefined,
          contentHash: frameStr(frame, 'contentHash') || undefined,
          issues: frameObj<InspectIssue[]>(frame, 'issues') ?? [],
        }
        results.push(rec)
        setInspectRun(r => r ? {
          ...r,
          inspected: r.inspected + 1,
          failed: r.failed + (rec.ok ? 0 : 1),
          issues: r.issues + rec.issues.length,
          report: [...r.report, rec],
          warns: [...new Set([...r.warns, ...(rec.warns ?? [])])],
          message: rec.ok
            ? `第 ${rec.no} 章完成：${rec.issues.length} 个问题`
            : `第 ${rec.no} 章审查失败：${rec.failureZh ?? '未知原因'}`,
        } : r)
        return false
      }
      if (type === 'done') {
        const report: InspectReportRec = {
          bookId,
          ts: frameNum(frame, 'ts') ?? startedAt,
          from: frameNum(frame, 'from') ?? 0,
          to: frameNum(frame, 'to') ?? 0,
          bookChapters: frameNum(frame, 'bookChapters') ?? 0,
          total: frameNum(frame, 'total') ?? results.length,
          inspected: frameNum(frame, 'inspected') ?? results.length,
          failed: frameNum(frame, 'failed') ?? results.filter(c => !c.ok).length,
          issueCount: frameNum(frame, 'issueCount') ?? results.reduce((n, c) => n + c.issues.length, 0),
          aborted: frame['aborted'] === true,
          elapsedMs: frameNum(frame, 'elapsedMs') ?? (Date.now() - startedAt),
          skipped: frameObj<InspectSkipped>(frame, 'skipped') ?? { notFinal: 0, empty: 0, noBeat: 0 },
          outlineSig: frameStr(frame, 'outlineSig') || undefined,
          trimmed: (frameStr(frame, 'trimmed') || undefined) as InspectReportRec['trimmed'],
          droppedChapters: frameNum(frame, 'droppedChapters') ?? undefined,
          modelWarnings: frameObj<string[]>(frame, 'modelWarnings') ?? undefined,
          chapters: frameObj<InspectChapterResult[]>(frame, 'chapters') ?? results,
          staleForeshadows: frameObj<InspectReportRec['staleForeshadows']>(frame, 'staleForeshadows') ?? [],
          staleForeshadowTotal: frameNum(frame, 'staleForeshadowTotal') ?? undefined,
        }
        setInspectHistory(report)
        setInspectRun(r => r ? {
          ...r,
          phase: 'done',
          total: report.total,
          inspected: report.inspected,
          failed: report.failed,
          issues: report.issueCount,
          report: report.chapters,
          elapsedMs: report.elapsedMs,
          aborted: report.aborted,
          currentNo: null,
          message: `体检完成：${report.inspected}/${report.total} 章 · ${report.issueCount} 个问题${report.failed > 0 ? ` · ${report.failed} 章失败` : ''}`,
        } : r)
        if (report.issueCount > 0 || report.failed > 0) {
          setInspectFilter('all')
          setInspectReport(report)
        }
        return true
      }
      if (type === 'error') {
        const code = frameStr(frame, 'code')
        const msg = frameStr(frame, 'message') || '服务错误'
        setInspectRun(r => r ? {
          ...r,
          phase: 'done',
          // BUSY：别处正在体检，不是失败，提示语不要再套「体检失败」
          message: code === 'BUSY' ? msg : `体检失败：${msg}`,
        } : r)
        if (code === 'BUSY') {
          const run = frameObj<{ startedAt: number; total: number; inspected: number; failed: number; issues: number; currentNo: number | null }>(frame, 'running')
          if (run) setInspectAway({ running: true, ...run })
          // 让状态轮询接上（否则横幅停在「已检 N 章」不再更新）
          setAwayPoll(v => v + 1)
        }
        return true
      }
      return false
    }, ctrl.signal).catch(err => {
      if (!ctrl.signal.aborted) {
        setInspectRun(r => r ? { ...r, phase: 'done', message: `连接中断：${errMsg(err)}` } : r)
      }
    }).finally(() => {
      // 只清理自己这一次：停止后立刻重开时，新连接的 ctrl 不能被旧的收尾误清。
      if (inspectAbort.current !== ctrl) return
      inspectAbort.current = null
      inspectMine.current = false
      // 体检结束后重新查一次「别处是否正在体检」，让别的窗口开跑时本窗口能立刻出横幅。
      setAwayPoll(v => v + 1)
    })
  }, [bookId, bookRun, gen, showToast, inspectFrom, inspectTo])

  /** 当前进度态 → 报告对象（完成/中止/失败都能复用，保证「随时可看」）。 */
  const inspectReportOf = useCallback((r: InspectRunState): InspectReportRec => ({
    bookId,
    ts: r.startedAt,
    from: r.from,
    to: r.to,
    bookChapters: r.bookChapters,
    total: r.total,
    inspected: r.inspected,
    failed: r.failed,
    issueCount: r.issues,
    aborted: r.aborted,
    elapsedMs: r.elapsedMs > 0 ? r.elapsedMs : Date.now() - r.startedAt,
    skipped: r.skipped ?? { notFinal: 0, empty: 0, noBeat: 0 },
    modelWarnings: r.warns.length > 0 ? r.warns : undefined,
    chapters: [...r.report].sort((a, b) => a.no - b.no),
    staleForeshadows: inspectHistory?.staleForeshadows ?? [],
    staleForeshadowTotal: inspectHistory?.staleForeshadowTotal,
  }), [bookId, inspectHistory])

  /** 停止体检：断开连接，已检部分立即转成可查看的报告（服务端同样已落库）。 */
  const stopInspect = useCallback(() => {
    inspectAbort.current?.abort()
    const cur = inspectRun
    setInspectRun(r => r ? {
      ...r,
      phase: 'done',
      aborted: true,
      elapsedMs: Date.now() - r.startedAt,
      message: `体检已停止：已检 ${r.inspected}/${r.total} 章 · ${r.issues} 个问题${r.failed > 0 ? ` · ${r.failed} 章失败` : ''}`,
    } : r)
    if (cur && cur.report.length > 0) {
      setInspectFilter('all')
      // 注意：cur 是 setState 之前的快照，aborted/elapsedMs 必须显式覆盖，
      // 否则报告徽标会显示「已完成」而不是「已停止」。
      setInspectReport(inspectReportOf({ ...cur, aborted: true, elapsedMs: Date.now() - cur.startedAt }))
    }
  }, [inspectReportOf, inspectRun])

  /** 报告章号 → 直接在编辑器打开该章（顺手改）。 */
  const jumpToChapter = useCallback((no: number) => {
    setInspectReport(null)
    openChapter(no)
  }, [openChapter])

  /** 复制报告为 Markdown（贴笔记/发给协作者对照改稿）。 */
  const copyInspectReport = useCallback(async () => {
    const rep = inspectReport
    if (!rep) return
    const lines: string[] = [`# 全书体检报告 ·《${book?.name ?? ''}》`, '']
    lines.push(`- 时间：${fmtTime(rep.ts)}`)
    lines.push(`- 范围：第 ${rep.from}–${rep.to} 章（全书 ${rep.bookChapters} 章，本次计划检 ${rep.total} 章）`)
    lines.push(`- 结果：已检 ${rep.inspected}/${rep.total} 章 · 问题 ${rep.issueCount} 个 · 失败 ${rep.failed} 章 · 耗时 ${fmtDur(rep.elapsedMs)}${rep.aborted ? ' · 中途停止' : ''}`)
    const sk = skippedText(rep.skipped)
    if (sk) lines.push(`- 未检：${sk}`)
    if ((rep.modelWarnings ?? []).length > 0) lines.push(`- 模型提示：${(rep.modelWarnings ?? []).join('；')}`)
    if (rep.stale && (rep.stale.outlineChanged || rep.stale.changed.length > 0 || rep.stale.missing.length > 0)) {
      const bits = [
        rep.stale.outlineChanged ? '大纲/定稿状态已变' : '',
        rep.stale.changed.length > 0 ? `第 ${fmtNoList(rep.stale.changed)} 章正文已改` : '',
        rep.stale.missing.length > 0 ? `第 ${fmtNoList(rep.stale.missing)} 章正文已删/清空` : '',
      ].filter(Boolean)
      lines.push(`- ⚠ 报告已过期：${bits.join('；')}`)
    }
    if (rep.trimmed) {
      lines.push(`- 报告过大已精简：${INSPECT_TRIM_LABEL[rep.trimmed]}${rep.droppedChapters ? `，${rep.droppedChapters} 章明细未保留` : ''}`)
    }
    if (rep.staleForeshadows.length > 0) {
      const foresTotal = rep.staleForeshadowTotal ?? rep.staleForeshadows.length
      lines.push('', `## 伏笔逾期未回收（共 ${foresTotal} 条${foresTotal > rep.staleForeshadows.length ? `，下列逾期最久的 ${rep.staleForeshadows.length} 条` : ''}）`)
      for (const f of rep.staleForeshadows) {
        lines.push(`- 第 ${f.plantedAt} 章埋下：${f.desc}${f.suggestPayoffAt != null ? `（建议第 ${f.suggestPayoffAt} 章前后回收）` : ''}`)
      }
    }
    // 零问题/明细被精简时没有章节卡片可列，结论要单独写一行，否则导出的 md 只有统计没有结论。
    if (rep.chapters.length === 0 && rep.inspected > 0) {
      lines.push('', '## 结论')
      lines.push(rep.issueCount === 0 && rep.failed === 0
        ? `已检 ${rep.inspected} 章，未发现问题。`
        : `已检 ${rep.inspected} 章：问题 ${rep.issueCount} 个 · 失败 ${rep.failed} 章（明细未保留）。`)
    }
    for (const c of rep.chapters) {
      if (c.ok && c.issues.length === 0) continue
      lines.push('', `## 第 ${c.no} 章${c.ok ? `（${c.issues.length} 个问题）` : '（审查失败）'}`)
      if (!c.ok) lines.push(`- 失败原因：${c.failureZh ?? '未知'}${c.failureAction ? `（${c.failureAction}）` : ''}`)
      for (const it of c.issues) {
        const ev = it.evidence ? `（原文：「${it.evidence}」）` : ''
        lines.push(`- [${INSPECT_SEVERITY_LABEL[it.severity]}·${INSPECT_TYPE_LABEL[it.type]}] ${it.message}${ev}`)
      }
    }
    const text = lines.join('\n')
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      } else {
        // Tauri webview 下 clipboard API 可能不可用：退回隐藏 textarea + execCommand
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        const ok = document.execCommand('copy')
        document.body.removeChild(ta)
        if (!ok) throw new Error('copy failed')
      }
      showToast('报告已复制为 Markdown')
    } catch {
      showToast('复制失败：当前环境不允许访问剪贴板', true)
    }
  }, [book?.name, inspectReport, showToast])

  /** 清除落库的体检报告（只删报告，不动正文/设定/记忆）。 */
  const clearInspectReport = useCallback(async () => {
    if (inspectRun?.phase === 'run') {
      showToast('体检进行中，请先停止再清除记录', true)
      return
    }
    try {
      await apiPost('/api/writer/inspect/report/clear', { bookId })
      setInspectReport(null)
      setInspectHistory(null)
      setInspectRun(null)
      showToast('体检报告已清除')
    } catch (err) {
      showToast(errMsg(err), true)
    }
  }, [bookId, inspectRun, showToast])

  /** LLM 审稿：合并 AI 味 / 不确定密度 / 连续性，一次同步调用。 */
  const reviewChapter = useCallback(async () => {
    if (selNo == null || content.trim() === '') return
    setReviewBusy(true)
    try {
      const sess = chSess.current
      const r = await apiPost<{
        review?: ChapterReview
        quality?: Record<string, unknown>
        fail?: { zh: string; action?: string }
        sessionId: string | null
        baseline: number
      }>('/api/writer/review', {
        bookId, no: selNo, sessionId: sess.sessionId, baseline: sess.baseline,
      })
      chSess.current = { sessionId: r.sessionId ?? undefined, baseline: r.baseline }
      if (r.fail) {
        showToast(`审稿失败：${r.fail.zh}${r.fail.action ? `（${r.fail.action}）` : ''}；可稍后重试`, true)
        return
      }
      if (!r.review) return
      setReview(r.review)
      // 服务端把审稿结果与（旧稿时铺底的）粗筛报告合并回写了 quality，同步本地
      if (r.quality && typeof (r.quality as { passed?: unknown }).passed === 'boolean') {
        setQuality(r.quality as unknown as QualityReport)
      }
      showToast(r.review.blockCount > 0
        ? `审稿完成：${r.review.blockCount} 条必改、${r.review.warnCount} 条建议`
        : '审稿完成：无必改项')
    } catch (err) {
      showToast(errMsg(err), true)
    } finally {
      setReviewBusy(false)
    }
  }, [bookId, content, selNo, showToast])

  /* ── 记忆复核（stale 标记的出口）───────────────── */

  /**
   * 处理一条「待复核」记忆。
   * - keep：维持原记录（只清标记，一次轻量请求）
   * - refresh：按出处章当前正文重提取（一次模型调用，慢，按钮上要显示忙碌态）
   */
  const reviewMemory = useCallback(async (kind: 'setting' | 'foreshadow', id: string, action: 'keep' | 'refresh') => {
    const key = `${kind}:${id}:${action}`
    setMemoryBusy(key)
    try {
      const r = await apiPost<{
        state?: 'same' | 'updated' | 'absent'
        note?: string
        fail?: { code?: string; zh?: string }
      }>('/api/writer/memory/review', { bookId, kind, id, action })
      if (r?.fail) {
        showToast(`复核没成功：${r.fail.zh ?? r.fail.code ?? '模型没给出结论'}（标记保留，可稍后重试）`, true)
        return
      }
      const stateWord = r?.state === 'updated' ? '已按当前正文更新' : r?.state === 'absent' ? '当前正文未再出现' : '与正文一致'
      showToast(action === 'keep' ? '已维持原记录，待复核标记已清除' : `已复核：${stateWord}${r?.note ? `（${r.note}）` : ''}`)
      reloadDetail()
    } catch (err) {
      showToast(errMsg(err), true)
    } finally {
      setMemoryBusy(null)
    }
  }, [bookId, reloadDetail, showToast])

  /* ── 历史摘要补全（summary-only 回填）：只写 chapter.summary ──── */

  /** 拉缺口统计（缺摘要 / 待复核章数）。 */
  const reloadSummaryGap = useCallback(() => {
    void apiGet<SummaryGap>(`/api/writer/chapter/summary-gap?bookId=${encodeURIComponent(bookId)}`)
      .then(g => setSumGap(g))
      .catch(() => {})
  }, [bookId])

  /**
   * 批量补摘要。force=true 时连已有摘要也重补。
   * 一次最多 30 章（后端封顶），跑完再点一次继续——比一个请求挂十几分钟稳。
   */
  const startSummaryBackfill = useCallback((force: boolean) => {
    if (sumMine.current) {
      showToast('正在补摘要，请等它结束或先点停止', true)
      return
    }
    sumAbort.current?.abort()
    const ctrl = new AbortController()
    sumAbort.current = ctrl
    sumMine.current = true
    const startedAt = Date.now()
    const failures: { no: number; message: string }[] = []
    setSumRun({
      total: 0, done: 0, failed: 0, remaining: 0, message: '正在准备…', phase: 'run',
      currentNo: null, currentIndex: 0, startedAt, elapsedMs: 0, failures: [],
    })
    void postSse('/api/writer/chapter/summary-backfill', { bookId, ...(force ? { force: true } : {}) }, frame => {
      const type = frameStr(frame, 'type')
      if (type === 'start') {
        const total = frameNum(frame, 'total') ?? 0
        const remaining = frameNum(frame, 'remaining') ?? 0
        if (total === 0) {
          // 服务端直接收尾的短路帧：这里必须自己转 done，否则进度条永远挂着
          setSumRun(r => r ? { ...r, phase: 'done', total: 0, remaining, message: frameStr(frame, 'message') || '没有待补的章节摘要' } : r)
          return true
        }
        setSumRun(r => r ? { ...r, total, remaining, message: frameStr(frame, 'message') || `本次补 ${total} 章…` } : r)
        return false
      }
      if (type === 'chapter/start') {
        const no = frameNum(frame, 'no') ?? 0
        const index = frameNum(frame, 'index') ?? 0
        setSumRun(r => r ? { ...r, currentNo: no, currentIndex: index, message: `正在补第 ${no} 章摘要…` } : r)
        return false
      }
      if (type === 'chapter/done') {
        const no = frameNum(frame, 'no') ?? 0
        const chars = frameNum(frame, 'chars') ?? 0
        setSumRun(r => r ? {
          ...r, done: r.done + 1, currentNo: no,
          message: `第 ${no} 章摘要已写入（${chars} 字）…`,
        } : r)
        return false
      }
      if (type === 'chapter/fail') {
        const no = frameNum(frame, 'no') ?? 0
        const msg = frameStr(frame, 'message') || '模型未返回可用结果'
        failures.push({ no, message: msg })
        setSumRun(r => r ? {
          ...r, failed: r.failed + 1, currentNo: no,
          failures: [...r.failures, { no, message: msg }],
          message: `第 ${no} 章没成功：${msg}`,
        } : r)
        return false
      }
      if (type === 'error') {
        setSumRun(r => r ? { ...r, phase: 'done', message: frameStr(frame, 'message') || '启动失败' } : r)
        return true
      }
      if (type === 'done') {
        const done = frameNum(frame, 'done') ?? 0
        const failed = frameNum(frame, 'failed') ?? 0
        const remaining = frameNum(frame, 'remaining') ?? 0
        const stopped = frame['stopped'] === true
        setSumRun(r => r ? {
          ...r,
          phase: 'done',
          done, failed, remaining,
          currentNo: null,
          elapsedMs: frameNum(frame, 'elapsedMs') ?? (Date.now() - startedAt),
          message: stopped
            ? `已停止：本次补好 ${done} 章${failed > 0 ? `，失败 ${failed} 章` : ''}；还剩 ${remaining} 章待补`
            : remaining > 0
              ? `本次补好 ${done} 章${failed > 0 ? `，失败 ${failed} 章` : ''}；还剩 ${remaining} 章，可再点一次继续`
              : `全部补完：本次 ${done} 章${failed > 0 ? `，失败 ${failed} 章（可重试）` : ''}`,
        } : r)
        reloadDetail()
        return true
      }
      return false
    }, ctrl.signal)
      .catch(err => {
        if (ctrl.signal.aborted) return
        setSumRun(r => r ? { ...r, phase: 'done', message: `连接中断：${errMsg(err)}` } : r)
      })
      .finally(() => {
        sumMine.current = false
        reloadSummaryGap()
      })
  }, [bookId, reloadDetail, reloadSummaryGap, showToast])

  const stopSummaryBackfill = useCallback(() => {
    setSumRun(r => r ? { ...r, message: '正在停止…（等当前章收尾）' } : r)
    sumAbort.current?.abort()
  }, [])

  /**
   * 按现有章摘要重建全局前情摘要（≤40 章一次压完，更多则分批再合并）。
   * 覆盖 book.memorySummary，所以按钮走一次二次确认。
   */
  const rebuildGlobalSummary = useCallback(() => {
    if (!rebuildConfirm) {
      setRebuildConfirm(true)
      setRebuildMsg('会覆盖当前「全局剧情摘要」的内容（手改的也会被替换）。再点一次确认。')
      return
    }
    if (rebuildBusy) return
    setRebuildConfirm(false)
    setRebuildBusy(true)
    setRebuildMsg('正在准备…')
    const ctrl = new AbortController()
    rebuildAbort.current = ctrl
    void postSse('/api/writer/memory/rebuild', { bookId }, frame => {
      const type = frameStr(frame, 'type')
      if (type === 'step') {
        const idx = frameNum(frame, 'index') ?? 0
        const total = frameNum(frame, 'total') ?? 0
        const msg = frameStr(frame, 'message') || '处理中…'
        setRebuildMsg(total > 0 ? `${msg}（${idx}/${total}）` : msg)
        return false
      }
      if (type === 'error') {
        setRebuildMsg(`重建失败：${frameStr(frame, 'message') || '模型没返回可用结果'}`)
        return true
      }
      if (type === 'done') {
        const chars = frameNum(frame, 'chars') ?? 0
        const through = frameNum(frame, 'throughNo') ?? 0
        const batches = frameNum(frame, 'batches') ?? 1
        setRebuildMsg(`已重建：截至第 ${through} 章，${chars} 字${batches > 1 ? `（${batches} 批合并）` : ''}`)
        showToast(`全局前情摘要已重建（截至第 ${through} 章，${chars} 字）`)
        reloadDetail()
        return true
      }
      return false
    }, ctrl.signal)
      .catch(err => {
        if (!ctrl.signal.aborted) setRebuildMsg(`重建失败：${errMsg(err)}`)
      })
      .finally(() => setRebuildBusy(false))
  }, [bookId, rebuildBusy, rebuildConfirm, reloadDetail, showToast])

  // 二次确认 8 秒后自动复位：避免「点了确认按钮但没再点」，下次误触直接覆盖
  useEffect(() => {
    if (!rebuildConfirm) return
    const t = setTimeout(() => {
      setRebuildConfirm(false)
      setRebuildMsg('')
    }, 8000)
    return () => clearTimeout(t)
  }, [rebuildConfirm])

  /** 切到「记忆」页时拉一次缺口；别处（另一个窗口）正在补时定时刷新进度。 */
  const sumAway = sumGap?.running != null && sumRun?.phase !== 'run'
  useEffect(() => {
    if (tab !== 'memory') return
    reloadSummaryGap()
    if (!sumAway) return
    const t = setInterval(reloadSummaryGap, 4000)
    return () => clearInterval(t)
  }, [tab, sumAway, reloadSummaryGap])

  /* ── 设定：渐进开放（从第几卷起揭晓）─────────────── */

  const saveSettingVolume = useCallback(async (id: string, raw: string) => {    const v = raw.trim()
    const n = v === '' ? null : Number(v)
    if (n != null && (!Number.isInteger(n) || n < 1 || n > 99)) {
      showToast('卷号需为 1–99 的整数；留空 = 全书可见', true)
      return
    }
    try {
      await apiPost<{ id: string; visibleFromVolume: number | null }>('/api/writer/setting/update', { id, visibleFromVolume: n })
      showToast(n == null ? '已设为全书可见' : `已设为第 ${n} 卷起揭晓（本卷只给名字）`)
      reloadDetail()
    } catch (err) {
      showToast(errMsg(err), true)
    }
  }, [reloadDetail, showToast])

  /* ── 段级改写（M2）：只改选区，不写库 ───────────────── */
  const openRewrite = useCallback(() => {
    const el = contentRef.current
    if (!el) return
    const start = el.selectionStart ?? 0
    const end = el.selectionEnd ?? 0
    // 15 字以下没得改：模型只会把词换个说法，白烧一次调用
    if (end - start < 15) {
      showToast('请先在正文里选中要改写的一段（至少 15 字）', true)
      return
    }
    setRwPanel({ start, end, text: content.slice(start, end) })
    setRwInstruction('')
  }, [content, showToast])

  const submitRewrite = useCallback(async () => {
    if (!rwPanel || selNo == null) return
    const instruction = rwInstruction.trim()
    if (instruction === '') {
      showToast('请先填改写要求，例如「更紧凑」「加强冲突」', true)
      return
    }
    setRwBusy(true)
    try {
      const sess = chSess.current
      const r = await apiPost<{
        text?: string
        words?: number
        sourceWords?: number
        anchored?: boolean
        fail?: { zh: string; action?: string }
        sessionId: string | null
        baseline: number
      }>('/api/writer/chapter/rewrite', {
        bookId, no: selNo, text: rwPanel.text, instruction,
        sessionId: sess.sessionId, baseline: sess.baseline,
      })
      chSess.current = { sessionId: r.sessionId ?? undefined, baseline: r.baseline }
      if (r.fail) {
        showToast(`改写失败：${r.fail.zh}${r.fail.action ? `（${r.fail.action}）` : ''}；原文未改动`, true)
        return
      }
      if (!r.text) return
      // 只替换选区，其余原文一个字不动
      const next = content.slice(0, rwPanel.start) + r.text + content.slice(rwPanel.end)
      setRwUndo({ start: rwPanel.start, end: rwPanel.end, text: rwPanel.text, source: content })
      setContent(next)
      setDirty(true)
      setRwPanel(null)
      const caret = rwPanel.start + r.text.length
      requestAnimationFrame(() => {
        const el = contentRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange(caret, caret)
      })
      const note = r.anchored === false ? '；未在已保存正文里定位到这段，未带前后文' : ''
      showToast(`已改写 ${r.sourceWords ?? 0} → ${r.words ?? 0} 字${note}（记得保存）`)
    } catch (err) {
      showToast(errMsg(err), true)
    } finally {
      setRwBusy(false)
    }
  }, [bookId, content, rwInstruction, rwPanel, selNo, showToast])

  const undoRewrite = useCallback(() => {
    if (!rwUndo) return
    setContent(rwUndo.source)
    setDirty(true)
    setRwUndo(null)
    showToast('已撤销本次改写（还没保存的话，内容已回到改写前）')
  }, [rwUndo, showToast])

  /* ── 大纲 ─────────────────────────────────────────────── */

  const runBeats = useCallback((kind: 'more' | 'volume') => {
    beatsAbort.current?.abort()
    const ctrl = new AbortController()
    beatsAbort.current = ctrl
    setBeatsRun({ kind, text: '', err: null })
    const sess = olSess.current
    void postSse('/api/writer/generate/outline', {
      kind, bookId, sessionId: sess.sessionId, baseline: sess.baseline,
    }, (frame: SseFrame) => {
      if (frame['type'] === 'session') {
        olSess.current = { sessionId: frameStr(frame, 'sessionId'), baseline: frameNum(frame, 'baseline') }
        return false
      }
      if (frame['type'] === 'text') {
        const t = frameStr(frame, 'text')
        setBeatsRun(r => (r ? { ...r, text: t } : r))
        return false
      }
      if (frame['type'] === 'done') {
        const proposal = frameObj<BeatsProposal>(frame, 'proposal')
        if (proposal) {
          setBeatsProp({ proposal, kind })
          setBeatsRun(null)
        } else {
          setBeatsRun(r => (r ? { ...r, err: '提案解析失败，请重试' } : r))
        }
        return true
      }
      if (frame['type'] === 'error') {
        const msg = frameStr(frame, 'message') || '生成失败'
        const action = frameStr(frame, 'action')
        setBeatsRun(r => (r ? { ...r, err: action ? `${msg}（${action}）` : msg } : r))
        return true
      }
      return false
    }, ctrl.signal).catch(err => {
      if (!ctrl.signal.aborted) setBeatsRun({ kind, text: '', err: errMsg(err) })
    })
  }, [bookId])

  const confirmBeats = useCallback(async () => {
    if (!beatsProp || !book) return
    setBeatsBusy(true)
    try {
      await apiPost('/api/writer/book/update', beatsProp.kind === 'volume'
        ? { id: book.id, appendBeats: beatsProp.proposal.beats, newVolume: beatsProp.proposal.volume }
        : { id: book.id, appendBeats: beatsProp.proposal.beats })
      setBeatsProp(null)
      showToast(`已追加 ${beatsProp.proposal.beats.length} 章章纲${beatsProp.kind === 'volume' ? '，新卷已建立' : ''}`)
      reloadDetail()
    } catch (err) {
      showToast(errMsg(err), true)
    } finally {
      setBeatsBusy(false)
    }
  }, [book, beatsProp, reloadDetail, showToast])

  /* ── 记忆 ─────────────────────────────────────────────── */

  const saveMemory = useCallback(async () => {
    if (!book) return
    setMemBusy(true)
    try {
      await apiPost('/api/writer/book/update', { id: book.id, patch: { memorySummary: memDraft } })
      showToast('全局剧情摘要已保存')
      reloadDetail()
    } catch (err) {
      showToast(errMsg(err), true)
    } finally {
      setMemBusy(false)
    }
  }, [book, memDraft, reloadDetail, showToast])

  const confirmPending = useCallback(async (p: PendingRec, approve: boolean) => {
    setConfirmBusy(p.id)
    try {
      await apiPost('/api/writer/memory/confirm', { pendingId: p.id, approve })
      showToast(approve ? '该条记忆已入册' : '已忽略该条')
      reloadDetail()
    } catch (err) {
      showToast(errMsg(err), true)
    } finally {
      setConfirmBusy(null)
    }
  }, [reloadDetail, showToast])

  /* ── 渲染 ─────────────────────────────────────────────── */

  if (loadErr !== '') {
    return (
      <div className={s.page}>
        <div className={s.col}>
          <div className={s.errorText}>{loadErr}</div>
          <button className={s.btn} onClick={onBack} style={{ alignSelf: 'flex-start' }}>返回书架</button>
        </div>
      </div>
    )
  }

  if (!book) {
    return <div className={s.page}><div className={s.muted}>加载中…</div></div>
  }

  // `book` 非 null 即 detail 整体已载入（两者同源同设），TS 推不出这层关系，
  // 断言别名供下方 JSX 使用，避免闭包内丢失收窄。
  const d = detail as BookDetail

  const pendingBeatNo = book.outline.beats.find(b => b.status === 'pending')?.no ?? null
  const bookBusy = bookRun != null && bookRun.phase === 'run'
  const inspectBusy = (inspectRun != null && inspectRun.phase === 'run') || inspectAway != null

  /** 待确认条目正文的纯文本渲染。 */
  const pendingBody = (p: PendingRec): string => {
    switch (p.kind) {
      case 'summary':
        return String(p.payload['text'] ?? '')
      case 'state':
        return `${String(p.payload['name'] ?? '')}：${String(p.payload['state'] ?? '')}`
      case 'setting': {
        const kind = SETTING_KIND_LABEL[String(p.payload['kind'] ?? '')] ?? '世界观'
        const tags = Array.isArray(p.payload['tags']) ? (p.payload['tags'] as unknown[]).filter((t): t is string => typeof t === 'string') : []
        return `【${kind}】${String(p.payload['name'] ?? '')}：${String(p.payload['summary'] ?? '')}${tags.length > 0 ? `（${tags.join('、')}）` : ''}`
      }
      case 'foreshadow': {
        const pay = typeof p.payload['suggestPayoffAt'] === 'number' ? `（建议第 ${p.payload['suggestPayoffAt']} 章前后回收）` : ''
        return `${String(p.payload['desc'] ?? '')}${pay}`
      }
      case 'knowledge':
        return `${String(p.payload['name'] ?? '')}：知晓「${String(p.payload['fact'] ?? '')}」`
      case 'timeline': {
        const anchors = Array.isArray(p.payload['anchors']) ? p.payload['anchors'] as { scene?: string; start: string; gap: string; duration: string; end: string }[] : []
        if (anchors.length === 0) return '（无有效场景时间锚）'
        const first = anchors[0]!
        const head = first.scene ? `「${first.scene}」止于${first.end}` : `止于${first.end}`
        return `${anchors.length} 个场景时间锚：${head}${anchors.length > 1 ? ' 等' : ''}（确认后覆盖本章时间线）`
      }
    }
  }

  const statusTagCls = (st: string): string =>
    st === 'drafted' ? s.tagInfo : st === 'finalized' ? s.tagOk : ''

  return (
    <>
      <div className={s.topbar}>
        <button className={s.btnGhost} onClick={onBack}>← 书架</button>
        <div className={s.topbarTitle}>{book.name}</div>
        <span className={s.tag}>{book.genre}</span>
        {account && <span className={s.tiny}>{account.name}</span>}
        <span className={s.spacer} />
        {book.fanqieBookId && <span className={`${s.tag} ${s.tagCool}`}>已绑定平台</span>}
      </div>
      <div className={s.page}>
        <div className={s.tabs}>
          {TAB_META.map(t => (
            <button
              key={t.id}
              className={`${s.tab} ${tab === t.id ? s.tabActive : ''}`}
              onClick={() => setTab(t.id)}
            >{t.label}{t.id === 'memory' && d.pending.length > 0 ? `（${d.pending.length}）` : ''}</button>
          ))}
        </div>

        {/* ── 章节写作 ── */}
        {tab === 'write' && (
          <div className={s.work}>
            <div className={s.chPane}>
              <div className={s.row}>
                <button
                  className={s.btnPrimary}
                  disabled={gen != null || bookBusy || inspectBusy}
                  onClick={() => {
                    if (pendingBeatNo == null) { showToast('没有待写的章纲，请到「大纲」页续排', true); return }
                    genChapter(pendingBeatNo)
                  }}
                >写下一章</button>
                <span className={s.spacer} />
                <button
                  className={s.btn}
                  disabled={gen != null || bookBusy || inspectBusy}
                  title={inspectAway ? '另一个窗口正在体检这本书，请等它结束' : undefined}
                  onClick={() => setInspectConfirm(true)}
                >全书体检</button>
                {inspectHistory && (
                  <button
                    className={s.btnSm}
                    disabled={inspectBusy}
                    title={`上次体检：${fmtTime(inspectHistory.ts)} · ${inspectHistory.inspected}/${inspectHistory.total} 章 · ${inspectHistory.issueCount} 个问题`}
                    onClick={() => { setInspectFilter('all'); setInspectReport(inspectHistory) }}
                  >上次报告</button>
                )}
                <button
                  className={s.btn}
                  disabled={gen != null || bookBusy || inspectBusy}
                  onClick={() => {
                    // 预填：从已写最大章+1 接着写；终点优先用立项规划的总章数，无规划则 +99
                    const maxNo = book?.outline.beats.reduce((m, b) => Math.max(m, b.no), 0) ?? 0
                    const from = Math.min(maxNo + 1, 300)
                    const planned = book?.targetChapters ?? 0
                    setBookFrom(from)
                    setBookTarget(Math.min(Math.max(planned > from ? planned : from + 99, from), 300))
                    setBookConfirm(true)
                  }}
                >一键成书</button>
              </div>
              {bookRun && (bookRun.phase === 'run' ? (
                <div className={s.runBox}>
                  <div className={s.row}>
                    <span className={s.genDot} />
                    <span className={`${s.grow} ${s.ellipsis}`}>{bookRun.message}</span>
                  </div>
                  <div className={s.tiny}>
                    进度 第 {bookRun.current ?? '—'}/{bookRun.target} 章 · 生成 {bookRun.generated} · 跳过 {bookRun.skipped} · 累计 {fmtWords(bookRun.words)} · 失败 {bookRun.failures}{bookRun.rejected > 0 ? ` · 质检跳过 ${bookRun.rejected}` : ''}
                  </div>
                  <div className={s.row}>
                    <span className={s.spacer} />
                    <button className={s.btnSm} onClick={stopBookRun}>停止</button>
                  </div>
                </div>
              ) : (
                <div className={s.runBox}>
                  <div className={bookRun.failures > 0 ? s.errorText : undefined}>{bookRun.message}</div>
                  <div className={s.tiny}>
                    生成 {bookRun.generated} 章 · 跳过 {bookRun.skipped} 章 · 新增 {fmtWords(bookRun.words)} · 失败 {bookRun.failures} 章{bookRun.rejected > 0 ? ` · 质检跳过 ${bookRun.rejected} 章` : ''}
                  </div>
                  <div className={s.row}>
                    <span className={s.spacer} />
                    <button className={s.btnSm} onClick={() => setBookRun(null)}>知道了</button>
                  </div>
                </div>
              ))}
              {inspectAway && (
                <div className={s.runBox}>
                  <div className={s.row}>
                    <span className={s.genDot} />
                    <span className={`${s.grow} ${s.ellipsis}`}>
                      另一个窗口正在体检这本书{inspectAway.currentNo != null ? `：正在第 ${inspectAway.currentNo} 章` : '…'}
                    </span>
                    {typeof inspectAway.total === 'number' && inspectAway.total > 0 && (
                      <span className={s.tiny}>{Math.min(100, Math.round(((inspectAway.inspected ?? 0) / inspectAway.total) * 100))}%</span>
                    )}
                  </div>
                  {typeof inspectAway.total === 'number' && inspectAway.total > 0 && (
                    <div className={s.bar}>
                      <div className={s.barFill} style={{ width: `${Math.min(100, ((inspectAway.inspected ?? 0) / inspectAway.total) * 100)}%` }} />
                    </div>
                  )}
                  <div className={s.tiny}>
                    已检 {inspectAway.inspected ?? 0}/{inspectAway.total ?? 0} 章 · 问题 {inspectAway.issues ?? 0} 个
                    {(inspectAway.failed ?? 0) > 0 ? ` · 失败 ${inspectAway.failed} 章` : ''}
                    {' · '}为避免重复扣额度，本窗口不再重复开跑；结束后报告会自动刷新。
                  </div>
                </div>
              )}
              {inspectRun && (inspectRun.phase === 'run' ? (
                <div className={s.runBox}>
                  <div className={s.row}>
                    <span className={s.genDot} />
                    <span className={`${s.grow} ${s.ellipsis}`}>{inspectRun.message}</span>
                    {inspectRun.total > 0 && (
                      <span className={s.tiny}>{Math.min(100, Math.round((inspectRun.inspected / inspectRun.total) * 100))}%</span>
                    )}
                  </div>
                  {inspectRun.total > 0 && (
                    <div className={s.bar}>
                      <div className={s.barFill} style={{ width: `${Math.min(100, (inspectRun.inspected / inspectRun.total) * 100)}%` }} />
                    </div>
                  )}
                  <div className={s.tiny}>
                    已检 {inspectRun.inspected}/{inspectRun.total} 章
                    {inspectRun.currentNo != null ? ` · 正在第 ${inspectRun.currentNo} 章（${inspectRun.currentIndex}/${inspectRun.total}）` : ''}
                    {' · '}问题 {inspectRun.issues} 个
                    {inspectRun.failed > 0 ? ` · 失败 ${inspectRun.failed} 章` : ''}
                    {` · 已用 ${fmtDur(inspectElapsed)}`}
                  </div>
                  {skippedText(inspectRun.skipped) !== '' && (
                    <div className={s.tiny}>
                      全书 {inspectRun.bookChapters} 章，本次只检已定稿且有正文的章；未检：{skippedText(inspectRun.skipped)}
                    </div>
                  )}
                  {inspectRun.warns.map((w, i) => (
                    <div key={i} className={`${s.tiny} ${s.warnText}`}>⚠ {w}</div>
                  ))}
                  <div className={s.row}>
                    <span className={s.spacer} />
                    {inspectRun.report.length > 0 && (
                      <button className={s.btnSm} onClick={() => { setInspectFilter('all'); setInspectReport(inspectReportOf(inspectRun)) }}>看已检报告</button>
                    )}
                    <button className={s.btnSm} onClick={stopInspect}>停止</button>
                  </div>
                </div>
              ) : (
                <div className={s.runBox}>
                  <div className={/体检失败|连接中断/.test(inspectRun.message) ? s.errorText : undefined}>{inspectRun.message}</div>
                  {skippedText(inspectRun.skipped) !== '' && (
                    <div className={s.tiny}>未检：{skippedText(inspectRun.skipped)}（只检已定稿且有正文的章）</div>
                  )}
                  {inspectRun.warns.map((w, i) => (
                    <div key={i} className={`${s.tiny} ${s.warnText}`}>⚠ {w}</div>
                  ))}
                  <div className={s.row}>
                    <span className={s.spacer} />
                    {inspectRun.report.length > 0 && (
                      <button className={s.btnSm} onClick={() => { setInspectFilter('all'); setInspectReport(inspectReportOf(inspectRun)) }}>查看报告</button>
                    )}
                    <button className={s.btnSm} onClick={() => setInspectRun(null)}>知道了</button>
                  </div>
                </div>
              ))}
              <div className={`${s.chList} ${s.listGrow}`}>
                {book.outline.beats.length === 0 && (
                  <div className={s.hint}>大纲还没有章纲，先到「大纲」页续排。</div>
                )}
                {book.outline.beats.map(b => {
                  const meta = chapterMetaOf(b.no)
                  const mark = inspectMarks.get(b.no)
                  return (
                    <button
                      key={b.no}
                      className={`${s.chRow} ${selNo === b.no ? s.chRowActive : ''}`}
                      onClick={() => openChapter(b.no)}
                    >
                      <span className={s.chNo}>{b.no}</span>
                      {/* 标题行：标题 + 体检角标必须在同一 flex 行里，
                          否则行是 column 布局，角标会被拉成通栏红条。 */}
                      <span className={s.row} style={{ minWidth: 0 }}>
                        <span className={`${s.grow} ${s.ellipsis}`}>
                          {b.title}
                          {b.isClimax && <span className={`${s.tag} ${s.tagClimax}`}>高潮</span>}
                          {b.isCool && !b.isClimax && <span className={`${s.tag} ${s.tagCool}`}>爽点</span>}
                        </span>
                        {mark && (mark.high > 0 ? (
                          <span className={`${s.healthDot} ${s.healthHigh}`} title={`体检：${mark.high} 个严重问题`}>{mark.high}</span>
                        ) : mark.mid > 0 ? (
                          <span className={`${s.healthDot} ${s.healthMid}`} title={`体检：${mark.mid} 个疑似问题`}>{mark.mid}</span>
                        ) : mark.failed ? (
                          <span className={`${s.healthDot} ${s.healthFail}`} title="体检：审查失败，需重检">!</span>
                        ) : null)}
                      </span>
                      <span className={`${s.tag} ${statusTagCls(b.status)}`}>{BEAT_STATUS_LABEL[b.status]}</span>
                      {meta && meta.publishState !== 'local' && (
                        <span className={s.tag}>{PUBLISH_STATE_LABEL[meta.publishState] ?? ''}</span>
                      )}
                    </button>
                  )
                })}
              </div>
            </div>

            <div className={`${s.editor} ${s.col}`}>
              {gen && !gen.err && (
                <div className={s.genBar}>
                  <span className={s.genDot} />
                  <span className={s.genBarText}>第 {gen.no} 章生成中…（{fmtWords(content.length)}）</span>
                  <button className={s.genBarStop} onClick={stopGen}>停止</button>
                </div>
              )}
              {gen?.err && (
                <div className={s.errBox}>
                  <div className={s.errorText}>{gen.err}</div>
                  <div className={s.tiny}>可关闭此条后重新生成；中断的部分稿仍留在编辑器中。</div>
                  <div className={s.row}>
                    <span className={s.spacer} />
                    <button className={s.btnSm} onClick={() => setGen(null)}>知道了</button>
                    <button className={s.btnPrimary} onClick={() => genChapter(gen.no)}>重新生成</button>
                  </div>
                </div>
              )}
              {selNo == null ? (
                <div className={s.hint}>从左侧选择一章；「待写」的章可直接生成初稿。</div>
              ) : (
                <>
                  <div className={s.row}>
                    <span className={`${s.muted} ${s.chNo}`}>第 {selNo} 章</span>
                    <input
                      className={`${s.input} ${s.titleInput}`}
                      value={title}
                      onChange={e => { setTitle(e.target.value); setDirty(true) }}
                    />
                    <span className={s.wordsBadge}>{fmtWords(content.length)}</span>
                  </div>
                  <textarea
                    ref={contentRef}
                    className={`${s.textarea} ${s.contentArea}`}
                    value={content}
                    placeholder={beatOf(selNo) ? `本章节拍：${beatOf(selNo)?.beat}\n章末钩子：${beatOf(selNo)?.hook}\n\n点击「写下一章」或右侧按钮生成本章初稿，也可以直接手写。` : '本章还没有章纲，可先手写，或到「大纲」页续排。'}
                    onChange={e => { setContent(e.target.value); setDirty(true) }}
                  />
                  <div className={s.btnBar}>
                    <button
                      className={s.btnPrimary}
                      disabled={gen != null || bookBusy || !beatOf(selNo)}
                      onClick={() => genChapter(selNo)}
                    >{ch && ch.words > 0 ? '重新生成' : '生成本章'}</button>
                    <button className={s.btn} disabled={!dirty || saveBusy} onClick={() => void saveChapter()}>
                      {saveBusy ? '保存中…' : '保存'}
                    </button>
                    <button className={s.btn} disabled={!ch || (ch.snapshots?.length ?? 0) === 0} onClick={restorePrev}>恢复上一版</button>
                    <button
                      className={s.btn}
                      disabled={content.trim() === '' || rwBusy || gen != null || finBusy || bookBusy}
                      onClick={openRewrite}
                      title="先在正文里选中一段，再点这里"
                    >{rwBusy ? '改写中…' : '改写选中'}</button>
                    {rwUndo && (
                      <button className={s.btn} disabled={rwBusy || gen != null} onClick={undoRewrite}>撤销改写</button>
                    )}
                    <button
                      className={s.btn}
                      disabled={content.trim() === '' || finBusy || gen != null || bookBusy}
                      onClick={() => void finalizeChapter()}
                    >{finBusy ? '回写中…' : '定稿回写'}</button>
                    <button
                      className={s.btn}
                      disabled={content.trim() === '' || reviewBusy || gen != null || finBusy || bookBusy}
                      onClick={() => void reviewChapter()}
                    >{reviewBusy ? '审稿中…' : 'LLM 审稿'}</button>
                    {ch && ch.publishState === 'local' && (
                      <button className={s.btnDanger} disabled={gen != null || bookBusy} onClick={() => setDelConfirm(true)}>删除本章</button>
                    )}
                    {ch && ch.summaryStale && <span className={`${s.tag} ${s.tagWarn}`}>摘要待更新，建议重新定稿回写</span>}
                  </div>
                  {(quality || review) && (
                    <div className={s.infoPane}>
                      {quality && (
                        <div className={`${s.qualityBox} ${qualityAccepted(quality) ? s.qualityPassed : s.qualityBlocked}`}>
                          <div className={s.row}>
                            <strong>
                              {quality.grade
                                ? `${GRADE_LABEL[quality.grade]}${qualityAccepted(quality) ? '' : ' · 未通过质量闸'}`
                                : (quality.passed ? '已通过质量闸' : '未通过质量闸')}
                            </strong>
                            <span className={s.muted}>{fmtWords(quality.words)} · {quality.paragraphCount} 段{typeof quality.score === 'number' ? ` · ${quality.score} 分` : ''}</span>
                            {qualityAccepted(quality) && <span className={s.tiny}>可发布（到「发布」页操作）</span>}
                          </div>
                          {quality.issues.map((iss, i) => (
                            <div
                              key={i}
                              className={`${s.qIssue} ${iss.level === 'block' ? s.issueBlock : iss.level === 'warn' ? s.issueWarn : s.issueInfo}`}
                            >
                              [{iss.level === 'block' ? '阻断' : iss.level === 'warn' ? '提醒' : '提示'}] {iss.message}
                            </div>
                          ))}
                        </div>
                      )}
                      {review && (
                        <div className={s.reviewBox}>
                          <div className={s.row}>
                            <strong>LLM 审稿</strong>
                            <span className={`${s.tag} ${review.blockCount > 0 ? s.tagWarn : s.tagOk}`}>
                              {review.blockCount > 0 ? `${review.blockCount} 必改` : '无必改'}
                            </span>
                            {review.warnCount > 0 && <span className={`${s.tag} ${s.tagWarn}`}>{review.warnCount} 建议</span>}
                            <span className={s.spacer} />
                            <span className={s.tiny}>{fmtTime(review.reviewedAt)}</span>
                          </div>
                          {review.issues.length === 0 && <div className={s.tiny}>未发现问题。</div>}
                          {review.issues.map((iss, i) => (
                            <div
                              key={i}
                              className={`${s.reviewIssue} ${iss.level === 'block' ? s.issueBlock : iss.level === 'warn' ? s.issueWarn : s.issueInfo}`}
                            >
                              <div>[{REVIEW_LEVEL_LABEL[iss.level] ?? iss.level}] {iss.code}：{iss.message}</div>
                              {iss.evidence && <div className={s.reviewEvidence}>原文：「{iss.evidence}」</div>}
                              {iss.suggestion && <div className={s.tiny}>建议：{iss.suggestion}</div>}
                            </div>
                          ))}
                          {review.windows.length > 0 && (
                            <table className={s.qtable}>
                              <thead>
                                <tr>
                                  <th style={{ width: 110 }}>分窗（500字）</th>
                                  <th style={{ width: 90 }}>新信息</th>
                                  <th>备注</th>
                                </tr>
                              </thead>
                              <tbody>
                                {review.windows.map((w, i) => (
                                  <tr key={i}>
                                    <td>{w.window}</td>
                                    <td>
                                      <span className={`${s.tag} ${w.hasNew ? s.tagOk : s.tagWarn}`}>{w.hasNew ? '有' : '无'}</span>
                                    </td>
                                    <td className={s.ellipsis} style={{ maxWidth: 320 }}>{w.note ?? '—'}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          )}
                          {review.hookStrength === 'bad' && (
                            <div className={`${s.qIssue} ${s.issueWarn}`}>章末钩子偏弱：结尾没有留下让人想翻页的问题。</div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {/* ── 大纲 ── */}
        {tab === 'outline' && (
          <div className={s.col}>
            <div className={s.row}>
              <button className={s.btnPrimary} disabled={beatsRun != null || beatsProp != null} onClick={() => runBeats('more')}>续排章纲</button>
              <button className={s.btn} disabled={beatsRun != null || beatsProp != null} onClick={() => runBeats('volume')}>开新卷</button>
              <span className={s.tiny}>产出均为提案，需人工确认后才写入大纲。</span>
            </div>

            {book.outline.logline && (
              <div className={s.card}>
                <div className={s.muted}>一句话主纲</div>
                <div>{book.outline.logline}</div>
              </div>
            )}
            {book.outline.coreConflict && (
              <div className={s.card}>
                <div className={s.muted}>核心冲突</div>
                <div>{book.outline.coreConflict}</div>
              </div>
            )}
            {book.outline.volumes.map(v => (
              <div key={v.index} className={s.card}>
                <div className={s.row}>
                  <span className={`${s.tag} ${s.tagInfo}`}>第{v.index}卷</span>
                  <strong>{v.title}</strong>
                </div>
                {v.summary && <div className={s.muted}>{v.summary}</div>}
              </div>
            ))}

            {book.outline.beats.length > 0 && (
              <table className={s.qtable}>
                <thead>
                  <tr>
                    <th style={{ width: 48 }}>章</th>
                    <th style={{ width: 150 }}>标题</th>
                    <th>节拍</th>
                    <th style={{ width: 130 }}>承诺</th>
                    <th style={{ width: 130 }}>不确定</th>
                    <th style={{ width: 70 }}>回收</th>
                    <th style={{ width: 150 }}>章末钩子</th>
                    <th style={{ width: 80 }}>状态</th>
                  </tr>
                </thead>
                <tbody>
                  {book.outline.beats.map(b => (
                    <tr key={b.no}>
                      <td>{b.no}</td>
                      <td className={s.ellipsis} style={{ maxWidth: 150 }}>
                        {b.title}
                        {b.isClimax && <span className={`${s.tag} ${s.tagClimax}`}>高潮</span>}
                        {b.isCool && !b.isClimax && <span className={`${s.tag} ${s.tagCool}`}>爽点</span>}
                      </td>
                      <td className={s.ellipsis} style={{ maxWidth: 320 }}>{b.beat}</td>
                      <td className={s.ellipsis} style={{ maxWidth: 130 }}>{b.promise ?? '—'}</td>
                      <td className={s.ellipsis} style={{ maxWidth: 130 }}>{b.uncertainty ?? '—'}</td>
                      <td>{b.payoffOf != null ? `#${b.payoffOf}` : '—'}</td>
                      <td className={s.ellipsis} style={{ maxWidth: 150 }}>{b.hook}</td>
                      <td><span className={`${s.tag} ${statusTagCls(b.status)}`}>{BEAT_STATUS_LABEL[b.status]}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            <div className={s.card}>
              <div className={s.row}>
                <strong>伏笔账</strong>
                <span className={s.tiny}>定稿确认的伏笔在此登记；生成后续章节时会自动提示需回收的伏笔。每次定稿还会自动识别本章已兑现的伏笔并标记回收（重定稿会重新判定）。</span>
              </div>
              {d.foreshadows.length === 0 ? (
                <div className={s.tiny}>暂无伏笔记录。</div>
              ) : (
                <table className={s.qtable}>
                  <thead>
                    <tr>
                      <th>描述</th>
                      <th style={{ width: 90 }}>埋设章</th>
                      <th style={{ width: 110 }}>建议回收</th>
                      <th style={{ width: 150 }}>出处摘录</th>
                      <th style={{ width: 80 }}>状态</th>
                      <th style={{ width: 170 }}>复核</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.foreshadows.map(f => (
                      <tr key={f.id}>
                        <td className={s.ellipsis} style={{ maxWidth: 300 }}>
                          {f.desc}
                          {f.stale && <span className={`${s.tag} ${s.tagWarn}`}>待复核</span>}
                        </td>
                        <td>第 {f.plantedAt} 章</td>
                        <td>{f.suggestPayoffAt != null ? `第 ${f.suggestPayoffAt} 章前后` : '—'}</td>
                        <td className={s.ellipsis} style={{ maxWidth: 150 }}>
                          {f.quote ? `「${f.quote}」` : '—'}
                          {f.sourceChapterNo != null && <span className={s.tiny}>（#{f.sourceChapterNo}）</span>}
                        </td>
                        <td>
                          <span className={`${s.tag} ${f.paidAt != null ? s.tagOk : s.tagWarn}`}>
                            {f.paidAt != null ? `已回收（第 ${f.paidAt} 章）` : '未回收'}
                          </span>
                        </td>
                        <td>
                          {f.stale ? (
                            <span className={s.row}>
                              <button
                                className={s.btnSm}
                                disabled={memoryBusy != null}
                                onClick={() => void reviewMemory('foreshadow', f.id, 'keep')}
                                title="这条伏笔仍然成立，只清掉待复核标记"
                              >
                                {memoryBusy === `foreshadow:${f.id}:keep` ? '处理中…' : '维持'}
                              </button>
                              <button
                                className={s.btnPrimary}
                                disabled={memoryBusy != null || f.sourceChapterNo == null}
                                onClick={() => void reviewMemory('foreshadow', f.id, 'refresh')}
                                title={f.sourceChapterNo == null
                                  ? '没有出处章号，无法按正文重提取'
                                  : `按第 ${f.sourceChapterNo} 章当前正文重写这条伏笔描述`}
                              >
                                {memoryBusy === `foreshadow:${f.id}:refresh` ? '重提取…' : '按正文更新'}
                              </button>
                            </span>
                          ) : (
                            <span className={s.tiny}>—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        )}

        {/* ── 设定 ── */}
        {tab === 'settings' && (
          <div className={s.col}>
            <div className={s.hint}>设定由新书向导创建、随逐章「定稿回写」人工确认后维护，正文只读；唯一可改的是每条末尾的「从第几卷起揭晓」。出处章节被重写后条目会标记「待复核」，此时生成时只给模型名字、不给内容——核完就恢复正常。</div>
            <div className={s.row}>
              <span className={s.grow} />
              <button
                className={staleOnly ? s.btnPrimary : s.btnSm}
                onClick={() => setStaleOnly(v => !v)}
                disabled={d.settings.every(x => !x.stale)}
                title={d.settings.every(x => !x.stale) ? '当前没有待复核的设定' : '只列出出处章改动过、还没核对的设定'}
              >
                只看待复核（{d.settings.filter(x => x.stale).length}）
              </button>
            </div>
            {d.settings.length === 0 && <div className={s.tiny}>暂无设定记录。</div>}
            {d.settings.length > 0 && staleOnly && d.settings.every(x => !x.stale) && (
              <div className={s.tiny}>没有待复核的设定——出处章节改动过的条目都核完了。</div>
            )}
            {(staleOnly ? d.settings.filter(x => x.stale) : d.settings).map(st => (
              <div key={st.id} className={`${s.card} ${st.stale ? s.staleCard : ''}`}>
                <div className={s.row}>
                  <span className={s.tag}>{SETTING_KIND_LABEL[st.kind] ?? st.kind}</span>
                  <strong>{st.name}</strong>
                  {st.stale && <span className={`${s.tag} ${s.tagWarn}`}>待复核</span>}
                  {st.tags.map(t => <span key={t} className={`${s.tag} ${s.tagInfo}`}>{t}</span>)}
                  {st.sourceChapterNo != null && <span className={s.tiny}>出处：第 {st.sourceChapterNo} 章</span>}
                </div>
                {st.kind === 'relation' && st.relation ? (
                  <>
                    <div className={s.row}>
                      <span className={s.tag}>{st.relation.from}</span>
                      <span className={s.muted}>—{st.relation.publicLabel}→</span>
                      <span className={s.tag}>{st.relation.to}</span>
                      <span className={s.tiny}>（对外人设关系）</span>
                    </div>
                    {st.relation.realBond && (
                      <div className={s.row}>
                        <span className={`${s.tag} ${s.tagWarn}`}>真实关系</span>
                        <span className={s.muted}>{st.relation.realBond}（仅作者视角，正文不直说）</span>
                      </div>
                    )}
                    {(st.relation.fromKnows.length > 0 || st.relation.toKnows.length > 0) && (
                      <div className={s.tiny}>
                        {st.relation.fromKnows.length > 0 && <div>{st.relation.from} 知晓：{st.relation.fromKnows.join('；')}</div>}
                        {st.relation.toKnows.length > 0 && <div>{st.relation.to} 知晓：{st.relation.toKnows.join('；')}</div>}
                      </div>
                    )}
                  </>
                ) : (
                  st.summary && <div className={s.muted}>{st.summary}</div>
                )}
                {st.kind === 'character' && st.knownBy && st.knownBy.length > 0 && (
                  <div className={s.tiny}>知晓的事实：{st.knownBy.join('；')}</div>
                )}
                {st.state && <div className={s.row}><span className={`${s.tag} ${s.tagCool}`}>当前状态</span><span className={s.muted}>{st.state}</span></div>}
                {st.quote && <div className={s.tiny}>出处摘录：「{st.quote}」</div>}
                <div className={s.row}>
                  <span className={s.tiny}>从第几卷起揭晓</span>
                  <input
                    // 非受控：失焦/回车才提交，免得每敲一个数字就打一次接口
                    key={`${st.id}:${st.visibleFromVolume ?? ''}`}
                    className={`${s.input} ${s.numInput}`}
                    type="number"
                    min={1}
                    max={99}
                    defaultValue={st.visibleFromVolume ?? ''}
                    placeholder="全书"
                    onBlur={e => void saveSettingVolume(st.id, e.currentTarget.value)}
                    onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
                  />
                  <span className={s.tiny}>
                    {st.visibleFromVolume != null
                      ? `第 ${st.visibleFromVolume} 卷起才写进 prompt；本卷只给名字并提醒模型别点破`
                      : '全书可见（留空不限制）'}
                  </span>
                </div>
                {st.stale && (
                  <div className={s.row}>
                    <span className={`${s.tag} ${s.tagWarn}`}>待复核</span>
                    <span className={s.tiny}>
                      出处章被你改过，这条设定可能已不准。
                      {st.sourceChapterNo != null
                        ? `按第 ${st.sourceChapterNo} 章当前正文重提取，或确认旧记录仍成立。`
                        : '这条没有记下出处章号，只能维持原记录。'}
                    </span>
                    <span className={s.grow} />
                    <button
                      className={s.btnSm}
                      disabled={memoryBusy != null}
                      onClick={() => void reviewMemory('setting', st.id, 'keep')}
                      title="旧记录仍然成立，只清掉待复核标记"
                    >
                      {memoryBusy === `setting:${st.id}:keep` ? '处理中…' : '维持原记录'}
                    </button>
                    <button
                      className={s.btnPrimary}
                      disabled={memoryBusy != null || st.sourceChapterNo == null}
                      onClick={() => void reviewMemory('setting', st.id, 'refresh')}
                      title={st.sourceChapterNo == null
                        ? '没有出处章号，无法按正文重提取'
                        : '调一次模型，按出处章当前正文重写这条摘要与摘录'}
                    >
                      {memoryBusy === `setting:${st.id}:refresh` ? '重提取中…' : '确认更新'}
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {/* ── 记忆 ── */}
        {tab === 'memory' && (
          <div className={s.col}>
            <div className={s.card}>
              <div className={s.row}>
                <strong>全局剧情摘要</strong>
                <span className={s.tiny}>逐章生成时的「前情」来源之一；定稿回写会产生新摘要提案，也可手改。</span>
                <span className={s.spacer} />
                <button
                  className={rebuildConfirm ? s.btnPrimary : s.btnSm}
                  disabled={rebuildBusy || (sumGap != null && sumGap.total === 0)}
                  onClick={rebuildGlobalSummary}
                  title="把已有章节摘要压成一段全书前情。滚动压缩只处理新增章，历史章从没被压过时这一直是空的"
                >
                  {rebuildBusy ? '重建中…' : rebuildConfirm ? '确认覆盖' : '按章节摘要重建'}
                </button>
                <button className={s.btnPrimary} disabled={memBusy || memDraft === book.memorySummary} onClick={() => void saveMemory()}>
                  {memBusy ? '保存中…' : '保存摘要'}
                </button>
              </div>
              <textarea
                className={s.textarea}
                rows={5}
                value={memDraft}
                placeholder="当前剧情走到哪了：主线进度、关键人物处境、悬而未决的冲突……"
                onChange={e => setMemDraft(e.target.value)}
              />
              {(rebuildMsg !== '' || book.memoryThroughChapter != null) && (
                <div className={s.tiny}>
                  {book.memoryThroughChapter != null
                    ? `当前摘要已覆盖到第 ${book.memoryThroughChapter} 章。`
                    : '当前没有「截至章号」——历史章摘要还没被压缩过，全局前情是空的。'}
                  {rebuildMsg !== '' && ` ${rebuildMsg}`}
                </div>
              )}
            </div>

            {/* 章节摘要补全：历史章缺摘要 → 「近 3 章摘要」这一层召回永远是空的 */}
            <div className={s.card}>
              <div className={s.row}>
                <strong>章节摘要补全</strong>
                <span className={s.tiny}>
                  摘要只影响召回（近 3 章进必读、近 8 章进背景），不改设定/伏笔/正文，也不需要你逐条确认。
                  历史章没摘要时，续写只能靠上一章末尾硬接。
                </span>
              </div>
              {sumGap === null ? (
                <div className={s.tiny}>正在统计…</div>
              ) : (
                <div className={s.row}>
                  <span className={s.muted}>
                    有正文 {sumGap.total} 章：缺摘要 <strong>{sumGap.missing}</strong> 章，待复核 <strong>{sumGap.stale}</strong> 章，合计待补 <strong>{sumGap.pending}</strong> 章
                  </span>
                  <span className={s.spacer} />
                  {sumGap.pending > 0 ? (
                    <button
                      className={s.btnPrimary}
                      disabled={sumRun?.phase === 'run'}
                      onClick={() => startSummaryBackfill(false)}
                      title="从最新章往前补（新章对当前写作立刻有用），一次最多 30 章，跑完可再点"
                    >
                      {sumRun?.phase === 'run' ? '补全中…' : `补全摘要（本次最多 30 章）`}
                    </button>
                  ) : (
                    <span className={`${s.tag} ${s.tagOk}`}>全部有摘要</span>
                  )}
                  <button
                    className={s.btnSm}
                    disabled={sumRun?.phase === 'run' || sumGap.total === 0}
                    onClick={() => startSummaryBackfill(true)}
                    title="已有摘要的章也重跑一遍（换模型/改过 prompt 后用；一章一次调用，费额度）"
                  >
                    全部重补
                  </button>
                </div>
              )}
              {sumGap?.running != null && sumRun?.phase !== 'run' && (
                <div className={s.row}>
                  <span className={`${s.tag} ${s.tagWarn}`}>别处正在补</span>
                  <span className={s.tiny}>
                    另一个窗口正在补这本书的摘要（{sumGap.running.done}/{sumGap.running.total}
                    {sumGap.running.currentNo != null ? `，正在第 ${sumGap.running.currentNo} 章` : ''}），这里只展示进度。
                  </span>
                </div>
              )}
              {sumRun && (
                <div className={s.col}>
                  <div className={s.row}>
                    <span className={s.muted}>{sumRun.message}</span>
                    <span className={s.spacer} />
                    <span className={s.tiny}>
                      {sumRun.done + sumRun.failed}/{sumRun.total || '—'}
                      {sumRun.failed > 0 ? `（失败 ${sumRun.failed}）` : ''}
                      {sumRun.elapsedMs > 0 ? ` · ${Math.round(sumRun.elapsedMs / 1000)}s` : ''}
                    </span>
                    {sumRun.phase === 'run' && (
                      <button className={s.btnSm} onClick={stopSummaryBackfill}>停止</button>
                    )}
                  </div>
                  {sumRun.total > 0 && (
                    <div className={s.bar}>
                      <div
                        className={s.barFill}
                        style={{ width: `${Math.min(100, ((sumRun.done + sumRun.failed) / sumRun.total) * 100)}%` }}
                      />
                    </div>
                  )}
                  {sumRun.phase === 'done' && sumRun.failures.length > 0 && (
                    <div className={s.tiny}>
                      没补上的章（可再点一次重试）：
                      {sumRun.failures.slice(0, 8).map(f => `第 ${f.no} 章（${f.message}）`).join('；')}
                      {sumRun.failures.length > 8 ? ` 等 ${sumRun.failures.length} 章` : ''}
                    </div>
                  )}
                  {sumRun.phase === 'done' && sumRun.remaining > 0 && (
                    <div className={s.row}>
                      <span className={s.tiny}>还剩 {sumRun.remaining} 章待补。</span>
                      <button className={s.btnSm} onClick={() => startSummaryBackfill(false)}>继续补</button>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className={s.row}>
              <strong>待确认记忆（{d.pending.length}）</strong>
              <span className={s.tiny}>「定稿回写」提取的设定/伏笔/状态/知情/时间锚在这里，逐条人工确认后才入册。章节摘要不再需要确认——定稿时直接更新到该章（它只影响召回，不改设定）。</span>
            </div>
            {d.pending.length === 0 && <div className={s.tiny}>暂无待确认条目。</div>}
            {d.pending.map(p => (
              <div key={p.id} className={s.pendingCard}>
                <div className={s.pendingHead}>
                  <span className={`${s.tag} ${s.tagInfo}`}>{PENDING_KIND_LABEL[p.kind] ?? p.kind}</span>
                  <span className={s.tiny}>第 {p.chapterNo} 章</span>
                  <span className={s.spacer} />
                  <button className={s.btnSm} disabled={confirmBusy != null} onClick={() => void confirmPending(p, false)}>忽略</button>
                  <button className={s.btnSm} disabled={confirmBusy != null} onClick={() => void confirmPending(p, true)}>
                    {confirmBusy === p.id ? '处理中…' : '确认入册'}
                  </button>
                </div>
                <div className={s.pendingBody}>{pendingBody(p)}</div>
              </div>
            ))}
          </div>
        )}

        {/* ── 日志 ── */}
        {tab === 'logs' && (
          <div className={s.col}>
            <div className={s.card}>
              <div className={s.row}>
                <strong>模型分工</strong>
                <span className={s.tiny}>未填 = 跟随默认模型；正文 / 审稿 / 辅助可各配 provider + model，新建会话生效。</span>
                <span className={s.spacer} />
                {llmCfgExtra.available
                  ? <span className={`${s.tag} ${s.tagInfo}`}>可用路由：{(llmCfgExtra.providers ?? []).map(p => p.id).join(' / ') || '—'}</span>
                  : <span className={s.tiny}>未接入模型目录，请手填</span>}
                <button className={s.btnSm} disabled={llmBusy} onClick={() => void saveLlmCfg()}>
                  {llmBusy ? '保存中…' : '保存'}
                </button>
              </div>
              {(['write', 'review', 'utility'] as const).map(task => (
                <div className={s.row} key={task}>
                  <span className={s.muted} style={{ width: 40 }}>{LLM_TASK_LABEL[task]}</span>
                  <input
                    className={s.input}
                    style={{ flex: 1 }}
                    placeholder="provider（如 deepseek-official）"
                    value={llmCfg[task].provider}
                    onChange={e => setLlmCfg(c => ({ ...c, [task]: { ...c[task], provider: e.target.value } }))}
                  />
                  <input
                    className={s.input}
                    style={{ flex: 1 }}
                    placeholder="model（如 deepseek-chat）"
                    value={llmCfg[task].model}
                    onChange={e => setLlmCfg(c => ({ ...c, [task]: { ...c[task], model: e.target.value } }))}
                  />
                </div>
              ))}
            </div>
            <div className={s.row}>
              <strong>创作日志</strong>
              <span className={s.tiny}>生成 / 续排 / 定稿 / 审稿 / 改稿的耗时与结果记录（最近 200 条）。</span>
              <span className={s.spacer} />
              <button
                className={s.btnSm}
                onClick={() => {
                  logsLoaded.current = false
                  setTab('logs')
                  void apiGet<{ logs: WriterLog[] }>(`/api/writer/logs?bookId=${encodeURIComponent(bookId)}`)
                    .then(d => setLogs(Array.isArray(d.logs) ? d.logs : []))
                    .catch(() => {})
                }}
              >刷新</button>
            </div>
            {logs.length === 0 ? (
              <div className={s.tiny}>暂无日志。</div>
            ) : (
              <table className={s.qtable}>
                <thead>
                  <tr>
                    <th style={{ width: 150 }}>时间</th>
                    <th style={{ width: 90 }}>阶段</th>
                    <th style={{ width: 60 }}>章</th>
                    <th style={{ width: 70 }}>结果</th>
                    <th style={{ width: 80 }}>耗时</th>
                    <th>备注</th>
                  </tr>
                </thead>
                <tbody>
                  {logs.map(l => (
                    <tr key={l.id}>
                      <td>{fmtTime(l.ts)}</td>
                      <td>{LOG_STAGE_LABEL[l.stage] ?? l.stage}</td>
                      <td>{l.no != null ? `第 ${l.no} 章` : '—'}</td>
                      <td>
                        <span className={`${s.tag} ${l.ok ? s.tagOk : s.tagWarn}`}>{l.ok ? '成功' : '失败'}</span>
                      </td>
                      <td>{(l.ms / 1000).toFixed(1)}s</td>
                      <td className={s.ellipsis} style={{ maxWidth: 360 }}>
                        {l.err
                          ? <span className={s.errorText}>{l.err}</span>
                          : [
                            l.grade ? `等级 ${GRADE_LABEL[l.grade as QualityGrade] ?? l.grade}` : '',
                            l.model ?? '',
                            l.issueCount != null ? `${l.issueCount} 条问题` : '',
                          ].filter(Boolean).join(' · ') || '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </div>

      {/* 删章确认 */}
      {delConfirm && (
        <ConfirmModal
          title="删除本章"
          message={`确定删除第 ${selNo} 章？旧稿将不可恢复（快照一并删除）；对应章纲回退为「待写」。`}
          confirmText="删除"
          danger
          onConfirm={() => void deleteChapter()}
          onCancel={() => setDelConfirm(false)}
        />
      )}

      {/* 一键成书：开始前确认（目标章数在此填写） */}
      {bookConfirm && (
        <ConfirmModal
          title="一键成书"
          message={(
            <>
              <div className={s.confirmTargetRow}>
                <span>从第</span>
                <input
                  className={`${s.input} ${s.numInput}`}
                  type="number"
                  min={1}
                  max={300}
                  value={bookFrom}
                  onChange={e => {
                    const n = Math.floor(Number(e.target.value))
                    const v = Number.isFinite(n) ? Math.min(Math.max(n, 1), 300) : 1
                    setBookFrom(v)
                    if (v > bookTarget) setBookTarget(v)
                  }}
                />
                <span>章写到第</span>
                <input
                  className={`${s.input} ${s.numInput}`}
                  type="number"
                  min={1}
                  max={300}
                  value={bookTarget}
                  onChange={e => {
                    const n = Math.floor(Number(e.target.value))
                    const v = Number.isFinite(n) ? Math.min(Math.max(n, 1), 300) : 100
                    setBookTarget(v)
                    if (v < bookFrom) setBookFrom(v)
                  }}
                />
                <span>章</span>
              </div>
              {book?.targetChapters ? (
                <div className={s.tiny}>立项规划：全书 {book.targetChapters} 章（约 {Math.round(book.targetChapters * book.chapterWords / 10000)} 万字）；单次最多 300 章，超出请分段跑。</div>
              ) : null}
              <div className={s.tiny}>
                区间内已定稿的章自动跳过，只写缺的部分；缺纲自动续排，逐章生成并质检重试，定稿回写后记忆自动入册。中途可随时停止，下次接着写。
              </div>
            </>
          )}
          confirmText="开始成书"
          onConfirm={() => { setBookConfirm(false); startBookRun(bookFrom, bookTarget) }}
          onCancel={() => setBookConfirm(false)}
        />
      )}

      {/* 全书体检：开始前确认 */}
      {inspectConfirm && (
        <ConfirmModal
          title="全书体检"
          message={(
            <div className={s.col}>
              <div>对已定稿章节逐章做跨章一致性快检：人设冲突、时间线、情节矛盾、伏笔回收与文风漂移，只报告问题，不改动正文。</div>
              <div className={s.row}>
                <span className={s.tiny}>体检范围</span>
                <span className={s.tiny}>第</span>
                <input
                  className={`${s.input} ${s.numInput}`}
                  type="number"
                  aria-label="体检起始章"
                  min={1}
                  max={Math.max(maxBeatNo, 1)}
                  value={inspectFrom}
                  onChange={e => {
                    const n = Math.floor(Number(e.target.value))
                    const v = Number.isFinite(n) ? Math.min(Math.max(n, 1), Math.max(maxBeatNo, 1)) : 1
                    setInspectFrom(v)
                    if (inspectTo > 0 && inspectTo < v) setInspectTo(v)
                  }}
                />
                <span className={s.tiny}>–</span>
                <input
                  className={`${s.input} ${s.numInput}`}
                  type="number"
                  aria-label="体检结束章"
                  min={inspectFrom}
                  max={Math.max(maxBeatNo, 1)}
                  placeholder="全书"
                  value={inspectTo > 0 ? String(inspectTo) : ''}
                  onChange={e => {
                    const raw = e.target.value.trim()
                    if (raw === '') { setInspectTo(0); return }
                    const n = Math.floor(Number(raw))
                    if (!Number.isFinite(n)) return
                    setInspectTo(Math.min(Math.max(n, inspectFrom), Math.max(maxBeatNo, 1)))
                  }}
                />
                <span className={s.tiny}>章</span>
                {(inspectFrom !== 1 || inspectTo !== 0) && (
                  <button className={s.btnSm} onClick={() => { setInspectFrom(1); setInspectTo(0) }}>全书</button>
                )}
              </div>
              <div className={s.tiny}>
                {maxBeatNo > 0 ? `全书共 ${maxBeatNo} 章；` : ''}结束章留空表示到最后一章。长书建议分段体检（每章约 10–30 秒），中断后已检部分会保留，可就着剩余区间接着查。
              </div>
              <div className={s.tiny}>只检「已定稿且有正文」的章；未定稿的章随时会重写，不在本次范围（报告里会列出未检数量与原因）。</div>
              <div className={s.tiny}>每章调用一次审稿模型（超长章自动分段），失败自动重试一次。</div>
              <div className={s.tiny}>报告只保存审查结果（不改正文/设定/记忆），每本书保留最近一次。</div>
            </div>
          )}
          confirmText="开始体检"
          onConfirm={() => { setInspectConfirm(false); startInspect() }}
          onCancel={() => setInspectConfirm(false)}
        />
      )}

      {/* 全书体检报告 */}
      {rwPanel && (
        <Modal
          title="改写选中段"
          width={620}
          onClose={rwBusy ? undefined : () => setRwPanel(null)}
          footer={(
            <>
              <span className={s.tiny}>只替换选中这一段，其余正文不动；改完不自动保存</span>
              <span className={s.spacer} />
              <button className={s.btn} disabled={rwBusy} onClick={() => setRwPanel(null)}>取消</button>
              <button
                className={s.btnPrimary}
                disabled={rwBusy || rwInstruction.trim() === ''}
                onClick={() => void submitRewrite()}
              >{rwBusy ? '改写中…' : '改写'}</button>
            </>
          )}
        >
          <div className={s.col}>
            <div className={s.tiny}>原文 {rwPanel.text.length} 字（第 {rwPanel.start}–{rwPanel.end} 字位置）</div>
            <div className={s.rwSource}>{rwPanel.text}</div>
            <div className={s.row}>
              <span className={s.tiny}>常用要求</span>
              {REWRITE_PRESETS.map(p => (
                <button
                  key={p}
                  className={s.btnSm}
                  disabled={rwBusy}
                  onClick={() => setRwInstruction(p)}
                >{p}</button>
              ))}
            </div>
            <input
              className={s.input}
              value={rwInstruction}
              placeholder="改写要求（一句话）：更紧凑 / 加强冲突 / 去掉解说腔…"
              disabled={rwBusy}
              onChange={e => setRwInstruction(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && !rwBusy) void submitRewrite() }}
            />
          </div>
        </Modal>
      )}

      {inspectReport && (() => {
        const rep = inspectReport
        const visible = rep.chapters.filter(c => {
          if (inspectFilter === 'all') return !c.ok || c.issues.length > 0
          if (inspectFilter === 'failed') return !c.ok
          if (!c.ok) return false
          return c.issues.some(it => it.severity === inspectFilter)
        })
        const issuesOf = (c: InspectChapterResult): InspectIssue[] => (
          inspectFilter === 'all' || inspectFilter === 'failed'
            ? c.issues
            : c.issues.filter(it => it.severity === inspectFilter)
        )
        return (
          <Modal
            title="全书体检报告"
            width={760}
            onClose={() => { setInspectReport(null); setForesOpen(false) }}
            footer={(
              <div className={s.row}>
                <span className={s.tiny}>体检只读：报告不写正文，可据此逐章修改</span>
                <span className={s.spacer} />
                <button className={s.btn} disabled={inspectBusy} onClick={() => { setInspectReport(null); setInspectConfirm(true) }}>重新体检</button>
                <button className={s.btnPrimary} onClick={() => { setInspectReport(null); setForesOpen(false) }}>关闭</button>
              </div>
            )}
          >
            <div className={s.reportHead}>
              <div className={s.row}>
                <span className={rep.aborted ? s.reportBadgeWarn : s.reportBadgeOk}>
                  {rep.aborted ? '已停止（部分结果已保存）' : '已完成'}
                </span>
                <span className={s.tiny}>{fmtTime(rep.ts)} · 耗时 {fmtDur(rep.elapsedMs)}</span>
                <span className={s.spacer} />
                <span className={s.tiny}>已检 {rep.inspected}/{rep.total} 章 · 失败 {rep.failed} 章 · 问题 {rep.issueCount} 个</span>
              </div>
              <div className={s.tiny}>
                范围：第 {rep.from > 0 && rep.to > 0 ? `${rep.from}–${rep.to}` : '已检章节'} 章 · 全书 {rep.bookChapters} 章
                {skippedText(rep.skipped) !== '' ? ` · 未检 ${skippedText(rep.skipped)}（只检已定稿且有正文的章）` : ''}
              </div>
              {(rep.modelWarnings ?? []).length > 0 && (
                <div className={`${s.tiny} ${s.warnText}`}>
                  模型提示：{(rep.modelWarnings ?? []).join('；')}
                </div>
              )}
              {rep.stale && (rep.stale.outlineChanged || rep.stale.changed.length > 0 || rep.stale.missing.length > 0) && (
                <div className={`${s.tiny} ${s.warnText}`}>
                  ⚠ 报告已过期：
                  {[
                    rep.stale.outlineChanged ? '大纲或定稿状态已变' : '',
                    rep.stale.changed.length > 0 ? `第 ${fmtNoList(rep.stale.changed)} 章正文已改` : '',
                    rep.stale.missing.length > 0 ? `第 ${fmtNoList(rep.stale.missing)} 章正文已删/清空` : '',
                  ].filter(Boolean).join('；')}
                  。旧结论可能已不成立，建议重新体检。
                </div>
              )}
              {rep.trimmed && (
                <div className={s.tiny}>
                  报告过大已精简：{INSPECT_TRIM_LABEL[rep.trimmed]}
                  {rep.droppedChapters ? `，${rep.droppedChapters} 章明细未保留` : ''}（上方统计仍为全量）
                </div>
              )}
            </div>

            {rep.staleForeshadows.length > 0 && (() => {
              // 服务端只给「逾期最久的前 20 条」，总数单独报——别让用户以为全书只有 20 条伏笔欠账。
              const total = rep.staleForeshadowTotal ?? rep.staleForeshadows.length
              const listed = rep.staleForeshadows.length
              return (
                <div className={s.runBox}>
                  {/* 逾期伏笔是全书账，几十上百条：默认折叠只给前 3 条，别把有问题的章挤到屏幕外。 */}
                  <div className={s.row}>
                    <span className={s.grow}>
                      伏笔账提醒：共 {total} 条伏笔已超过建议回收章号仍未回收
                      {listed < total ? `（这里只列逾期最久的 ${listed} 条）` : ''}
                    </span>
                    {listed > 3 && (
                      <button className={s.btnSm} onClick={() => setForesOpen(v => !v)}>
                        {foresOpen ? '收起' : `展开这 ${listed} 条`}
                      </button>
                    )}
                  </div>
                  {(foresOpen ? rep.staleForeshadows : rep.staleForeshadows.slice(0, 3)).map((f, i) => (
                    <div key={i} className={s.tiny}>· 第 {f.plantedAt} 章埋下：{f.desc}{f.suggestPayoffAt != null ? `（建议第 ${f.suggestPayoffAt} 章前后回收）` : ''}</div>
                  ))}
                  {!foresOpen && listed > 3 && (
                    <div className={s.tiny}>…还有 {listed - 3} 条</div>
                  )}
                  {foresOpen && listed < total && (
                    <div className={s.tiny}>另有 {total - listed} 条逾期更晚的未列出；处理完上面这些会自然排到前面。</div>
                  )}
                </div>
              )
            })()}

            {rep.chapters.length > 0 && rep.chapters.every(c => c.ok && c.issues.length === 0) && (
              <div className={s.hint}>
                已检 {rep.chapters.length} 章，未发现问题。{rep.aborted ? '（本次中途停止，其余章未检）' : ''}
              </div>
            )}

            <div className={s.row}>
              {INSPECT_FILTERS.map(f => (
                <button
                  key={f.id}
                  className={`${s.chip} ${inspectFilter === f.id ? s.chipActive : ''}`}
                  onClick={() => setInspectFilter(f.id)}
                >{f.label}{inspectCounts[f.id] > 0 ? ` ${inspectCounts[f.id]}` : ''}</button>
              ))}
              <span className={s.spacer} />
              <button className={s.btnSm} onClick={() => void copyInspectReport()}>复制 Markdown</button>
              <button className={s.btnSm} onClick={() => void clearInspectReport()}>清除记录</button>
            </div>

            <div className={s.reportScroll}>
              {visible.length === 0 && (
                <div className={s.hint}>
                  {rep.chapters.length === 0
                    ? reportEmptyText(rep)
                    : inspectFilter === 'all' ? '未发现问题。' : '该筛选下没有问题。'}
                </div>
              )}
              {visible.map(c => (
                <div key={c.no} className={s.reportCard}>
                  <div className={s.row}>
                    <button className={s.linkBtn} title="在编辑器打开本章" onClick={() => jumpToChapter(c.no)}>第 {c.no} 章</button>
                    <span className={s.tiny}>
                      {c.words} 字 · {fmtDur(c.ms)}
                      {c.segments > 1 ? ` · 分 ${c.segments} 段审查` : ''}
                      {c.attempts > 0 ? ` · 重试 ${c.attempts} 次` : ''}
                    </span>
                    <span className={s.spacer} />
                    {rep.stale?.changed.includes(c.no) && <span className={s.tag}>正文已改</span>}
                    {rep.stale?.missing.includes(c.no) && <span className={`${s.tag} ${s.tagDanger}`}>正文已删</span>}
                    {!c.ok
                      ? <span className={`${s.tag} ${s.tagDanger}`}>审查失败</span>
                      : <span className={s.tiny}>{c.issues.length} 个问题</span>}
                  </div>
                  {!c.ok && (
                    <div className={s.errorText}>
                      {c.failureZh ?? '未知原因'}{c.failureAction ? `（${c.failureAction}）` : ''}
                    </div>
                  )}
                  {issuesOf(c).map((it, i) => (
                    <div key={i} className={s.issueRow}>
                      <span className={`${s.tag} ${it.severity === 'high' ? s.tagDanger : it.severity === 'mid' ? s.tagWarn : ''}`}>
                        {INSPECT_SEVERITY_LABEL[it.severity]}·{INSPECT_TYPE_LABEL[it.type]}
                      </span>
                      <div className={s.grow}>
                        <div>{it.message}</div>
                        {it.evidence && <div className={s.tiny}>原文：「{it.evidence}」</div>}
                      </div>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </Modal>
        )
      })()}

      {/* 续排/开新卷：生成中 */}
      {beatsRun && (
        <Modal
          title={beatsRun.kind === 'more' ? '续排章纲中…' : '开新卷规划中…'}
          width={560}
          onClose={beatsRun.err ? () => { beatsAbort.current?.abort(); setBeatsRun(null) } : undefined}
        >
          {beatsRun.err ? (
            <div className={s.col}>
              <div className={s.errorText}>{beatsRun.err}</div>
              <div className={s.row}>
                <span className={s.spacer} />
                <button className={s.btn} onClick={() => setBeatsRun(null)}>关闭</button>
                <button className={s.btnPrimary} onClick={() => runBeats(beatsRun.kind)}>重试</button>
              </div>
            </div>
          ) : (
            <div className={s.col}>
              <div className={s.genBar}>
                <span className={s.genDot} />
                <span className={s.genBarText}>正在结合主线、记忆与未回收伏笔规划后续章节…</span>
              </div>
              <pre className={s.tiny} style={{ whiteSpace: 'pre-wrap', maxHeight: 280, overflowY: 'auto', margin: 0 }}>
                {beatsRun.text.slice(-800) || '（等待模型输出…）'}
              </pre>
            </div>
          )}
        </Modal>
      )}

      {/* 续排/开新卷：提案确认 */}
      {beatsProp && (
        <Modal
          title={beatsProp.kind === 'more' ? '确认续排提案' : '确认新卷提案'}
          width={640}
          footer={
            <>
              <button className={s.btn} onClick={() => setBeatsProp(null)}>放弃</button>
              <button className={s.btnPrimary} disabled={beatsBusy} onClick={() => void confirmBeats()}>
                {beatsBusy ? '写入中…' : `追加 ${beatsProp.proposal.beats.length} 章`}
              </button>
            </>
          }
        >
          <div className={s.col}>
            {beatsProp.kind === 'volume' && beatsProp.proposal.volume && (
              <div className={s.card}>
                <div className={s.row}>
                  <span className={`${s.tag} ${s.tagInfo}`}>新卷</span>
                  <strong>{beatsProp.proposal.volume.title}</strong>
                </div>
                {beatsProp.proposal.volume.summary && <div className={s.muted}>{beatsProp.proposal.volume.summary}</div>}
              </div>
            )}
            <div className={s.listGrow} style={{ maxHeight: 380, overflowY: 'auto' }}>
              <table className={s.qtable}>
                <thead>
                  <tr>
                    <th style={{ width: 48 }}>章</th>
                    <th style={{ width: 130 }}>标题</th>
                    <th>节拍</th>
                    <th style={{ width: 120 }}>承诺</th>
                    <th style={{ width: 120 }}>不确定</th>
                    <th style={{ width: 60 }}>回收</th>
                  </tr>
                </thead>
                <tbody>
                  {beatsProp.proposal.beats.map(b => (
                    <tr key={b.no}>
                      <td>{b.no}</td>
                      <td className={s.ellipsis} style={{ maxWidth: 130 }}>{b.title}</td>
                      <td className={s.ellipsis} style={{ maxWidth: 260 }}>{b.beat}</td>
                      <td className={s.ellipsis} style={{ maxWidth: 120 }}>{b.promise ?? '—'}</td>
                      <td className={s.ellipsis} style={{ maxWidth: 120 }}>{b.uncertainty ?? '—'}</td>
                      <td>{b.payoffOf != null ? `#${b.payoffOf}` : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className={s.tiny}>重复章号会自动跳过；追加后状态一律为「待写」。承诺=本章向读者许下的期待，不确定=本章埋下的新问题，回收=兑现了第几章的承诺。</div>
          </div>
        </Modal>
      )}
    </>
  )
}
