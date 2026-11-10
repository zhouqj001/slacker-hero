import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  pickButton,
  normLabel,
  neverClickRelease,
  RELEASE_LABELS,
  RELEASE_CONFIRM_LABELS,
  type ButtonCand,
} from '../src/platforms/ui-pick.ts'

/**
 * 候选清单直接抄自 2026-11-07 那次失败的落盘诊断
 * （`.dsh-dev/shell-home/media/cover-diag/*-release.html` 的「可见按钮」段）。
 * 当时 `textContent` 全命中，点击侧却报「没找到」——这组用例锁住「不会再找不到」。
 */
const REAL_TOOLBAR: ButtonCand[] = [
  ...Array.from({ length: 17 }, (_, i) => ({ key: `blank${i}`, label: '', top: 120, height: 28, disabled: false })),
  { key: 'collect', label: '添加至合集', top: 706, height: 32, disabled: false },
  { key: 'preview', label: '预览', top: 706, height: 32, disabled: false },
  { key: 'timer', label: '定时发布', top: 706, height: 32, disabled: false },
  { key: 'release', label: '预览并发布', top: 706, height: 32, disabled: false },
]

test('真实工具栏：挑中「预览并发布」，绝不挑「预览」或「定时发布」', () => {
  const hit = pickButton(REAL_TOOLBAR, { want: RELEASE_LABELS, viewportHeight: 940 })
  assert.equal(hit?.key, 'release')
  assert.equal(hit?.label, '预览并发布')
})

test('「定时发布」永远点不得：排到未来等于这篇没发', () => {
  const only = REAL_TOOLBAR.filter(c => c.label === '定时发布')
  const hit = pickButton(only, { want: RELEASE_LABELS, viewportHeight: 940 })
  assert.equal(hit, null)
  // 即使有人把「定时发布」错写进 want，reject 也得拦住
  const bad = pickButton(only, { want: ['定时发布'], viewportHeight: 940, reject: neverClickRelease })
  assert.equal(bad, null)
})

test('归一化吃掉换行与全角空格：按钮里嵌 span 换行也能认', () => {
  const cands: ButtonCand[] = [
    { key: 'a', label: '\n  预览\n  并发布 \u3000', top: 700, height: 30, disabled: false },
  ]
  assert.equal(normLabel(cands[0]!.label), '预览并发布')
  assert.equal(pickButton(cands, { want: RELEASE_LABELS, viewportHeight: 940 })?.key, 'a')
})

test('不可见与 disabled 的候选直接跳过', () => {
  const cands: ButtonCand[] = [
    { key: 'hidden', label: '预览并发布', top: 700, height: 0, disabled: false },
    { key: 'off', label: '预览并发布', top: 700, height: 32, disabled: true },
  ]
  assert.equal(pickButton(cands, { want: RELEASE_LABELS, viewportHeight: 940 }), null)
})

test('同文案多个时取最靠下的那个（工具栏在 DOM 末尾）', () => {
  const cands: ButtonCand[] = [
    { key: 'top', label: '预览并发布', top: 120, height: 32, disabled: false },
    { key: 'bottom', label: '预览并发布', top: 706, height: 32, disabled: false },
  ]
  assert.equal(pickButton(cands, { want: RELEASE_LABELS, viewportHeight: 940 })?.key, 'bottom')
})

test('zone=bottom 时不吃页面上半部分的同文案节点', () => {
  const cands: ButtonCand[] = [
    { key: 'top', label: '预览并发布', top: 120, height: 32, disabled: false },
  ]
  assert.equal(pickButton(cands, { want: RELEASE_LABELS, viewportHeight: 940, zone: 'bottom' }), null)
})

test('包含匹配默认关闭：多一个字就可能点到别的东西', () => {
  const cands: ButtonCand[] = [
    { key: 'x', label: '预览并发布（草稿）', top: 706, height: 32, disabled: false },
  ]
  assert.equal(pickButton(cands, { want: RELEASE_LABELS, viewportHeight: 940 }), null)
  assert.equal(
    pickButton(cands, { want: RELEASE_LABELS, viewportHeight: 940, allowContains: true })?.key,
    'x',
  )
})

test('二次确认：只认四个确切文案，且不碰「预览」', () => {
  const cands: ButtonCand[] = [
    { key: 'p', label: '预览', top: 400, height: 32, disabled: false },
    { key: 'c', label: '确认发布', top: 420, height: 32, disabled: false },
  ]
  const hit = pickButton(cands, {
    want: RELEASE_CONFIRM_LABELS,
    viewportHeight: 940,
    reject: neverClickRelease,
  })
  assert.equal(hit?.key, 'c')
  assert.equal(RELEASE_CONFIRM_LABELS.includes('预览'), false)
})

test('空标签一律不算候选（头条工具栏前 17 个是纯图标按钮）', () => {
  const cands: ButtonCand[] = [{ key: 'x', label: '   ', top: 706, height: 32, disabled: false }]
  assert.equal(pickButton(cands, { want: RELEASE_LABELS, viewportHeight: 940 }), null)
})
