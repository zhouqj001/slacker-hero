import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CONTEXT_P0_FORESHADOWS_MAX,
  buildChapterContext,
  volumeIndexOf,
  type ContextForeshadow,
} from '../src/context.ts'

const beat = (no: number) => ({
  no,
  title: `第${no}章`,
  beat: '本章剧情任务',
  hook: '章末钩子',
})

const foreshadow = (i: number, suggestPayoffAt?: number): ContextForeshadow => ({
  desc: `伏笔${String(i).padStart(2, '0')}`,
  plantedAt: i,
  ...(suggestPayoffAt != null ? { suggestPayoffAt } : {}),
})

function ctxOf(foreshadows: ContextForeshadow[], no = 50) {
  return buildChapterContext({
    book: { memorySummary: '' },
    beat: beat(no),
    settings: [],
    foreshadows,
    chapterSummaries: [],
    prevTail: '',
    explicitRefs: [],
  })
}

test('到期伏笔超过上限时只取前 N 条进 P0，其余降 P1 但不丢', () => {
  const list = Array.from({ length: 30 }, (_, i) => foreshadow(i + 1, i + 1))
  const ctx = ctxOf(list)
  const p0Fores = ctx.p0.filter(i => i.kind === 'foreshadow')
  const p1Fores = ctx.p1.filter(i => i.kind === 'foreshadow')
  assert.equal(p0Fores.length, CONTEXT_P0_FORESHADOWS_MAX)
  assert.equal(p1Fores.length, 30 - CONTEXT_P0_FORESHADOWS_MAX)
  assert.equal(ctx.stats.dueForeshadows, CONTEXT_P0_FORESHADOWS_MAX)
  assert.equal(ctx.stats.dueForeshadowsTotal, 30)
})

test('到期伏笔按建议回收章升序（逾期最久优先）', () => {
  // 乱序给出：suggestPayoffAt 分别是 30/5/12
  const ctx = ctxOf([foreshadow(1, 30), foreshadow(2, 5), foreshadow(3, 12)], 50)
  const order = ctx.p0.filter(i => i.kind === 'foreshadow').map(i => i.text)
  assert.match(order[0] ?? '', /伏笔02/)
  assert.match(order[1] ?? '', /伏笔03/)
  assert.match(order[2] ?? '', /伏笔01/)
})

test('同建议章按埋设章升序，排序稳定', () => {
  const ctx = ctxOf([foreshadow(9, 10), foreshadow(3, 10), foreshadow(6, 10)], 50)
  const order = ctx.p0.filter(i => i.kind === 'foreshadow').map(i => i.text)
  assert.match(order[0] ?? '', /伏笔03/)
  assert.match(order[1] ?? '', /伏笔06/)
  assert.match(order[2] ?? '', /伏笔09/)
})

test('已回收伏笔不参与召回', () => {
  const ctx = ctxOf([{ ...foreshadow(1, 5), paidAt: 8 }], 50)
  assert.equal(ctx.p0.filter(i => i.kind === 'foreshadow').length, 0)
  assert.equal(ctx.p1.filter(i => i.kind === 'foreshadow').length, 0)
})

test('未到期但近 20 章内埋的伏笔仍进 P1', () => {
  const ctx = ctxOf([foreshadow(45, 80)], 50)
  assert.equal(ctx.p0.filter(i => i.kind === 'foreshadow').length, 0)
  assert.equal(ctx.p1.filter(i => i.kind === 'foreshadow').length, 1)
})

test('截断后 P0 不会被伏笔撑爆（上限 20 条的量级）', () => {
  // 200 条全部已到期（建议回收章都 <= no），模拟「从不销账」的长书
  const list = Array.from({ length: 200 }, (_, i) => foreshadow(i + 1, (i % 50) + 1))
  const ctx = ctxOf(list)
  assert.ok(ctx.stats.p0Chars < 2500, `P0 实际 ${ctx.stats.p0Chars} 字`)
  assert.equal(ctx.stats.dueForeshadowsTotal, 200)
})

test('卷边界无法判定时不做任何隐藏', () => {
  assert.equal(volumeIndexOf(10, undefined), undefined)
  assert.equal(volumeIndexOf(10, [{ index: 1, summary: '第一卷' }]), undefined)
  assert.equal(volumeIndexOf(10, [
    { index: 1, summary: '本卷预计写到第 20 章' },
    { index: 2, summary: '本卷预计写到第 40 章' },
  ]), 1)
  assert.equal(volumeIndexOf(30, [
    { index: 1, summary: '本卷预计写到第 20 章' },
    { index: 2, summary: '本卷预计写到第 40 章' },
  ]), 2)
})
