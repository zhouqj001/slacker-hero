/**
 * 全书体检的纯逻辑（无 IO，便于单测）：
 * 报告结构、长章分段、分段结果去重。
 *
 * 设计口径：
 * - report 只存「有问题的章 + 失败章」，通过章不占存储（统计字段已够）；
 * - 长章按段落装箱分段送审，段间留重叠，避免跨段边界的矛盾漏检；
 * - 分段结果按 `type + message` 去重，重复命中保留更严重的一档。
 */
import type { InspectIssue } from './llm.ts'

/** global KV 键前缀：每本书最近一次体检报告（只存报告，不动正文/设定/记忆）。 */
export const INSPECT_REPORT_KEY = 'writer:inspect:'
/** 单次送审正文上限（字）。超出按段送审，避免长章被模型截断或直接报错。 */
export const INSPECT_SEGMENT_CHARS = 12_000
/** 段间重叠字数：跨段边界的矛盾（如地点从 A 变 B）也能被看到。 */
export const INSPECT_SEGMENT_OVERLAP = 200
/** 单章审查失败重试次数（不含首次）。 */
export const INSPECT_RETRY = 1
/** 单份报告落库的体积上限（UTF-8 字节）。global KV 是整份 JSON 读写，过大会拖慢每次写入。 */
export const INSPECT_REPORT_MAX_BYTES = 400_000
/** 报告保留的章节明细上限（超出的按「失败优先、问题多优先」截断）。 */
export const INSPECT_MAX_CHAPTERS = 200
/** 单章问题条数上限（模型偶尔会一口气吐几十条，正文只有几处）。 */
export const INSPECT_MAX_ISSUES_PER_CHAPTER = 30
/**
 * 报告里逾期伏笔的最大条数。
 *
 * 逾期伏笔是「全书」口径的账（`suggestPayoffAt < 本次检到第几章`），与检多少章无关：
 * 一本 300 章的书能攒出几百条。实测一本只有 100 章的书跑完是 256 条、光这一项
 * 就让 done 帧到 20KB+，弹窗要列 256 行——这不是报告，是噪音。
 * 只给「逾期最久的前 N 条」，总数单独用 `staleForeshadowTotal` 报，用户知道有多少。
 */
export const INSPECT_MAX_STALE_FORESHADOWS = 20

/** 未检章按原因分桶（plan 帧回给前端，解释「全书多少章、为什么只查了这些」）。 */
export interface InspectSkipped {
  notFinal: number
  empty: number
  noBeat: number
}

/** 单章体检结果（ok=false 表示模型失败/输出不可解析，与「没问题」区分）。 */
export interface InspectChapterRec {
  no: number
  ok: boolean
  failureCode?: string
  failureZh?: string
  failureAction?: string
  ms: number
  words: number
  segments: number
  attempts: number
  /** host 侧提示（如「审稿模型不可用，已回退默认模型」）：有值说明本章结论未必来自你配的模型。 */
  warns?: string[]
  /** 体检时的正文指纹：用于判断报告是否已过期（正文被改过）。 */
  contentHash?: string
  issues: InspectIssue[]
}

/** 一次体检的完整报告（落 global KV，前端可跨会话回看）。 */
export interface InspectReportRec {
  bookId: string
  ts: number
  from: number
  to: number
  bookChapters: number
  total: number
  inspected: number
  failed: number
  issueCount: number
  aborted: boolean
  elapsedMs: number
  skipped: InspectSkipped
  /** 大纲指纹（章数/定稿数/目标章字数）：与当前大纲不一致说明报告基于旧大纲。 */
  outlineSig?: string
  /**
   * 全部已检章的正文指纹（含「没问题」的章）。
   * 只存 {章号, 短指纹}，百章也就几 KB，但能发现「原本没问题的章后来被改了」。
   */
  chapterHashes?: { no: number; h: string }[]
  /** 体积瘦身标记：报告过大时逐级裁剪，前端据此提示「明细不全」。 */
  trimmed?: 'evidence' | 'issues' | 'chapters' | 'all'
  /** 因体积上限被省略明细的章数（统计字段仍为全量）。 */
  droppedChapters?: number
  /** 去重后的 host 侧提示（模型回退等），空数组/undefined 表示全程用的是配置的模型。 */
  modelWarnings?: string[]
  chapters: InspectChapterRec[]
  /** 逾期未回收伏笔（只留逾期最久的前 N 条，见 INSPECT_MAX_STALE_FORESHADOWS）。 */
  staleForeshadows: { desc: string; plantedAt: number; suggestPayoffAt?: number }[]
  /** 逾期未回收伏笔的**总数**（含未列出的）：前端据此提示「共 N 条，仅列前 20」。 */
  staleForeshadowTotal?: number
}

