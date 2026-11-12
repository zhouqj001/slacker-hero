/**
 * 存储域版本矩阵单测。
 *
 * 守的是最贵的一次事故：`per-record` 布局会把版本不匹配的记录**静默丢弃**，
 * 而库里现存 900+ 条（章/设定/伏笔/日志）全是 v2。这里验证三件事：
 *   1. 当前矩阵自洽；
 *   2. 只改 version 不登记 → 立刻报错（插件起不来，好过悄悄清库）；
 *   3. 兼容列表由已发布版本自动推导 → 登记后不会漏掉旧版本。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  RELEASED_DOMAIN_VERSIONS,
  WRITER_COMPATIBLE_VERSIONS,
  WRITER_DOMAIN_VERSION,
  compatibleVersionsOf,
  versionMatrixError,
} from '../src/version.ts'

test('当前版本矩阵自洽', () => {
  assert.equal(versionMatrixError(), null)
  assert.equal(WRITER_DOMAIN_VERSION, 2)
  assert.ok(RELEASED_DOMAIN_VERSIONS.includes(WRITER_DOMAIN_VERSION))
  // v1 从未发布，所以兼容列表当前为空
  assert.deepEqual([...WRITER_COMPATIBLE_VERSIONS], [])
})

test('只升 version 不登记 → 报错（防止静默丢记录）', () => {
  const err = versionMatrixError(3, [2], compatibleVersionsOf(3, [2]))
  assert.ok(err, '应当报错')
  assert.match(err, /没有登记/)
})

test('登记了新版本但兼容列表漏掉旧版本 → 报错', () => {
  const err = versionMatrixError(3, [2, 3], [])
  assert.ok(err)
  assert.match(err, /未包含已发布的 v2/)
})

test('兼容列表自动包含全部已发布旧版本', () => {
  assert.deepEqual([...compatibleVersionsOf(3, [2, 3])], [2])
  assert.deepEqual([...compatibleVersionsOf(4, [2, 3, 4])], [2, 3])
  assert.deepEqual([...compatibleVersionsOf(2, [2])], [])
})

test('登记齐全后矩阵通过', () => {
  assert.equal(versionMatrixError(3, [2, 3], compatibleVersionsOf(3, [2, 3])), null)
})

test('非法兼容版本（>= version / 非整数 / 负数）被拒', () => {
  assert.match(versionMatrixError(3, [3], [3]) ?? '', /非法/)
  assert.match(versionMatrixError(3, [3], [1.5]) ?? '', /非法/)
  assert.match(versionMatrixError(3, [3], [-1]) ?? '', /非法/)
})

test('version 本身非正整数被拒', () => {
  assert.match(versionMatrixError(0, [2], []) ?? '', />=1 的整数/)
  assert.match(versionMatrixError(2.5, [2], []) ?? '', />=1 的整数/)
})
