/**
 * 发布档位判定单测 —— 这个判定曾经错得很隐蔽：
 *
 * 旧实现是 `adapter.autoPublish === true`，而 `autoPublish` 是**可选**字段。
 * 头条（唯一能自己点发布的平台）和微信都没声明它 → undefined → 判成「不支持自动发布」，
 * 于是账号页对着最能自动的平台写「自动发布未接入，发布需人工确认」；反过来知乎/小红书
 * 声明了 true，账号页不提示，可它们 100% 停在「待你点发布」。整个提示是反的。
 *
 * 现在改成必填枚举 + 有效值计算，这里锁住两件事：
 *   1. `semi` 平台**不会**因为开了全自动开关就变成 `full`（否则 UI 又会说能全自动）
 *   2. `full` 只在开关打开时才是 `full`，关着必须回落成 `semi`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { effectivePublishMode } from '../src/platforms/publish-mode.ts'

test('draft 档：开关怎么拨都只出草稿包', () => {
  assert.equal(effectivePublishMode('draft', false), 'draft')
  assert.equal(effectivePublishMode('draft', true), 'draft')
})

test('semi 档：开了全自动开关也不假装能自动发', () => {
  // 知乎/小红书/微信属于这一档。平台侧没有代点发布的路径，
  // 开关对它们无效——若这里返回 full，账号页就会对用户撒谎。
  assert.equal(effectivePublishMode('semi', false), 'semi')
  assert.equal(effectivePublishMode('semi', true), 'semi')
})

test('full 档：开关关着必须回落 semi，开着才是 full', () => {
  // 头条是唯一的 full。默认半自动是刻意的：点错「预览并发布」就是真发出去了。
  assert.equal(effectivePublishMode('full', false), 'semi')
  assert.equal(effectivePublishMode('full', true), 'full')
})
