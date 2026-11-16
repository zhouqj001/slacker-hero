import assert from 'node:assert/strict'
import test from 'node:test'
import { preservedAccountState } from '../src/account-state.ts'
import type { Account } from '../src/platforms/types.ts'

const base: Account = {
  id: 'acc_1',
  platform: 'wechat',
  displayName: '爱分享工坊',
  status: 'active',
  dailyLimit: 3,
  lastLoginCheckAt: null,
  createdAt: 1,
}

test('新账号没有既有记录：不带任何服务端状态', () => {
  assert.deepEqual(preservedAccountState(undefined), {})
})

test('重存账号必须带走 talkChat（问诊句柄）—— 漏掉它就会重复开 dsh 会话', () => {
  const existing: Account = {
    ...base,
    planChat: { sessionId: 'session-plan', baseline: 17 },
    talkChat: { sessionId: 'session-talk', baseline: 7 },
  }
  const kept = preservedAccountState(existing)
  assert.deepEqual(kept.talkChat, { sessionId: 'session-talk', baseline: 7 })
  assert.deepEqual(kept.planChat, { sessionId: 'session-plan', baseline: 17 })
})

test('采集到的账号概况同样保留', () => {
  const existing: Account = {
    ...base,
    profile: { capturedAt: 99, fansTotal: 1200 },
  }
  assert.deepEqual(preservedAccountState(existing).profile, existing.profile)
})

test('没有的字段不凭空造 undefined 键（否则 schema 可选字段会被写成显式缺省）', () => {
  const kept = preservedAccountState({ ...base })
  assert.deepEqual(Object.keys(kept), [])
})
