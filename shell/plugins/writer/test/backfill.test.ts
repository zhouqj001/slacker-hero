import assert from 'node:assert/strict'
import test from 'node:test'
import {
  GLOBAL_SUMMARY_BATCH,
  SUMMARY_CONTENT_MAX,
  clipChapterContent,
  pickSummaryTargets,
  planGlobalBatches,
  summarizeGap,
  type BackfillRow,
} from '../src/backfill.ts'

const row = (no: number, summary = '', extra: Partial<BackfillRow> = {}): BackfillRow => ({
  no,
  title: `第${no}章`,
  words: 2000,
  hasContent: true,
  summary,
  stale: false,
  ...extra,
})

test('缺口统计：缺摘要 / 待复核分开算，pending 是两者之和', () => {
  const rows = [row(1, '有摘要'), row(2), row(3, '', { stale: true }), row(4, '旧摘要', { stale: true })]
  const gap = summarizeGap(rows)
  assert.equal(gap.total, 4)
  assert.equal(gap.missing, 2) // 2、3 都没有可用摘要（3 同时 stale，只计一次在 stale）
  assert.equal(gap.stale, 2) // 3、4
  assert.equal(gap.pending, 3) // 2、3、4
})

test('空正文的章不进统计也不进目标（补不出东西）', () => {
  const rows = [row(1, '', { hasContent: false }), row(2)]
  const gap = summarizeGap(rows)
  assert.equal(gap.total, 1)
  assert.deepEqual(pickSummaryTargets(rows), [2])
})

test('补全顺序：stale 优先，其次章号降序（新的先补，立刻改善当前写作）', () => {
  const rows = [row(10), row(11), row(12, '旧', { stale: true }), row(13), row(14, '旧', { stale: true })]
  assert.deepEqual(pickSummaryTargets(rows), [14, 12, 13, 11, 10])
})

test('已有可用摘要的章默认不补；force=true 全量重跑', () => {
  const rows = [row(1, '摘要一'), row(2), row(3, '摘要三')]
  assert.deepEqual(pickSummaryTargets(rows), [2])
  assert.deepEqual(pickSummaryTargets(rows, { force: true }), [3, 2, 1])
  assert.equal(summarizeGap(rows, { force: true }).pending, 3)
})

test('from/to 区间限定目标与统计', () => {
  const rows = [row(1), row(2), row(3), row(4)]
  assert.deepEqual(pickSummaryTargets(rows, { from: 2, to: 3 }), [3, 2])
  const gap = summarizeGap(rows, { from: 2, to: 3 })
  assert.equal(gap.total, 2)
  assert.equal(gap.pending, 2)
})

test('limit 截断取排序后的前 N 章（不会打乱优先级）', () => {
  const rows = [row(1), row(2), row(3), row(9, '旧', { stale: true })]
  assert.deepEqual(pickSummaryTargets(rows, { limit: 2 }), [9, 3])
})

test('limit 为 0 或负数时返回空（不误跑全量）', () => {
  const rows = [row(1), row(2)]
  assert.deepEqual(pickSummaryTargets(rows, { limit: 0 }), [])
  assert.deepEqual(pickSummaryTargets(rows, { limit: -5 }), [])
})

test('不修改入参数组（纯函数）', () => {
  const rows = [row(1), row(2)]
  pickSummaryTargets(rows)
  summarizeGap(rows)
  assert.deepEqual(rows.map(r => r.no), [1, 2])
})

test('超长正文按上限截断，并留一行说明', () => {
  const long = '字'.repeat(SUMMARY_CONTENT_MAX + 500)
  const clipped = clipChapterContent(long)
  assert.ok(clipped.length < long.length)
  assert.ok(clipped.startsWith('字'.repeat(100)))
  assert.ok(clipped.includes(`前 ${SUMMARY_CONTENT_MAX} 字`))
})

test('未超长的正文原样返回（不引入多余改动）', () => {
  const short = '很短的一章正文。'
  assert.equal(clipChapterContent(short), short)
})

/* ── 全局前情摘要重建的分批计划 ───────────────────────── */

const nosOf = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1)

test('一批够用时不合并：calls = 1', () => {
  const plan = planGlobalBatches(nosOf(10))
  assert.equal(plan.ranges.length, 1)
  assert.deepEqual(plan.ranges[0], { from: 1, to: 10, count: 10 })
  assert.equal(plan.calls, 1)
})

test('刚好等于批大小时仍是 1 次（不多付一次合并调用）', () => {
  const plan = planGlobalBatches(nosOf(GLOBAL_SUMMARY_BATCH))
  assert.equal(plan.ranges.length, 1)
  assert.equal(plan.calls, 1)
})

test('100 章 → 3 批 + 1 次合并 = 4 次调用', () => {
  const plan = planGlobalBatches(nosOf(100))
  assert.equal(plan.ranges.length, 3)
  assert.deepEqual(plan.ranges.map(r => [r.from, r.to]), [[1, 40], [41, 80], [81, 100]])
  assert.equal(plan.calls, 4)
})

test('乱序章号也能正确分批（内部排序）', () => {
  const plan = planGlobalBatches([9, 1, 5, 3], 2)
  assert.deepEqual(plan.ranges.map(r => [r.from, r.to]), [[1, 3], [5, 9]])
  assert.equal(plan.calls, 3)
})

test('空输入不产生调用', () => {
  assert.deepEqual(planGlobalBatches([]), { ranges: [], calls: 0 })
})

test('批大小非法时兜底为 1（不会死循环/漏章）', () => {
  const plan = planGlobalBatches([1, 2, 3], 0)
  assert.equal(plan.ranges.length, 3)
  assert.deepEqual(plan.ranges.map(r => r.count), [1, 1, 1])
})
