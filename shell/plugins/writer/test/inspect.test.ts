/**
 * 全书体检纯逻辑单测：长章分段、分段结果去重、落库瘦身。
 * 这些逻辑决定「体检是否漏检/重复报」，不依赖 dsh 运行时，可独立验证。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  INSPECT_MAX_CHAPTERS,
  INSPECT_MAX_STALE_FORESHADOWS,
  INSPECT_SEGMENT_CHARS,
  INSPECT_SEGMENT_OVERLAP,
  compactInspectReport,
  hashText,
  inspectStaleness,
  limitInspectReport,
  mergeInspectIssues,
  outlineSignature,
  pickStaleForeshadows,
  splitInspectSegments,
  type InspectReportRec,
} from '../src/inspect.ts'
import type { InspectIssue } from '../src/llm.ts'

/** 造一段带换行的正文（模拟网文段落）。 */
function paragraph(len: number, seed: string): string {
  return `${seed}${'啊'.repeat(Math.max(0, len - seed.length))}`
}

test('短章不分段：原样返回一段', () => {
  const text = '第一段正文。\n第二段正文。'
  const segs = splitInspectSegments(text)
  assert.equal(segs.length, 1)
  assert.equal(segs[0], text)
})

test('长章按段落分段：每段不超上限（含重叠），段间有重叠', () => {
  const paras = Array.from({ length: 30 }, (_, i) => paragraph(1000, `第${i}段`))
  const text = paras.join('\n')
  assert.ok(text.length > INSPECT_SEGMENT_CHARS)
  const segs = splitInspectSegments(text)
  assert.ok(segs.length >= 2, `应至少分成 2 段，实际 ${segs.length}`)
  for (const seg of segs) {
    assert.ok(seg.length <= INSPECT_SEGMENT_CHARS + INSPECT_SEGMENT_OVERLAP + 1, `段长超限：${seg.length}`)
  }
  // 第二段开头 = 第一段末尾重叠区（保证跨段边界可见）
  const tail = segs[0].slice(-INSPECT_SEGMENT_OVERLAP)
  assert.ok(segs[1].startsWith(tail), '第二段未带上一段尾部重叠')
})

test('超长单段硬切：不产生超过上限的段', () => {
  const text = paragraph(INSPECT_SEGMENT_CHARS * 2 + 500, '开头')
  const segs = splitInspectSegments(text)
  assert.ok(segs.length >= 3)
  for (const seg of segs) {
    assert.ok(seg.length <= INSPECT_SEGMENT_CHARS + INSPECT_SEGMENT_OVERLAP + 1)
  }
})

test('分段结果去重：同类型同描述合并，保留更严重一档并补 evidence', () => {
  const list: InspectIssue[] = [
    { severity: 'low', type: 'CHARACTER', message: '张三的称谓前后不一致' },
    { severity: 'high', type: 'CHARACTER', message: '张三的称谓前后 不一致' },
    { severity: 'mid', type: 'CHARACTER', message: '张三的称谓前后不一致', evidence: '张三哥' },
    { severity: 'mid', type: 'TIMELINE', message: '张三的称谓前后不一致' },
  ]
  const merged = mergeInspectIssues(list)
  assert.equal(merged.length, 2)
  const character = merged.find(it => it.type === 'CHARACTER')
  assert.ok(character)
  assert.equal(character.severity, 'high')
  assert.equal(character.evidence, '张三哥')
})

test('落库瘦身：只保留有问题的章与失败章', () => {
  const rec: InspectReportRec = {
    bookId: 'b1',
    ts: 1,
    from: 1,
    to: 3,
    bookChapters: 3,
    total: 3,
    inspected: 3,
    failed: 1,
    issueCount: 1,
    aborted: false,
    elapsedMs: 1000,
    skipped: { notFinal: 0, empty: 0, noBeat: 0 },
    chapters: [
      { no: 1, ok: true, ms: 10, words: 2000, segments: 1, attempts: 0, issues: [] },
      { no: 2, ok: true, ms: 10, words: 2000, segments: 1, attempts: 0, issues: [{ severity: 'high', type: 'TIMELINE', message: '昼夜颠倒' }] },
      { no: 3, ok: false, failureZh: '模型超时', ms: 10, words: 2000, segments: 1, attempts: 1, issues: [] },
    ],
    staleForeshadows: [],
  }
  const compact = compactInspectReport(rec)
  assert.deepEqual(compact.chapters.map(c => c.no), [2, 3])
  assert.equal(compact.inspected, 3)
  assert.equal(compact.issueCount, 1)
})

