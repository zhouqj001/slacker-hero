/**
 * 单条改期解析的单测。
 *
 * 基准时间钉死在 2026-11-10（周二）09:00——「周四那条挪到周六」这种话能不能算对，
 * 全靠「今天是周几」，用真实 now 写测试等于把结果交给运气。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findClash, moveSentence, parseMove, type MovePlanRef } from '../src/plan-move.ts'

/** 2026-11-10 周二 09:00。 */
const NOW = new Date(2026, 10, 10, 9, 0, 0, 0).getTime()
const at = (m: number, d: number, h: number, min = 0): number => new Date(2026, m - 1, d, h, min, 0, 0).getTime()

const mk = (id: string, ts: number, title: string | null = null): MovePlanRef =>
  ({ id, scheduledAt: ts, title, empty: title === null })

const PLAN = mk('p1', at(11, 12, 20), '手机充电越充越慢') // 周四 20:00

test('把周四那条挪到周六：保留原时分，落到本周六', () => {
  const r = parseMove('把周四那条挪到周六', { now: NOW, plans: [PLAN] })
  assert.equal(r.kind, 'move')
  if (r.kind !== 'move') return
  assert.equal(r.planId, 'p1')
  assert.equal(r.to, at(11, 14, 20)) // 11/14 20:00
  assert.equal(r.unchanged, false)
})

test('指定时刻：晚上 9 点半 → 21:30', () => {
  const r = parseMove('把周四那条挪到周六晚上 9 点半', { now: NOW, plans: [PLAN] })
  assert.equal(r.kind, 'move')
  if (r.kind !== 'move') return
  assert.equal(r.to, at(11, 14, 21, 30))
})

test('只说时刻不说日期：只改时间，日期不动', () => {
  const r = parseMove('把手机充电挪到 22:15', { now: NOW, plans: [PLAN] })
  assert.equal(r.kind, 'move')
  if (r.kind !== 'move') return
  assert.equal(r.to, at(11, 12, 22, 15))
})

test('标题关键词认条目（不带书名号，靠两个字命中）', () => {
  const plans = [mk('a', at(11, 12, 20), '键盘轴体怎么选'), mk('b', at(11, 13, 20), '桌面改造 300 元搞定')]
  const r = parseMove('把键盘轴体那条挪到周五', { now: NOW, plans })
  assert.equal(r.kind, 'move')
  if (r.kind !== 'move') return
  assert.equal(r.planId, 'a')
  assert.equal(r.to, at(11, 13, 20))
})

test('「第 2 条」按时间升序数', () => {
  const plans = [mk('a', at(11, 12, 20)), mk('b', at(11, 13, 20)), mk('c', at(11, 14, 20))]
  const r = parseMove('把第 2 条挪到周日', { now: NOW, plans })
  assert.equal(r.kind, 'move')
  if (r.kind !== 'move') return
  assert.equal(r.planId, 'b')
  assert.equal(r.to, at(11, 15, 20))
})

test('推迟 2 天 / 提前 1 小时：相对原计划算', () => {
  const back = parseMove('把周四那条往后推 2 天', { now: NOW, plans: [PLAN] })
  assert.equal(back.kind, 'move')
  if (back.kind === 'move') assert.equal(back.to, at(11, 14, 20))

  const fwd = parseMove('把周四那条提前 1 小时', { now: NOW, plans: [PLAN] })
  assert.equal(fwd.kind, 'move')
  if (fwd.kind === 'move') assert.equal(fwd.to, at(11, 12, 19))
})

test('一周里有两个周四：不猜，列出来让用户点', () => {
  const plans = [mk('a', at(11, 12, 20)), mk('b', at(11, 19, 20))]
  const r = parseMove('把周四那条挪到周六', { now: NOW, plans })
  assert.equal(r.kind, 'pick')
  if (r.kind !== 'pick') return
  assert.equal(r.picks.length, 2)
  assert.equal(r.label, '周六') // 时分沿用各自的原时刻，落点逐条算
  // 第一个周四(11/12) → 最近的周六(11/14)；第二个周四(11/19) → 11/21
  assert.equal(r.picks[0]?.to, at(11, 14, 20))
  assert.equal(r.picks[1]?.to, at(11, 21, 20))
})

test('说了条目没说时间：回去问，不默认 20:00', () => {
  const r = parseMove('把周四那条挪一下', { now: NOW, plans: [PLAN] })
  assert.equal(r.kind, 'pick-time')
  if (r.kind !== 'pick-time') return
  assert.equal(r.planId, 'p1')
})

test('整期重排不算单条改期（交给 /plan/chat）', () => {
  assert.equal(parseMove('这周改成 5 篇，晚上 8 点', { now: NOW, plans: [PLAN] }).kind, 'none')
  assert.equal(parseMove('把节奏调一下', { now: NOW, plans: [PLAN] }).kind, 'none')
})

test('今天就是周六、20:00 已过：落到下周六，不挪到过去', () => {
  const satNight = new Date(2026, 10, 14, 21, 0).getTime() // 11/14 周六 21:00
  const plans = [mk('p', at(11, 14, 20))]
  const r = parseMove('把这条挪到周六 20:00', { now: satNight, plans })
  assert.equal(r.kind, 'move')
  if (r.kind !== 'move') return
  assert.equal(r.to, at(11, 21, 20))
})

test('挪到原本就在的时段：标 unchanged，让界面说清“本来就这样”', () => {
  const r = parseMove('把周四那条挪到周四', { now: NOW, plans: [PLAN] })
  assert.equal(r.kind, 'move')
  if (r.kind !== 'move') return
  assert.equal(r.unchanged, true)
})

test('跨月：11-30 挪到 12-1', () => {
  const plans = [mk('p', at(11, 30, 20))]
  const r = parseMove('把 11-30 那条挪到 12-1', { now: new Date(2026, 10, 20, 9, 0).getTime(), plans })
  assert.equal(r.kind, 'move')
  if (r.kind !== 'move') return
  assert.equal(r.to, new Date(2026, 11, 1, 20, 0).getTime())
})

test('findClash：同账号同一分钟才算撞，换一分钟不算', () => {
  const plans = [mk('a', at(11, 14, 20)), mk('b', at(11, 14, 21))]
  assert.equal(findClash(at(11, 14, 20), 'x', plans)?.id, 'a')
  assert.equal(findClash(at(11, 14, 20, 30), 'x', plans), null)
  // 自己挪到自己身上不算冲突
  assert.equal(findClash(at(11, 14, 20), 'a', plans), null)
})

test('moveSentence：同日只写一次日期，跨日两端都写', () => {
  assert.equal(moveSentence(at(11, 12, 20), at(11, 12, 22, 15)), '11/12 20:00 → 22:15')
  assert.equal(moveSentence(at(11, 12, 20), at(11, 14, 20)), '11/12 20:00 → 11/14 20:00')
})
