/**
 * 记忆台账的纯逻辑（不碰 storage / 不调模型）：
 * 定稿时「本章能从哪些伏笔里选来销账」完全由这里决定。
 *
 * 为什么不直接把全部未回收伏笔塞给模型：一本从不销账的长书有 200+ 条未回收，
 * 全列进 prompt 会把它撑到上万字，反而把正文挤掉。所以要排序 + 截断。
 */

/** 参与挑选的最小字段面（与 domain ForeshadowSchema 兼容）。 */
export interface LedgerForeshadow {
  id: string
  desc: string
  plantedAt: number
  createdAt: number
  suggestPayoffAt?: number
  paidAt?: number
}

/**
 * 优先级（数字越小越先给模型看）：
 * 0. 本章已经销过账的 —— 重定稿时必须还能看到，否则本次判定会把它丢掉（账目倒退）
 * 1. 已到建议回收章的 —— 最该被回收/放弃
 * 2. 近 30 章内埋下的 —— 还在读者记忆里，也最可能需要兑现
 * 3. 其余（陈年旧账，轮换着给）
 */
export function rankOpenForeshadow(f: Pick<LedgerForeshadow, 'paidAt' | 'suggestPayoffAt' | 'plantedAt'>, no: number): number {
  if (f.paidAt === no) return 0
  if (f.suggestPayoffAt != null && f.suggestPayoffAt <= no) return 1
  if (f.plantedAt >= no - 30) return 2
  return 3
}

/**
 * 从候选里挑出本次给模型看的伏笔（已排序、已截断）。
 * 排序在同一优先级内按「建议回收章升序 → 埋设章升序 → 创建时间」保证稳定可复现。
 */
export function pickOpenForeshadows<T extends LedgerForeshadow>(list: T[], no: number, max: number): T[] {
  const limit = Math.max(0, Math.floor(max))
  if (limit === 0) return []
  return [...list]
    .sort((a, b) =>
      rankOpenForeshadow(a, no) - rankOpenForeshadow(b, no)
      || (a.suggestPayoffAt ?? Number.MAX_SAFE_INTEGER) - (b.suggestPayoffAt ?? Number.MAX_SAFE_INTEGER)
      || a.plantedAt - b.plantedAt
      || a.createdAt - b.createdAt
      || a.id.localeCompare(b.id))
    .slice(0, limit)
}
