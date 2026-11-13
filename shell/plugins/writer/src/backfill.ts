/**
 * 历史摘要补全的挑选规则（纯函数、零副作用、可单测）。
 *
 * 背景：摘要属衍生数据（只影响召回，不改设定/伏笔/正文），但早期版本的定稿流程
 * 把摘要当「待确认条目」处理，作者没逐条确认就永远不落盘——于是一本百章的书
 * chapter.summary 全空，「近 3 章摘要」这一层召回永远是空的，模型写作只能靠
 * 上一章末尾续，跨章连续性很差。
 *
 * 补全策略（调用方按 pickSummaryTargets 的顺序串行跑 LLM）：
 * 1. **stale 优先**：标了待复核的摘要比「没有摘要」更危险——它是错的，而且会被召回。
 * 2. **新的章优先**（章号降序）：P1 只召回近 3 章、P2 近 8 章，先补最新的一批，
 *    下一次生成立刻就能受益；老章对当前写作的边际价值低，放后面慢慢补。
 * 3. 有正文才补：空章补不出东西，白烧一次调用。
 */

/** 一章的补全相关字段（从 chapter 记录投影出来的最小面）。 */
export interface BackfillRow {
  no: number
  title: string
  words: number
  /** 正文去掉首尾空白后是否非空。 */
  hasContent: boolean
  /** 已有摘要（可能为空串）。 */
  summary: string
  /** 摘要被标记为待复核（出处正文改过）。 */
  stale: boolean
}

/** 摘要缺口统计。 */
export interface SummaryGap {
  /** 参与统计的章数（有正文的章）。 */
  total: number
  /** 缺摘要的章数。 */
  missing: number
  /** 摘要标记待复核的章数。 */
  stale: number
  /** 待补总数（missing + stale）。 */
  pending: number
  /** 待补章号，按实际补全顺序排好（stale 优先 → 章号降序）。 */
  nos: number[]
}

export interface PickTargetsOptions {
  /** 起始章号（含）。 */
  from?: number
  /** 结束章号（含）。 */
  to?: number
  /** true = 已有摘要也重补（重跑一遍全量）。 */
  force?: boolean
  /** 本次最多补几章（调用方控批量，避免一个请求跑十几分钟）。 */
  limit?: number
}

/** 章号是否落在 [from, to] 区间内（缺省即不限）。 */
function inRange(no: number, from?: number, to?: number): boolean {
  if (typeof from === 'number' && no < from) return false
  if (typeof to === 'number' && no > to) return false
  return true
}

/**
 * 待补章号排序：stale 优先，其次章号降序（新的先补），最后按章号兜底保证结果稳定。
 * 抽成独立函数，是为了让 summarizeGap 与 pickSummaryTargets 用同一套顺序。
 */
function sortTargets(rows: BackfillRow[]): BackfillRow[] {
  return [...rows].sort((a, b) => {
    if (a.stale !== b.stale) return a.stale ? -1 : 1
    return b.no - a.no
  })
}

/** 统计摘要缺口（用于「还有多少章没摘要」的展示与按钮文案）。 */
export function summarizeGap(rows: BackfillRow[], opts: PickTargetsOptions = {}): SummaryGap {
  const live = rows.filter(r => r.hasContent && inRange(r.no, opts.from, opts.to))
  // 两个数字是「各自的口径」，会重叠（空摘要 + stale 的章两边都算一次），
  // 所以 pending 单独按去重后的目标数算，不能拿 missing + stale。
  const missing = live.filter(r => r.summary.trim() === '').length
  const stale = live.filter(r => r.stale).length
  const targets = opts.force ? live : live.filter(r => r.stale || r.summary.trim() === '')
  return {
    total: live.length,
    missing,
    stale,
    pending: targets.length,
    nos: sortTargets(targets).map(r => r.no),
  }
}

/** 本次要补的章号（已按补全顺序排好）。 */
export function pickSummaryTargets(rows: BackfillRow[], opts: PickTargetsOptions = {}): number[] {
  const live = rows.filter(r => r.hasContent && inRange(r.no, opts.from, opts.to))
  const targets = opts.force ? live : live.filter(r => r.stale || r.summary.trim() === '')
  const sorted = sortTargets(targets)
  const limit = opts.limit == null ? sorted.length : Math.max(0, Math.floor(opts.limit))
  return sorted.slice(0, limit).map(r => r.no)
}

/**
 * 送进模型的正文上限。
 * 一章上万字时没必要全送：摘要要的是主线进展，开头 12000 字已覆盖绝大多数章节；
 * 超长章（合并章/番外）截断也比把 prompt 撑爆强。
 */
export const SUMMARY_CONTENT_MAX = 12000

/** 单次请求的默认批量上限：一章一次 LLM 调用，串行跑，30 章大致 3-6 分钟。 */
export const SUMMARY_BATCH_MAX = 30

/** 按上限截断正文（保留开头，末尾补一行说明，免得模型以为正文就到这里结束）。 */
export function clipChapterContent(content: string): string {
  if (content.length <= SUMMARY_CONTENT_MAX) return content
  return `${content.slice(0, SUMMARY_CONTENT_MAX)}\n\n（正文过长，以上为前 ${SUMMARY_CONTENT_MAX} 字）`
}

/* ── 全局前情摘要重建（把已有章摘要压成一段全书前情）──────────── */

/**
 * 每批合并多少章摘要。
 * 一章摘要 ~150 字，40 章 ≈ 6000 字，一次压缩不会顶到上下文上限；
 * 再多就分批——让「300 章的书」和「100 章的书」走同一条路径。
 */
export const GLOBAL_SUMMARY_BATCH = 40
/** 单批阶段摘要的目标字数。 */
export const GLOBAL_SUMMARY_STAGE_CHARS = 300
/** 最终全局摘要的目标字数（与滚动压缩一致）。 */
export const GLOBAL_SUMMARY_FINAL_CHARS = 600

/** 分批计划：ranges 是每批覆盖的章号区间，calls 是总共要调几次模型。 */
export interface GlobalSummaryPlan {
  ranges: { from: number; to: number; count: number }[]
  /** 总调用次数 = 批数 + （需要合并时的 1 次）。 */
  calls: number
}

/**
 * 全局摘要重建的分批计划（纯函数）。
 * 只有一批时不用合并（calls = 1）；多批时最后再压一次（calls = 批数 + 1）。
 * @param nos 有摘要的章号（升序或乱序皆可，内部排序）
 */
export function planGlobalBatches(nos: number[], batch = GLOBAL_SUMMARY_BATCH): GlobalSummaryPlan {
  const size = Math.max(1, Math.floor(batch))
  const sorted = [...nos].sort((a, b) => a - b)
  const ranges: GlobalSummaryPlan['ranges'] = []
  for (let i = 0; i < sorted.length; i += size) {
    const slice = sorted.slice(i, i + size)
    ranges.push({ from: slice[0], to: slice[slice.length - 1], count: slice.length })
  }
  return { ranges, calls: ranges.length + (ranges.length > 1 ? 1 : 0) }
}