/** 逾期伏笔条目（报告里的伏笔条目形状）。 */
export type StaleForeshadowRec = InspectReportRec['staleForeshadows'][number]

/**
 * 逾期伏笔排序 + 截断（纯函数）。
 *
 * 排序口径：`suggestPayoffAt` 小的在前（最该回收的排最前）；没有建议回收章的排最后，
 * 其中埋得早的优先（`plantedAt` 升序）。同一章用 `desc` 定序，保证结果稳定可复现
 * （否则同一份数据每次刷新顺序都不一样，用户会以为报告在变）。
 */
export function pickStaleForeshadows(
  list: readonly StaleForeshadowRec[],
  max: number = INSPECT_MAX_STALE_FORESHADOWS,
): { kept: StaleForeshadowRec[]; total: number } {
  const sorted = [...list].sort((a, b) => {
    const ap = a.suggestPayoffAt
    const bp = b.suggestPayoffAt
    if (ap != null && bp != null && ap !== bp) return ap - bp
    if (ap != null && bp == null) return -1
    if (ap == null && bp != null) return 1
    if (a.plantedAt !== b.plantedAt) return a.plantedAt - b.plantedAt
    return a.desc.localeCompare(b.desc)
  })
  return { kept: sorted.slice(0, Math.max(0, max)), total: sorted.length }
}

/** 大字符串指纹（FNV-1a 32 位 + 长度）：只用于判断正文是否变动，不做安全用途。 */
export function hashText(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return `${h.toString(36)}-${text.length.toString(36)}`
}

/** 大纲指纹：章数 + 定稿数 + 目标章字数，任一变化都说明「体检口径」变了。 */
export function outlineSignature(input: {
  bookChapters: number
  finalized: number
  chapterWords: number
}): string {
  return `${input.bookChapters}/${input.finalized}/${input.chapterWords}`
}

/** 报告过期信息（只读比对，不改库）。 */
export interface InspectStaleInfo {
  /** 大纲已变（章数/定稿数/目标字数）。 */
  outlineChanged: boolean
  /** 体检后正文又改过的章号。 */
  changed: number[]
  /** 报告里记录过、但正文已被清空/删除的章号。 */
  missing: number[]
}

/**
 * 判断落库报告对当前数据是否已过期。
 * `current` 只需给出报告里出现过的章的当前指纹（缺失表示正文已被删除）。
 */
export function inspectStaleness(
  rec: InspectReportRec,
  current: { outlineSig: string; hashes: Map<number, string> },
): InspectStaleInfo {
  const changed: number[] = []
  const missing: number[] = []
  // 优先用全量指纹（能覆盖「原本没问题、后来被改」的章）；旧报告没有该字段时退回章节明细。
  const pairs: { no: number; h?: string }[] = rec.chapterHashes && rec.chapterHashes.length > 0
    ? rec.chapterHashes.map(x => ({ no: x.no, h: x.h }))
    : rec.chapters.map(c => ({ no: c.no, h: c.contentHash }))
  for (const p of pairs) {
    if (!p.h) continue
    const now = current.hashes.get(p.no)
    if (now == null) { missing.push(p.no); continue }
    if (now !== p.h) changed.push(p.no)
  }
  return {
    outlineChanged: rec.outlineSig != null && rec.outlineSig !== current.outlineSig,
    changed: changed.sort((a, b) => a - b),
    missing: missing.sort((a, b) => a - b),
  }
}

function utf8Bytes(value: unknown): number {
  const text = JSON.stringify(value) ?? ''
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).length
  return text.length
}

/** 严重度加权：用于体积截断时决定先保哪些章。 */
function severityScore(rec: InspectChapterRec): number {
  let score = rec.ok ? 0 : 100
  for (const it of rec.issues) score += it.severity === 'high' ? 5 : it.severity === 'mid' ? 2 : 1
  return score
}

/**
 * 落库前的体积兜底：超上限时按「摘录 → 条数 → 章节 → 全丢」逐级瘦身，
 * 统计字段（inspected/failed/issueCount）始终保留全量，前端据此提示明细不全。
 */
