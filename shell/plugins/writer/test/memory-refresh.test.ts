/**
 * 记忆复核结果解析单测。
 *
 * 这条链路的风险不在 prompt，而在**解析的 fail-closed**：模型答歪了要能识别成
 * 「没答上来」，而不是被当成「内容没变」——否则调用方会清掉 stale 标记，
 * 作者以为核过了，实际什么都没核。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildMemoryRefreshPrompts, parseMemoryRefreshResult } from '../src/llm.ts'

test('updated：带摘要与摘录，字段齐全', () => {
  const r = parseMemoryRefreshResult(JSON.stringify({
    state: 'updated',
    summary: '张三右手断了三根指头，不再使剑',
    quote: '他只剩两个指头能捏住筷子',
    note: '新正文改成重伤未愈',
  }))
  assert.equal(r.parsed, true)
  assert.equal(r.state, 'updated')
  assert.equal(r.summary, '张三右手断了三根指头，不再使剑')
  assert.equal(r.quote, '他只剩两个指头能捏住筷子')
  assert.equal(r.note, '新正文改成重伤未愈')
})

test('same / absent：解析成功但不带内容', () => {
  const same = parseMemoryRefreshResult('{"state":"same","note":"情节没变"}')
  assert.equal(same.parsed, true)
  assert.equal(same.state, 'same')
  assert.equal(same.summary, undefined)

  const absent = parseMemoryRefreshResult('{"state":"absent","note":"这段整段被删"}')
  assert.equal(absent.parsed, true)
  assert.equal(absent.state, 'absent')
})

test('模型答歪了（无 JSON / state 非法）→ parsed:false，调用方据此不清标记', () => {
  assert.equal(parseMemoryRefreshResult('我觉得这条设定没变').parsed, false)
  assert.equal(parseMemoryRefreshResult('{"state":"delete"}').parsed, false)
  assert.equal(parseMemoryRefreshResult('{"summary":"改了但没说状态"}').parsed, false)
  assert.equal(parseMemoryRefreshResult('').parsed, false)
})

test('超长内容按上限截断，不让一段摘要撑爆报告', () => {
  const r = parseMemoryRefreshResult(JSON.stringify({
    state: 'updated',
    summary: '甲'.repeat(500),
    quote: '乙'.repeat(200),
    note: '丙'.repeat(200),
  }))
  assert.ok((r.summary ?? '').length <= 300)
  assert.ok((r.quote ?? '').length <= 120)
  assert.ok((r.note ?? '').length <= 80)
})

test('prompt 带上旧记录与出处正文，并明确禁止编造', () => {
  const p = buildMemoryRefreshPrompts({
    kind: 'foreshadow',
    name: '断指',
    oldSummary: '张三断了两根指头',
    oldQuote: '两根手指没了',
    chapterNo: 12,
    chapterTitle: '渡口',
    content: '他只剩两个指头能捏住筷子。',
  })
  assert.match(p, /断指/)
  assert.match(p, /张三断了两根指头/)
  assert.match(p, /两根手指没了/)
  assert.match(p, /第 12 章 渡口/)
  assert.match(p, /他只剩两个指头能捏住筷子/)
  assert.match(p, /不要用常识补全/)
  assert.match(p, /same\|updated\|absent/)
})
