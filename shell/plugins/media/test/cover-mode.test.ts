import assert from 'node:assert/strict'
import { test } from 'node:test'
import { coverReadyFor } from '../src/cover-mode.ts'

/**
 * 锁住 2026-11-05 那次事故的判定规则：
 * 头条默认「三图」并且自己从正文图里凑了 3 张，封面其实早就就绪，
 * 旧实现却因为「程序上传失败」直接放弃整篇自动发布。
 */
test('三图模式：凑满 3 张才算就绪', () => {
  assert.equal(coverReadyFor('三图', 3), true)
  assert.equal(coverReadyFor('三图', 4), true)
  assert.equal(coverReadyFor('三图', 2), false)
  assert.equal(coverReadyFor('三图', 0), false)
})

test('单图模式：1 张即就绪', () => {
  assert.equal(coverReadyFor('单图', 1), true)
  assert.equal(coverReadyFor('单图', 0), false)
})

test('无封面模式永远不算就绪（宁可去传一次，也不发没封面的稿）', () => {
  assert.equal(coverReadyFor('无封面', 0), false)
  assert.equal(coverReadyFor('无封面', 3), false)
})

test('模式识别不出时按单图算：有图就认', () => {
  assert.equal(coverReadyFor('', 1), true)
  assert.equal(coverReadyFor('', 0), false)
})