export function limitInspectReport(rec: InspectReportRec, maxBytes = INSPECT_REPORT_MAX_BYTES): InspectReportRec {
  // 章数硬上限先做：无论体积如何，明细最多留 INSPECT_MAX_CHAPTERS 章（失败章、问题多的章优先）。
  const capped = rec.chapters.length > INSPECT_MAX_CHAPTERS
    ? [...rec.chapters]
      .sort((a, b) => severityScore(b) - severityScore(a) || a.no - b.no)
      .slice(0, INSPECT_MAX_CHAPTERS)
      .sort((a, b) => a.no - b.no)
    : rec.chapters
  const droppedChapters = rec.chapters.length - capped.length

  // 伏笔账是全书口径（与这次检了多少章无关）：只留逾期最久的前 N 条，总数照实报。
  const fores = pickStaleForeshadows(rec.staleForeshadows)

  let cur: InspectReportRec = {
    ...rec,
    staleForeshadows: fores.kept,
    staleForeshadowTotal: fores.total,
    chapterHashes: rec.chapterHashes?.slice(0, 2000),
    chapters: capped.map(c => ({ ...c, issues: c.issues.slice(0, INSPECT_MAX_ISSUES_PER_CHAPTER) })),
    ...(droppedChapters > 0 ? { trimmed: 'chapters' as const, droppedChapters } : {}),
  }
  if (utf8Bytes(cur) <= maxBytes) return cur

  // ① 砍原文摘录：问题描述仍在，用户仍能定位，只是失去逐字证据
  cur = { ...cur, chapters: cur.chapters.map(c => ({ ...c, issues: c.issues.map(it => ({ ...it, evidence: undefined })) })) }
  if (utf8Bytes(cur) <= maxBytes) return { ...cur, trimmed: 'evidence' }

  // ② 单章问题条数收敛到 12
  cur = { ...cur, chapters: cur.chapters.map(c => ({ ...c, issues: c.issues.slice(0, 12) })) }
  if (utf8Bytes(cur) <= maxBytes) return { ...cur, trimmed: 'issues' }

  // ③ 描述截短（仍保留定位信息）
  cur = { ...cur, chapters: cur.chapters.map(c => ({ ...c, issues: c.issues.map(it => ({ ...it, message: it.message.slice(0, 120) })) })) }
  if (utf8Bytes(cur) <= maxBytes) return { ...cur, trimmed: 'issues' }

  // ④ 极端情况（几百章 × 几十条）：只留统计，避免一次 move 塞进数 MB
  return { ...cur, chapters: [], trimmed: 'all', droppedChapters: rec.chapters.length }
}

/**
 * 长章分段：按段落装箱到 INSPECT_SEGMENT_CHARS，段间重叠 INSPECT_SEGMENT_OVERLAP 字。
 * 单段远超上限时硬切（网文极少出现，兜底避免请求超长）。
 */
export function splitInspectSegments(text: string): string[] {
  if (text.length <= INSPECT_SEGMENT_CHARS) return [text]
  const chunks: string[] = []
  let buf = ''
  for (const para of text.split(/\n+/)) {
    if (para.length > INSPECT_SEGMENT_CHARS) {
      if (buf) { chunks.push(buf); buf = '' }
      for (let i = 0; i < para.length; i += INSPECT_SEGMENT_CHARS) chunks.push(para.slice(i, i + INSPECT_SEGMENT_CHARS))
      continue
    }
    if (buf && buf.length + para.length + 1 > INSPECT_SEGMENT_CHARS) {
      chunks.push(buf)
      buf = para
    } else {
      buf = buf ? `${buf}\n${para}` : para
    }
  }
  if (buf) chunks.push(buf)
  if (chunks.length <= 1) return chunks.length > 0 ? chunks : [text]
  return chunks.map((seg, i) => (i === 0 ? seg : `${chunks[i - 1].slice(-INSPECT_SEGMENT_OVERLAP)}\n${seg}`))
}

/** 分段结果合并：同类型同描述去重，重复命中保留更严重的一档（并补齐缺失 evidence）。 */
export function mergeInspectIssues(list: InspectIssue[]): InspectIssue[] {
  const rank = { low: 0, mid: 1, high: 2 } as const
  const seen = new Map<string, InspectIssue>()
  for (const it of list) {
    const key = `${it.type}|${it.message.replace(/\s/g, '')}`
    const prev = seen.get(key)
    if (!prev) { seen.set(key, it); continue }
    const next = { ...prev }
    if (rank[it.severity] > rank[prev.severity]) next.severity = it.severity
    if (!next.evidence && it.evidence) next.evidence = it.evidence
    seen.set(key, next)
  }
  return [...seen.values()]
}

/** 落库前瘦身：只保留「有问题/失败」的章（通过章凭统计字段即可推算）。 */
export function compactInspectReport(rec: InspectReportRec): InspectReportRec {
  return { ...rec, chapters: rec.chapters.filter(c => !c.ok || c.issues.length > 0) }
}
