/**
 * 发布计数口径单测。
 *
 * 出过的真问题：界面上「今日已发 4 篇」，用户实际只发了 1 篇。
 * 原因是另有一套 `publish:counter:<账号>:<日期>` 计数器，三处写入各自 +1，
 * 其中「人工回填链接」不幂等 —— 同一篇多点几次回填，计数器就涨几次，
 * 而 publish 表里始终只有一条记录。
 *
 * 现在计数只认 publish 记录，这里锁住：
 *   1. 只有 success 且 publishedAt 落在区间内才计；
 *   2. 半自动待确认 / 降级人工 / 失败一律不计（没发出去就不占额度）；
 *   3. 别的账号的记录不串账；
 *   4. 同一篇重复回填=同一条记录，永远只算 1 篇。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { countSuccessIn, todayRange } from '../src/publish-count.ts'

const ACC = 'acc_a'
const OTHER = 'acc_b'
const FROM = 1000
const TO = 2000

const row = (over: Partial<{ accountId: string; state: string; publishedAt: number | null }>) => ({
  accountId: ACC,
  state: 'success',
  publishedAt: 1500,
  ...over,
})

test('只数区间内的 success', () => {
  const rows = [
    row({ publishedAt: 1500 }),
    row({ publishedAt: 999 }),   // 区间前
    row({ publishedAt: 2000 }),  // 右开边界，不算
    row({ publishedAt: 1000 }),  // 左闭边界，算
  ]
  assert.equal(countSuccessIn(rows, ACC, FROM, TO), 2)
})

test('没真发出去的一律不计：待确认 / 降级人工 / 失败', () => {
  const rows = [
    row({ state: 'awaiting-manual', publishedAt: null }),
    row({ state: 'degraded-manual', publishedAt: null }),
    row({ state: 'failed', publishedAt: null }),
    row({ state: 'success', publishedAt: 1500 }),
  ]
  assert.equal(countSuccessIn(rows, ACC, FROM, TO), 1)
})

test('别的账号不串账', () => {
  const rows = [row({}), row({ accountId: OTHER })]
  assert.equal(countSuccessIn(rows, ACC, FROM, TO), 1)
  assert.equal(countSuccessIn(rows, OTHER, FROM, TO), 1)
})

test('同一篇重复回填只算一篇（记录本身就是一条）', () => {
  // 回填接口是 update 同一条记录而不是 put 新记录，所以「点三次回填」在数据里仍是一条
  const rows = [row({ publishedAt: 1500 })]
  assert.equal(countSuccessIn(rows, ACC, FROM, TO), 1)
})

test('空表返回 0', () => {
  assert.equal(countSuccessIn([], ACC, FROM, TO), 0)
})

test('todayRange 左闭右开且跨月正确', () => {
  const { from, to } = todayRange(new Date(2026, 10, 30, 23, 30)) // 11-30
  assert.equal(new Date(from).getDate(), 30)
  assert.equal(new Date(to).getMonth(), 11) // 12 月
  assert.equal(new Date(to).getDate(), 1)
  assert.equal(to - from > 23 * 3600_000, true) // 至少 23 小时，跨月不是 0 长度
})
