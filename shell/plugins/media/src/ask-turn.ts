/**
 * 从 dsh 会话事件流里认出「哪一个回合是我的」。
 *
 * 为什么需要这个：dsh 的 session 是**共享对象**，dsh 自带界面、别的插件、exec 都能往
 * 同一个 session 派 prompt。别人说一句话，这个会话就多一个回合。早先的做法是
 * 「我派过 N 次，所以第 N 个 turn/end 之后的回答是我的」——只要混进一个不是我们派的
 * 回合，计数就永久差一格：此后每轮都把**上一轮**的回答当成本轮结果，而且旧 turn/end
 * 立刻到达，0.3 秒就「答完」了。用户看到的那句
 * `没排出来：计划 plan_1794… 不在本期档期清单里` 就是这么来的——那是上一轮回复里的话。
 *
 * 改成按身份认领：
 *   1. 我们派的 prompt，dsh 把 requestId 原样写进那条 user/message 的 `source.rpcId`，
 *      对不上的就不是我派的消息；
 *   2. 认出之后还要确认这个回合**由我开启**。`turn/start` 先于 `user/message` 发出，
 *      所以「在回合内」区分不了我的回合和别人的回合；但如果这个回合里已经有别人的用户
 *      消息，我这条就是排到下一回合的，答案在那里；
 *   3. 只采纳 `mineTurn` 这个回合的 assistant/message，`turn/end` 也必须是同一个回合号。
 *
 * runtime-context 之类的注入（`source.kind !== 'user'`）不算「有人说话」，不能用来判定
 * 回合归属，否则每个回合开头都会被它们占掉「第一条」。
 */

/** 单条事件喂进来的结果。 */
export type PickStep =
  /** 与归属无关，忽略 */
  | { kind: 'ignore' }
  /** 采纳到一段回答（本回合最后一次非空的 assistant/message） */
  | { kind: 'text'; text: string }
  /** 本回合结束；reason 是 dsh 给的原始结束原因，由调用方翻成人话 */
  | { kind: 'end'; reason: unknown }

/** 事件里 user/message 的 source 形状（只看我们要的两个字段）。 */
interface MessageSource {
  kind?: unknown
  rpcId?: unknown
}

/**
 * 造一个归属判定器。
 *
 * @param requestId 本轮派 prompt 时用的 requestId（dsh 会把它写进 source.rpcId）
 * @param fresh     true = 这次是新建会话，里面唯一一条 prompt 就是我这条，
 *                  不用等认领（新建会话的 snapshot 里可能只带 turn 流不带 user/message）
 */
export function createTurnPicker(opts: { requestId: string; fresh: boolean }): {
  accept: (evType: string, evData: unknown) => PickStep
  /** 已经认出的我方回合号；null = 还没轮到（历史 / 别人的回合） */
  mineTurn: () => number | null
} {
  /** 是否认出了自己那条消息 */
  let claimed = opts.fresh
  /** 是否在等一个「由我开启」的回合 */
  let wantOwnTurn = opts.fresh
  /** 当前回合里是否已经出现过用户消息（判断我这条是不是这个回合的第一条） */
  let sawUserInTurn = false
  /** 最近一次 turn/start 的回合号 */
  let lastTurn = 0
  /** 我这一轮所在的回合号 */
  let mineTurn: number | null = null
  /** 已经收尾：之后的事件一律忽略，避免调用方没及时 break 时重复结束 */
  let finished = false

  const turnOf = (evData: unknown): number | null => {
    const t = (evData as { turn?: unknown } | null)?.turn
    return typeof t === 'number' ? t : null
  }

  const accept = (evType: string, evData: unknown): PickStep => {
    if (finished) return { kind: 'ignore' }
    if (evType === 'turn/start') {
      const t = turnOf(evData)
      if (t !== null) lastTurn = t
      sawUserInTurn = false
      // 认领过了、还在等自己的回合：就是这一个
      if (claimed && wantOwnTurn && mineTurn === null) {
        mineTurn = lastTurn
        wantOwnTurn = false
      }
      return { kind: 'ignore' }
    }

    if (evType === 'user/message') {
      const src = (evData as { source?: MessageSource } | null)?.source
      if (src?.kind !== 'user') return { kind: 'ignore' } // 运行时上下文注入，不算人说话
      const firstOfTurn = !sawUserInTurn
      sawUserInTurn = true
      if (src.rpcId !== opts.requestId) return { kind: 'ignore' } // 别人派的消息：不影响归属
      claimed = true
      if (firstOfTurn) {
        mineTurn = lastTurn // 这个回合由我开启，答案就在这里面
        wantOwnTurn = false
      } else {
        wantOwnTurn = true // 我排在别人后面：这一回合回答的不是我
      }
      return { kind: 'ignore' }
    }

    // 还没认出我的回合：历史回答与别人的回答一律不采纳
    if (mineTurn === null || !claimed) return { kind: 'ignore' }

    if (evType === 'assistant/message') {
      if (lastTurn !== mineTurn) return { kind: 'ignore' } // 我的回合之外，别把别人的话收进来
      const text = assistantText(evData)
      return text.trim() === '' ? { kind: 'ignore' } : { kind: 'text', text }
    }

    if (evType === 'turn/end') {
      const t = turnOf(evData)
      if (t !== null && t !== mineTurn) {
        // 比我的回合号大：我那个 turn/end 被跳过了（不该发生），用已收到的内容收尾，
        // 免得请求一直挂着；比它小：更早的回合，继续等。
        if (t < mineTurn) return { kind: 'ignore' }
        finished = true
        return { kind: 'end', reason: null }
      }
      finished = true
      return { kind: 'end', reason: (evData as { reason?: unknown } | null)?.reason ?? null }
    }

    return { kind: 'ignore' }
  }

  return { accept, mineTurn: () => mineTurn }
}

/** 从 `assistant/message` 事件里取纯文本（拼接所有 text part）。 */
export function assistantText(evData: unknown): string {
  const content = (evData as { message?: { content?: unknown } } | null)?.message?.content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const part of content) {
    const p = part as { type?: unknown; text?: unknown }
    if (p?.type === 'text' && typeof p.text === 'string') out += p.text
  }
  return out
}
