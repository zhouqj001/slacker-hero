/**
 * 账号记录里「服务端自己维护、不该被用户输入覆盖」的那部分状态。
 *
 * 为什么单拎出来：`POST /account` 是**整条记录重写**（`put`，不是 patch），
 * 它按用户能编辑的字段从 body 重建 record，剩下的必须显式搬过去。
 * 早先这里只搬了 `profile` 和 `planChat`，漏了 `talkChat`——后果是静默的：
 * 用户改一次发布目标 / 重存一次账号，问诊的会话句柄就没了，下一条消息
 * 在 dsh 里重新开一个会话，于是「同一个对话框」在会话列表里越攒越多。
 *
 * 所以这份搬移不是一个可以随手加字段的名单，而是一条约定：
 * **凡是 schema 里有、但 body 里没有的字段，都在这里。**
 * 新增服务端状态字段时，这里和 AccountSchema 要一起改。
 */
import type { Account } from './platforms/types.ts'

/** 取需要原样保留的服务端状态（缺省字段不会凭空造出 `undefined` 键）。 */
export function preservedAccountState(existing: Account | undefined): Partial<Account> {
  if (existing === undefined) return {}
  const out: Partial<Account> = {}
  if (existing.profile !== undefined) out.profile = existing.profile
  if (existing.planChat !== undefined) out.planChat = existing.planChat
  if (existing.talkChat !== undefined) out.talkChat = existing.talkChat
  return out
}
