/**
 * 排期计数口径的单测：把「已排 6 其实是 6 个空档」这类错账钉死。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planStats, splitPlanned } from '../src/plan-stats.ts'

const plan = (state: string, articleId: string | null) => ({ state, articleId })

test('空档期只算 empty，不算 pending', () => {
  const s = planStats([plan('planned', null), plan('planned', null)])
  assert.deepEqual(s, { done: 0, pending: 0, review: 0, problem: 0, empty: 2 })
})

test('有稿待发 / 待审 / 已发 / 异常各自成桶', () => {
  const s = planStats([
    plan('published', 'a1'),
    plan('approved', 'a2'),
    plan('publishing', 'a3'),
    plan('pending-review', 'a4'),
    plan('failed', 'a5'),
    plan('degraded', 'a6'),
  ])
  assert.deepEqual(s, { done: 1, pending: 2, review: 1, problem: 2, empty: 0 })
})

test('空档即便状态是 approved 也只算空档（防状态机变化后重复计数）', () => {
  const s = planStats([plan('approved', null)])
  assert.equal(s.empty, 1)
  assert.equal(s.pending, 0)
})

test('splitPlanned：6 条排期里 0 条有稿 = 6 个空档', () => {
  assert.deepEqual(splitPlanned(6, 0), { filled: 0, empty: 6 })
  assert.deepEqual(splitPlanned(6, 2), { filled: 2, empty: 4 })
})

test('splitPlanned：数据自相矛盾时夹住，不出负数', () => {
  assert.deepEqual(splitPlanned(2, 5), { filled: 2, empty: 0 })
  assert.deepEqual(splitPlanned(-1, -3), { filled: 0, empty: 0 })
})
