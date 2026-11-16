/**
 * 一次性解析类 dsh 会话的句柄存取（派活解析 / 对话式设置）。
 *
 * 为什么需要它：这两类会话原先把句柄放在前端 `useRef` 里，组件一卸载（切页、关面板、
 * 刷新、换端）句柄就没了，下一次解析以为「没有会话」，重新 create 一个。结果是一个
 * 对话框在 dsh 会话列表里堆出好几条用完即弃的会话。
 *
 * 存哪：global KV。这两类会话跟具体账号无关（`nl/parse` 的 account 形态就是**建号前**
 * 用的，那时还没有 accountId 可挂），所以不能像 planChat / talkChat 那样挂在账号上。
 *
 * 键上带 kind：三种对话式设置（建号 / 人设 / 复盘）的 prompt 完全不同，共用一个会话槽
 * 会让模型读到自己上一轮另一类任务的上下文，解析结果更容易跑偏。
 *
 * 失效处理见调用方：句柄是「尽力续用」，dsh 重启后会话不存在时 prompt 不被接受，
 * 调用方降级开新会话并覆盖这里。
 */

/** 派活解析的会话槽。全工作台共用一个（指令栏只有一条输入框，本就是同一个语境）。 */
export const DISPATCH_HANDLE_KEY = 'chat:dispatch'

/** 对话式设置的会话槽：按解析类型分开，互不串味。 */
export function nlHandleKey(kind: string): string {
  return `chat:nl:${kind}`
}

/** 一条会话句柄：会话 id + 这个会话已经派过几个回合。 */
export interface ChatHandle {
  sessionId: string
  baseline: number
}

/** 从 global KV 里读句柄；形状不对（旧数据、手改坏了）一律当没有。 */
export function readChatHandle(global: Record<string, unknown>, key: string): ChatHandle | undefined {
  const raw = global[key]
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as { sessionId?: unknown; baseline?: unknown }
  const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId.trim() : ''
  if (sessionId === '') return undefined
  const baseline = typeof rec.baseline === 'number' && Number.isInteger(rec.baseline) && rec.baseline >= 0
    ? rec.baseline
    : 0
  return { sessionId, baseline }
}

/** 写入句柄（返回新的 global 对象，不就地改入参）。 */
export function withChatHandle(
  global: Record<string, unknown>,
  key: string,
  handle: ChatHandle,
): Record<string, unknown> {
  return { ...global, [key]: { sessionId: handle.sessionId, baseline: handle.baseline } }
}

/** 清掉句柄（用户点「重新开始」时用：不清的话下一轮又会续上旧会话）。 */
export function withoutChatHandle(global: Record<string, unknown>, key: string): Record<string, unknown> {
  if (!(key in global)) return global
  const next = { ...global }
  delete next[key]
  return next
}
