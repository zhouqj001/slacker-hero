/**
 * 回合归属判定的单测。
 *
 * 这套逻辑的用途：dsh 的会话是共享的（自带界面 / 别的插件 / exec 都能往同一个 session
 * 派 prompt），我们只能靠「自己那条 user/message 的 source.rpcId」认领，不能靠数回合。
 * 这些用例来自一次真实事故：会话里混进一句不是程序派的话之后，程序此后每一轮都取到
 * **上一轮**的回答，并且 0.3 秒就返回——用户在气泡里看到的是上一轮那条回复里的
 * 「计划 plan_1794… 不在本期档期清单里」。
 *
 * 事件序列的形状直接抄会话文件（turn/start 在 user/message 之前，user/message 里
 * source.kind 为 'user'，运行时上下文注入的 kind 是 'runtime-context'）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTurnPicker, assistantText } from '../src/ask-turn.ts'

const ME = 'media-ask-1794234037700-abcd12'

/** 造一条 user/message 事件。 */
const user = (rpcId: string, text = '话') => ({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId } })

/** 造一条 assistant/message 事件。 */
const say = (text: string) => ({ message: { content: [{ type: 'text', text }] } })

/** 造一条 runtime-context 注入（不算「有人说话」）。 */
const ctx = (text = 'Current runtime context…') =>
  ({ content: [{ type: 'text', text }], source: { kind: 'runtime-context', form: 'snapshot', sections: [] } })

const turnStart = (turn: number) => ({ turn })
const turnEnd = (turn: number, kind = 'completed') => ({ turn, reason: { kind } })

/** 把一串事件喂进判定器，收集每次采纳到的文本与是否结束。 */
function run(picker: ReturnType<typeof createTurnPicker>, events: [string, unknown][]): {
  texts: string[]
  ended: number
  mineTurn: number | null
} {
  const texts: string[] = []
  let ended = 0
  for (const [type, data] of events) {
    const step = picker.accept(type, data)
    if (step.kind === 'text') texts.push(step.text)
    if (step.kind === 'end') ended += 1
  }
  return { texts, ended, mineTurn: picker.mineTurn() }
}

test('正常一轮：认出自己那条，取到本回合的回答，回合结束', () => {
  const pk = createTurnPicker({ requestId: ME, fresh: false })
  const r = run(pk, [
    ['turn/start', turnStart(5)],
    ['user/message', ctx()],
    ['user/message', user(ME, '排一下这周')],
    ['assistant/message', say('这是提案')],
    ['turn/end', turnEnd(5)],
  ])
  assert.deepEqual(r.texts, ['这是提案'])
  assert.equal(r.ended, 1)
  assert.equal(r.mineTurn, 5)
})

test('事故复现：会话里混进一句不是程序派的话，历史回答不会被当成本轮', () => {
  // 真实情况：会话有 14 轮，程序账上只有 13 轮。旧实现会把第 13 轮（上一轮）的回答
  // 当成本轮，然后立刻撞上它的 turn/end 返回。
  const pk = createTurnPicker({ requestId: ME, fresh: false })
  const r = run(pk, [
    ['turn/start', turnStart(7)],
    ['user/message', user('48ce8666-bc9d-48e6-b526-4a0bea7becc9', '发布节奏中没有看到')], // 外部插话
    ['assistant/message', say('我再补排一次…')],
    ['turn/end', turnEnd(7)],
    ['turn/start', turnStart(8)],
    ['user/message', user(ME, '这周还差几篇')],
    ['assistant/message', say('还差 6 篇')],
    ['turn/end', turnEnd(8)],
  ])
  assert.deepEqual(r.texts, ['还差 6 篇']) // 绝不能是「我再补排一次…」
  assert.equal(r.ended, 1) // 只在自己的回合结束，不在别人的回合提前返回
  assert.equal(r.mineTurn, 8)
})