/** 造一份报告；chapters 由调用方给（默认空）。 */
function reportOf(chapters: InspectReportRec['chapters'], extra: Partial<InspectReportRec> = {}): InspectReportRec {
  return {
    bookId: 'b1',
    ts: 1,
    from: 1,
    to: 100,
    bookChapters: 100,
    total: 100,
    inspected: chapters.length,
    failed: chapters.filter(c => !c.ok).length,
    issueCount: chapters.reduce((n, c) => n + c.issues.length, 0),
    aborted: false,
    elapsedMs: 1000,
    skipped: { notFinal: 0, empty: 0, noBeat: 0 },
    chapters,
    staleForeshadows: [],
    ...extra,
  }
}

test('正文指纹：同文同指纹，改一个字就变，长度不同也变', () => {
  const a = '张三推开门，屋里没有人。'
  assert.equal(hashText(a), hashText(a))
  assert.notEqual(hashText(a), hashText(`${a}。`))
  assert.notEqual(hashText(a), hashText('张三推开门，屋里没有人！'))
})

test('大纲指纹：章数/定稿数/目标字数任一变化都要变', () => {
  const base = outlineSignature({ bookChapters: 100, finalized: 40, chapterWords: 2000 })
  assert.equal(base, outlineSignature({ bookChapters: 100, finalized: 40, chapterWords: 2000 }))
  assert.notEqual(base, outlineSignature({ bookChapters: 101, finalized: 40, chapterWords: 2000 }))
  assert.notEqual(base, outlineSignature({ bookChapters: 100, finalized: 41, chapterWords: 2000 }))
  assert.notEqual(base, outlineSignature({ bookChapters: 100, finalized: 40, chapterWords: 1800 }))
})

test('过期判定：正文改过记 changed，正文被删记 missing，大纲变动单独标记', () => {
  const rec = reportOf([
    { no: 2, ok: true, ms: 1, words: 100, segments: 1, attempts: 0, contentHash: hashText('旧正文二'), issues: [] },
    { no: 5, ok: true, ms: 1, words: 100, segments: 1, attempts: 0, contentHash: hashText('旧正文五'), issues: [] },
    { no: 9, ok: false, failureZh: '超时', ms: 1, words: 100, segments: 1, attempts: 1, contentHash: hashText('旧正文九'), issues: [] },
    { no: 12, ok: true, ms: 1, words: 100, segments: 1, attempts: 0, contentHash: hashText('旧正文十二'), issues: [] },
  ], { outlineSig: '100/40/2000' })

  const hashes = new Map<number, string>([
    [2, hashText('旧正文二')],      // 没改
    [5, hashText('新正文五')],      // 改过
    [9, hashText('旧正文九')],      // 没改（失败章也要能比）
  ])
  const stale = inspectStaleness(rec, { outlineSig: '100/41/2000', hashes })
  assert.deepEqual(stale.changed, [5])
  assert.deepEqual(stale.missing, [12])
  assert.equal(stale.outlineChanged, true)

  const fresh = inspectStaleness(rec, { outlineSig: '100/40/2000', hashes: new Map([...hashes, [12, hashText('旧正文十二')]]) })
  assert.equal(fresh.outlineChanged, false)
  assert.ok(fresh.changed.length === 1 && fresh.missing.length === 0)
})

test('过期判定：原本没问题的章被改也能发现（靠全量指纹而非章节明细）', () => {
  // chapters 里没有第 7 章（当时干净），但 chapterHashes 记录了它
  const rec = reportOf([], {
    outlineSig: '100/40/2000',
    chapterHashes: [{ no: 7, h: hashText('原来的第七章') }, { no: 8, h: hashText('原来的第八章') }],
  })
  const stale = inspectStaleness(rec, {
    outlineSig: '100/40/2000',
    hashes: new Map([[7, hashText('改过的第七章')], [8, hashText('原来的第八章')]]),
  })
  assert.deepEqual(stale.changed, [7])
  assert.deepEqual(stale.missing, [])
  assert.equal(stale.outlineChanged, false)
})

test('体积兜底：小报告原样返回，不误标 trimmed', () => {
  const rec = reportOf([{ no: 2, ok: true, ms: 1, words: 100, segments: 1, attempts: 0, issues: [{ severity: 'high', type: 'TIMELINE', message: '白天变黑夜', evidence: '天已经黑了' }] }])
  const out = limitInspectReport(rec)
  assert.equal(out.trimmed, undefined)
  assert.equal(out.chapters[0].issues[0].evidence, '天已经黑了')
})

