/**
 * writer 纯函数测试（Node 内置 test runner，直跑 .ts 源码，不引 vitest）。
 * 只测「改一处就会静默出错」的地方：
 *   - 改写 prompt 的硬约束与字数预算（少了约束 = 模型顺手改掉整段情节）
 *   - 改写输出清洗（清洗过头会吃掉正文，清洗不足会把「改写后：」写进稿子）
 *   - 卷边界判定（判错卷 = 设定该藏的没藏 / 不该藏的藏了）
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildRewritePrompts, parseRewriteText, rewriteWordBudget } from '../src/llm.ts'
import { volumeIndexOf } from '../src/context.ts'

test('字数预算是原文的 0.7–1.3 倍，短段落有 30 字下限', () => {
  assert.deepEqual(rewriteWordBudget(100), { min: 70, max: 130 })
  // 4 字的段落按 0.7 倍会算成 2 字，模型只会回一句废话
  const short = rewriteWordBudget(4)
  assert.equal(short.min, 21)
  assert.equal(short.max, 39)
})

test('改写 prompt 含全部硬约束，且不夹带整章生成的教义块', () => {
  const text = '他把刀收进鞘里，转身就走。雨顺着屋檐往下淌，砸在青石板上，碎成一片白雾。'
    + '巷口那盏灯还亮着，灯下空无一人，只有他自己的影子被拉得很长，一直拖到墙根底下才停住。'
  assert.equal(text.length, 78) // 断言里写的 55–101 字区间由此推出
  const prompt = buildRewritePrompts({
    text,
    instruction: '加强冲突',
    chapterNo: 7,
    beatText: '主角第一次动手',
    before: '雨还没停。',
    after: '巷子尽头有人喊他。',
    settings: [{ kind: 'character', name: '陈九', summary: '落魄刀客' }],
  })
  // 只改这一段 / 保住专名 / 不换视角 / 不提前收束 / 字数区间 / 不输出元话语
  for (const must of ['只改这一段', '不得新增原作没有的人物', '叙述人称', '不要提前收束本章', '55–101 字', '「改写后：」']) {
    assert.ok(prompt.includes(must), `缺少硬约束：${must}`)
  }
  assert.ok(prompt.includes('【改写要求】加强冲突'))
  assert.ok(prompt.includes('陈九（character）：落魄刀客'))
  assert.ok(prompt.includes('…雨还没停。'), '前文锚点应带省略号前缀，避免模型当成待改写正文')
  assert.ok(prompt.includes('巷子尽头有人喊他。…'))
  // 教义块会诱导模型另起炉灶重写整段，改写场景必须没有它
  assert.ok(!prompt.includes('写作教义'), '改写 prompt 不应包含整章写作教义')
})

test('改写输出清洗：剥围栏/前缀/ASCII 引号，但保留中文对白引号', () => {
  assert.equal(parseRewriteText('  他走了。  '), '他走了。')
  assert.equal(parseRewriteText('```\n他走了。\n```'), '他走了。')
  assert.equal(parseRewriteText('```text\n他走了。\n```'), '他走了。')
  assert.equal(parseRewriteText('改写后：他走了。'), '他走了。')
  assert.equal(parseRewriteText('改写如下:他走了。'), '他走了。')
  assert.equal(parseRewriteText('"他走了。"'), '他走了。')
  // 整段是一句对白时，「」是正文的一部分，剥掉就把对白符号吃了
  assert.equal(parseRewriteText('「我不会去的。」'), '「我不会去的。」')
  assert.equal(parseRewriteText('   '), '')
})

test('卷边界：按「本卷预计写到第 X 章」切分，缺任一卷就放弃判定', () => {
  const volumes = [
    { index: 1, summary: '第一卷：入门。本卷预计写到第 30 章' },
    { index: 2, summary: '第二卷：入局。本卷预计写到第 70 章' },
  ]
  assert.equal(volumeIndexOf(1, volumes), 1)
  assert.equal(volumeIndexOf(30, volumes), 1)
  assert.equal(volumeIndexOf(31, volumes), 2)
  assert.equal(volumeIndexOf(70, volumes), 2)
  // 续排写超了规划：算最后一卷，不能返回 undefined 让隐藏失效
  assert.equal(volumeIndexOf(95, volumes), 2)

  // 第二卷没写边界 → 整条链路放弃判定（宁可不隐藏，也不按错的边界隐藏）
  const partial = [
    { index: 1, summary: '第一卷。本卷预计写到第 30 章' },
    { index: 2, summary: '第二卷：入局。' },
  ]
  assert.equal(volumeIndexOf(40, partial), undefined)
  // 边界非单调递增（卷纲写乱了）同样放弃
  assert.equal(volumeIndexOf(40, [
    { index: 1, summary: '写到第 50 章' },
    { index: 2, summary: '写到第 40 章' },
  ]), undefined)
  assert.equal(volumeIndexOf(1, []), undefined)
  assert.equal(volumeIndexOf(1, undefined), undefined)
  // 摘要里顺带提到的别的章号不能当边界（只认「写到/截至」）
  assert.equal(volumeIndexOf(1, [{ index: 1, summary: '承接第 20 章的追杀。' }]), undefined)
})