test('我的消息排在别人后面：这一回合回答的不是我，要等下一个回合', () => {
  const pk = createTurnPicker({ requestId: ME, fresh: false })
  const r = run(pk, [
    ['turn/start', turnStart(9)],
    ['user/message', user('someone-else', '别人的问题')],
    ['user/message', user(ME, '我的问题')], // 进 queue，实际由 10 号回合处理
    ['assistant/message', say('回答别人的')],
    ['turn/end', turnEnd(9)],
    ['turn/start', turnStart(10)],
    ['assistant/message', say('回答我的')],
    ['turn/end', turnEnd(10)],
  ])
  assert.deepEqual(r.texts, ['回答我的'])
  assert.equal(r.ended, 1)
  assert.equal(r.mineTurn, 10)
})

test('runtime-context 注入不能占掉「本回合第一条用户消息」', () => {
  const pk = createTurnPicker({ requestId: ME, fresh: false })
  const r = run(pk, [
    ['turn/start', turnStart(3)],
    ['user/message', ctx()],
    ['user/message', ctx()],
    ['user/message', user(ME, '问问')],
    ['assistant/message', say('答')],
    ['turn/end', turnEnd(3)],
  ])
  assert.deepEqual(r.texts, ['答'])
  assert.equal(r.mineTurn, 3)
})

test('新建会话：snapshot 里没有 user/message 也能认领第一个回合', () => {
  const pk = createTurnPicker({ requestId: ME, fresh: true })
  const r = run(pk, [
    ['turn/start', turnStart(1)],
    ['assistant/message', say('第一次回答')],
    ['turn/end', turnEnd(1)],
  ])
  assert.deepEqual(r.texts, ['第一次回答'])
  assert.equal(r.ended, 1)
})

test('我的回合结束后又冒出别人的回答：不再收进来', () => {
  const pk = createTurnPicker({ requestId: ME, fresh: false })
  const r = run(pk, [
    ['turn/start', turnStart(4)],
    ['user/message', user(ME, '问')],
    ['assistant/message', say('我的一')],
    ['assistant/message', say('我的二')],
    ['turn/end', turnEnd(4)],
    ['turn/start', turnStart(5)],
    ['assistant/message', say('别人的')],
    ['turn/end', turnEnd(5)],
  ])
  assert.deepEqual(r.texts, ['我的一', '我的二'])
  assert.equal(r.ended, 1)
})

test('我的 turn/end 被跳过（回合号已越过）：收尾而不是一直挂着', () => {
  const pk = createTurnPicker({ requestId: ME, fresh: false })
  const r = run(pk, [
    ['turn/start', turnStart(6)],
    ['user/message', user(ME, '问')],
    ['assistant/message', say('答')],
    ['turn/end', turnEnd(8)], // 6 号的结束事件丢了
  ])
  assert.equal(r.ended, 1)
  assert.deepEqual(r.texts, ['答'])
})

test('别人的回合结束时不能提前收工：我的回合还没开始', () => {
  const pk = createTurnPicker({ requestId: ME, fresh: false })
  const r = run(pk, [
    ['turn/start', turnStart(2)],
    ['user/message', user('someone-else', '别人的')],
    ['assistant/message', say('别人的回答')],
    ['turn/end', turnEnd(2)], // 别人的回合结束——不是我的，不许返回
    ['turn/start', turnStart(3)],
    ['user/message', user(ME, '我的')],
    ['assistant/message', say('我的回答')],
  ])
  assert.deepEqual(r.texts, ['我的回答']) // 收进来的只有我的
  assert.equal(r.ended, 0) // 还没到我回合的 turn/end
  assert.equal(r.mineTurn, 3)
})

test('assistantText 只拼 text part，工具调用不算正文', () => {
  assert.equal(assistantText(say('正文')), '正文')
  assert.equal(assistantText({ message: { content: [{ type: 'tool-call', text: 'x' }] } }), '')
  assert.equal(assistantText(null), '')
  assert.equal(assistantText({}), '')
  assert.equal(
    assistantText({ message: { content: [{ type: 'text', text: '前' }, { type: 'tool-call' }, { type: 'text', text: '后' }] } }),
    '前后',
  )
})