test('体积兜底：超上限先丢原文摘录，统计字段保持全量', () => {
  const issues = Array.from({ length: 30 }, (_, i) => ({
    severity: 'mid' as const,
    type: 'CONTINUITY' as const,
    message: `第 ${i} 条问题描述：人物称谓与设定不符，需要核对`,
    evidence: '这是一段六十字以内的原文摘录用于核对'.repeat(2),
  }))
  const chapters = Array.from({ length: 60 }, (_, i) => ({
    no: i + 1, ok: true, ms: 1, words: 2000, segments: 1, attempts: 0, issues: issues.map(it => ({ ...it })),
  }))
  const rec = reportOf(chapters)
  const out = limitInspectReport(rec, 120_000)
  assert.ok(out.trimmed, '应标记 trimmed')
  assert.equal(out.inspected, rec.inspected)
  assert.equal(out.issueCount, rec.issueCount)
  assert.ok(out.chapters.length <= INSPECT_MAX_CHAPTERS)
  assert.ok(out.chapters.every(c => c.issues.every(it => it.evidence === undefined)), '摘录应最先被丢弃')
})

test('体积兜底：章数超限时保留失败章与问题多的章，并记录省略数量', () => {
  const chapters = Array.from({ length: INSPECT_MAX_CHAPTERS + 20 }, (_, i) => ({
    no: i + 1,
    ok: i !== 5,
    ms: 1,
    words: 2000,
    segments: 1,
    attempts: 0,
    issues: i % 3 === 0 ? [{ severity: 'high' as const, type: 'TIMELINE' as const, message: '时间线冲突' }] : [],
  }))
  const rec = reportOf(chapters)
  const out = limitInspectReport(rec, 60_000)
  assert.equal(out.chapters.length, INSPECT_MAX_CHAPTERS)
  assert.ok(out.chapters.some(c => c.no === 6), '失败章必须保留')
  assert.equal(out.trimmed, 'chapters')
  assert.equal(out.droppedChapters, 20)
})

test('体积兜底：极端上限下退化为纯统计，不抛错', () => {
  const chapters = Array.from({ length: 300 }, (_, i) => ({
    no: i + 1, ok: true, ms: 1, words: 2000, segments: 1, attempts: 0,
    issues: [{ severity: 'low' as const, type: 'STYLE' as const, message: '文风偏书面' }],
  }))
  const rec = reportOf(chapters)
  const out = limitInspectReport(rec, 200)
  assert.equal(out.trimmed, 'all')
  assert.deepEqual(out.chapters, [])
  assert.equal(out.issueCount, 300)
  assert.equal(out.inspected, 300)
})

test('逾期伏笔：按建议回收章升序，同章按埋设章，无建议章的排最后', () => {
  const { kept, total } = pickStaleForeshadows([
    { desc: 'C', plantedAt: 5, suggestPayoffAt: 40 },
    { desc: 'A', plantedAt: 30, suggestPayoffAt: 12 },
    { desc: 'D', plantedAt: 2 },
    { desc: 'B', plantedAt: 8, suggestPayoffAt: 12 },
    { desc: 'E', plantedAt: 20 },
  ])
  assert.equal(total, 5)
  // 建议 12 的两条按埋设章：B(8) 在 A(30) 前；无建议的按埋设章垫后
  assert.deepEqual(kept.map(f => f.desc), ['B', 'A', 'C', 'D', 'E'])
})

test('逾期伏笔：超上限只留前 N 条，total 仍是全量', () => {
  const list = Array.from({ length: 47 }, (_, i) => ({
    desc: 'f' + String(i).padStart(2, '0'),
    plantedAt: i + 1,
    suggestPayoffAt: 100 - i,
  }))
  const { kept, total } = pickStaleForeshadows(list)
  assert.equal(total, 47)
  assert.equal(kept.length, INSPECT_MAX_STALE_FORESHADOWS)
  // 逾期最久的（suggestPayoffAt 最小）排最前
  assert.equal(kept[0]?.desc, 'f46')
})

test('逾期伏笔：纯函数，不改入参顺序', () => {
  const list = [
    { desc: 'X', plantedAt: 1, suggestPayoffAt: 9 },
    { desc: 'Y', plantedAt: 2, suggestPayoffAt: 3 },
  ]
  pickStaleForeshadows(list)
  assert.deepEqual(list.map(f => f.desc), ['X', 'Y'])
})

test('落库瘦身：逾期伏笔总数保留，明细收窄到上限', () => {
  const empty = limitInspectReport(reportOf([]), 400_000)
  assert.equal(empty.staleForeshadows.length, 0, '空列表不该凭空长出伏笔')

  const list = Array.from({ length: 256 }, (_, i) => ({
    desc: 'f' + i,
    plantedAt: i + 1,
    suggestPayoffAt: 200 - i,
  }))
  const out = limitInspectReport({ ...reportOf([]), staleForeshadows: list }, 400_000)
  assert.equal(out.staleForeshadowTotal, 256)
  assert.equal(out.staleForeshadows.length, INSPECT_MAX_STALE_FORESHADOWS)
})
