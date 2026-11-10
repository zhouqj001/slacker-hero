import { test } from 'node:test'
import assert from 'node:assert/strict'
import { exportFileName, EXPORT_BASE_MAX } from '../src/export-name.ts'

test('普通名字原样保留扩展名', () => {
  assert.deepEqual(exportFileName('今日头条-对话-2026-11-10.md'), {
    base: '今日头条-对话-2026-11-10', ext: '.md',
  })
  assert.deepEqual(exportFileName('媒体操作记录-2026-11-10.csv'), {
    base: '媒体操作记录-2026-11-10', ext: '.csv',
  })
})

test('路径前缀一律丢掉（../ 不能把文件写到工作文件夹外面）', () => {
  assert.deepEqual(exportFileName('../../etc/passwd'), { base: 'passwd', ext: '.md' })
  assert.deepEqual(exportFileName('/abs/dir/a.md'), { base: 'a', ext: '.md' })
  assert.deepEqual(exportFileName('..\\..\\windows\\system32\\x.csv'), { base: 'x', ext: '.csv' })
})

test('白名单外的扩展名退回 .md（不给 .exe / .sh 落地机会）', () => {
  assert.deepEqual(exportFileName('run.sh'), { base: 'run', ext: '.md' })
  assert.deepEqual(exportFileName('a.exe'), { base: 'a', ext: '.md' })
  assert.deepEqual(exportFileName('noext'), { base: 'noext', ext: '.md' })
})

test('前导点被剥掉：.hidden / .. 不会变成隐藏文件或上级目录', () => {
  assert.deepEqual(exportFileName('..'), { base: 'export', ext: '.md' })
  assert.deepEqual(exportFileName('.hidden.md'), { base: 'hidden', ext: '.md' })
  assert.deepEqual(exportFileName('...'), { base: 'export', ext: '.md' })
})

test('非法字符换成空格并合并多余空格', () => {
  assert.deepEqual(exportFileName('a:b*c?d"e|f.md'), { base: 'a b c d e f', ext: '.md' })
  assert.deepEqual(exportFileName('  前后空白  .md'), { base: '前后空白', ext: '.md' })
})

test('空名兜底 export，超长截到上限', () => {
  assert.deepEqual(exportFileName(''), { base: 'export', ext: '.md' })
  assert.deepEqual(exportFileName('   '), { base: 'export', ext: '.md' })
  const long = 'x'.repeat(120)
  assert.equal(exportFileName(`${long}.md`).base.length, EXPORT_BASE_MAX)
})

test('大写扩展名归一成小写', () => {
  assert.deepEqual(exportFileName('A.CSV'), { base: 'A', ext: '.csv' })
})
