/**
 * 排期计数口径（唯一事实源）。
 *
 * 为什么单独一个模块：这几行代码决定界面上「已发 / 有稿待发 / 空档」到底怎么写。
 * 之前把「已排 6」直接等于本月计划条数，而其中 6 条全是 articleId=null 的空档期
 * ——用户看到 6 以为都排好了，实际一篇都发不出去。口径必须能被测试钉住。
 */

/** 只要这几个字段，避免把 Plan 整个类型拖进来（本模块要能被纯单测直接 import）。 */
export interface PlanLike {
  state: string
  articleId: string | null
}

export interface PlanStats {
  /** 已发布（核对到链接的）。 */
  done: number
  /** 有稿、等发布（approved / publishing）。 */
  pending: number
  /** 有稿、等审核（pending-review）。 */
  review: number
  /** 上次失败或降级（failed / degraded）。 */
  problem: number
  /** 只有时段、没有文章：占着档期但发不出去。 */
  empty: number
}

/**
 * 按状态与「有没有绑定文章」分桶。
 *
 * 注意：empty 与其余桶**互斥**——空档期的 state 恒为 planned，不会被重复计入 pending。
 * 一旦哪天状态机变了（比如空的档期也标 approved），这里会立刻算错，所以单测里
 * 显式钉住「空档 + approved」这种组合的算法。
 */
export function planStats(plans: readonly PlanLike[]): PlanStats {
  const stat: PlanStats = { done: 0, pending: 0, review: 0, problem: 0, empty: 0 }
  for (const p of plans) {
    if (p.articleId === null) {
      stat.empty++
      continue
    }
    if (p.state === 'published') stat.done++
    else if (p.state === 'approved' || p.state === 'publishing') stat.pending++
    else if (p.state === 'pending-review') stat.review++
    else if (p.state === 'failed' || p.state === 'degraded') stat.problem++
  }
  return stat
}

/**
 * 本期「已排」拆成有稿 / 空档两半。
 * 服务端只报 periodPlanned（总条数）与 periodPlannedFilled（有稿条数），
 * 这里做减法，并夹住下限：filled > planned 说明数据自相矛盾，宁愿显示 0 空档也不要负数。
 */
export function splitPlanned(planned: number, filled: number): { filled: number; empty: number } {
  const total = Math.max(0, planned)
  const withArticle = Math.min(total, Math.max(0, filled))
  return { filled: withArticle, empty: total - withArticle }
}
