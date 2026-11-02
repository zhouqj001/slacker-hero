/**
 * 计划能否执行的判定单测。
 *
 * 曾经的线上症状：内容库点「现在发」毫无反应 —— 因为上一次执行停在 `awaiting-manual`，
 * 计划被落成 `degraded`，而这里只放行 `approved`，于是请求到后端就被 409 挡掉，
 * 前端又只把错误写成页头一行 11px 灰字。人看到的就是「按钮是死的」。
 *
 * 锁住三件事：
 *   1. 调度器（force=false）只发 approved —— 否则降级计划会被每轮轮询反复重发；
 *   2. 人点「现在发」（force=true）能重跑 degraded / failed / publishing；
 *   3. published 永远不能重跑，force 也不行（runPlanCore 不幂等，重跑 = 重复发文）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { gatePlanRun } from '../src/plan-policy.ts'

test('调度器：只有 approved 能跑，降级/失败/待排一律不动', () => {
  assert.equal(gatePlanRun('approved', false).ok, true)
  for (const state of ['degraded', 'failed', 'publishing', 'planned', 'pending-review']) {
    const gate = gatePlanRun(state, false)
    assert.equal(gate.ok, false, `${state} 不该被调度器自动执行`)
    assert.equal(gate.code, 'PLAN_NOT_APPROVED')
  }
})

test('人点「现在发」：能重跑失败、降级、卡住的计划', () => {
  for (const state of ['approved', 'degraded', 'failed', 'publishing']) {
    assert.equal(gatePlanRun(state, true).ok, true, `${state} 应允许人工重跑`)
  }
})

test('人点「现在发」也不能越过的两种状态：还没选文章 / 文章没过审', () => {
  // planned = 待排槽（articleId 为空），pending-review = 文章还没审批。
  // 这两种的正确动作是补文章、去审批，不是硬跑。
  for (const state of ['planned', 'pending-review']) {
    assert.equal(gatePlanRun(state, true).ok, false, `${state} 不该被人工强行发布`)
  }
})

test('published 是硬闸：force 也拦，避免重复发文', () => {
  for (const force of [false, true]) {
    const gate = gatePlanRun('published', force)
    assert.equal(gate.ok, false)
    assert.equal(gate.code, 'PLAN_ALREADY_PUBLISHED', '错误码要能区分「已发过」和「还没过审」')
  }
})
