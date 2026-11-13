import assert from 'node:assert/strict'
import test from 'node:test'
import { buildFinalizePrompts, parseFinalizeExtract } from '../src/llm.ts'

const base = {
  summary: '本章摘要',
  characterStateChanges: [],
  knowledgeUpdates: [],
  newSettings: [],
  newForeshadows: [],
  timeline: [],
}

test('解析已回收伏笔编号：只收正整数并去重', () => {
  const out = parseFinalizeExtract(JSON.stringify({ ...base, paidForeshadows: [3, 3, '7', 0, -1, 2.5, null] }))
  assert.ok(out)
  assert.deepEqual(out.paidForeshadowNos, [3, 7])
})

test('缺 paidForeshadows 时为空数组（旧模型输出兼容）', () => {
  const out = parseFinalizeExtract(JSON.stringify(base))
  assert.ok(out)
  assert.deepEqual(out.paidForeshadowNos, [])
})

test('summary 缺失仍然整条失败（fail-closed 不变）', () => {
  assert.equal(parseFinalizeExtract(JSON.stringify({ ...base, summary: '  ', paidForeshadows: [1] })), null)
  assert.equal(parseFinalizeExtract('不是 JSON'), null)
})

test('prompt 带上待回收伏笔清单，并明确只认编号', () => {
  const prompt = buildFinalizePrompts({
    chapterNo: 12,
    chapterTitle: '试探',
    content: '正文',
    knownSettings: ['陈让'],
    openForeshadows: [
      { no: 1, desc: '半张嗓子当票', plantedAt: 1 },
      { no: 2, desc: '灶书新字', plantedAt: 9 },
    ],
  })
  assert.match(prompt, /\[1\] 第 1 章埋下：半张嗓子当票/)
  assert.match(prompt, /\[2\] 第 9 章埋下：灶书新字/)
  assert.match(prompt, /paidForeshadows/)
  assert.match(prompt, /只能填【待回收伏笔清单】里的编号/)
})

test('没有待回收伏笔时不出现清单标题', () => {
  const prompt = buildFinalizePrompts({
    chapterNo: 1,
    chapterTitle: '开篇',
    content: '正文',
    knownSettings: [],
  })
  // 规则里会提到这个清单名，所以断言的是「真的附了清单」才有的标题行
  assert.doesNotMatch(prompt, /\n【待回收伏笔清单】\n/)
  assert.doesNotMatch(prompt, /\[1\] 第 \d+ 章埋下/)
})
