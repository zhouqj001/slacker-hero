/**
 * 发布计数的**唯一口径**。
 *
 * 这里曾经有两套账：一套是 `publish` 表里的真实记录，另一套是 global 里的
 * `publish:counter:<账号>:<日期>` 计数器。三处写入（自动发布成功、后台确认升级、
 * 人工回填链接）各自 +1，而回填接口不幂等 —— 同一篇被人多点几次「回填」，
 * 计数器就涨几次，界面上出现「今日已发 4 篇」而实际只发了 1 篇。
 *
 * 现在只认记录：`state === 'success'` 且 `publishedAt` 落在统计区间内。
 * 半自动待确认（awaiting-manual）、降级人工（degraded-manual）、失败一律不计 ——
 * 没发出去就不该占额度，这条与 runPlanCore 的日限额校验保持一致。
 */
export interface PublishCountRow {
  accountId: string
  state: string
  publishedAt: number | null
}

/**
 * 统计某账号在 `[from, to)` 内真正成功发布的篇数。
 *
 * @param rows `publish` 表的全部记录（调用方传入，函数本身不碰存储，便于单测）
 */
export function countSuccessIn(
  rows: Iterable<PublishCountRow>,
  accountId: string,
  from: number,
  to: number,
): number {
  let n = 0
  for (const r of rows) {
    if (r.accountId !== accountId) continue
    if (r.state !== 'success') continue
    if (r.publishedAt === null || r.publishedAt < from || r.publishedAt >= to) continue
    n++
  }
  return n
}

/** 本地时区「今天」的左闭右开区间（跨月/跨年由 Date 自己进位，不手算）。 */
export function todayRange(now = new Date()): { from: number; to: number } {
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const to = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime()
  return { from, to }
}
