import assert from 'node:assert/strict'
import test from 'node:test'
import { buildTalkAskPrompts, type TalkAskSnapshot } from '../src/talk-ask.ts'

function snap(patch: Partial<TalkAskSnapshot> = {}): TalkAskSnapshot {
  return {
    accountName: '爱分享工坊',
    platformLabel: '今日头条',
    statusLine: '登录态正常；发布档位：全自动，到点程序自己代点发布',
    today: '2026-11-10 周二',
    now: '19:42',
    periodLabel: '本周',
    target: 7,
    published: 1,
    emptySlots: 2,
    slots: ['20:00'],
    pillars: ['数码'],
    upcoming: [{ when: '11/12 周四 20:00', what: '《手机充电越充越慢》', state: '已批准待发' }],
    works: [{ title: '旧电脑别急着卖', shows: 12000, reads: 800, extra: '点赞 30' }],
    metrics: ['粉丝总数：1,024'],
    peers: [],
    lastFailure: null,
    ...patch,
  }
}

test('现状里的数字原样进 prompt，模型不需要猜', () => {
  const { system } = buildTalkAskPrompts(snap(), '你看一下当前这个账号', [])
  assert.match(system, /目标 7 篇/)
  assert.match(system, /已发出 1 篇/)
  assert.match(system, /2 个空档/)
  assert.match(system, /11\/12 周四 20:00/)
  assert.match(system, /旧电脑别急着卖/)
  assert.match(system, /粉丝总数：1,024/)
})

test('没设目标说「未设」，不能显示成 0 篇', () => {
  const { system } = buildTalkAskPrompts(snap({ target: 0, slots: [], pillars: [] }), '目标呢', [])
  assert.match(system, /目标 未设/)
  assert.doesNotMatch(system, /目标 0 篇/)
  assert.match(system, /默认发布时段：未设/)
})

test('没档期 / 没作品也把话说全，别留一段空气', () => {
  const { system } = buildTalkAskPrompts(snap({ upcoming: [], works: [] }), '现在什么情况', [])
  assert.match(system, /未来没有排任何档期/)
  assert.match(system, /还没有发出去的作品数据/)
})

test('跨账号视图按多账号说话，并列出每个账号', () => {
  const { system } = buildTalkAskPrompts(
    snap({ accountName: '全部账号', platformLabel: '多平台', peers: ['爱分享工坊（今日头条｜登录正常）：本周已发 1 篇'] }),
    '整体怎么样',
    [],
  )
  assert.match(system, /多账号运营助手/)
  assert.doesNotMatch(system, /这个账号的运营助手/)
  assert.match(system, /爱分享工坊（今日头条｜登录正常）/)
})

test('只读约束必须写进系统提示，否则模型会说「已经改好了」', () => {
  const { system } = buildTalkAskPrompts(snap(), '改成 22:15', [])
  assert.match(system, /不能做/)
  assert.match(system, /绝不能说「已经改好了」/)
  assert.match(system, /数字只能来自/)
})

test('历史只带最近 8 句，且当前这句一定在最后', () => {
  const history = Array.from({ length: 12 }, (_, i) => ({ role: 'user' as const, text: `旧话${i}` }))
  const { user } = buildTalkAskPrompts(snap(), '你看一下当前这个账号', history)
  assert.doesNotMatch(user, /旧话0/)
  assert.match(user, /旧话11/)
  assert.ok(user.trimEnd().endsWith('运营：你看一下当前这个账号'))
})

test('失败记录进 prompt：模型要说「最近一次失败」，得有原文', () => {
  const { system } = buildTalkAskPrompts(snap({ lastFailure: '11/7 20:00 《某篇》：预览并发布按钮点不到' }), '为什么没发出去', [])
  assert.match(system, /最近一次失败：11\/7 20:00/)
})
