import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DISPATCH_HANDLE_KEY,
  nlHandleKey,
  readChatHandle,
  withChatHandle,
  withoutChatHandle,
} from '../src/chat-handle.ts'

const g = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ ...extra })

test('读句柄：正常形状原样返回', () => {
  assert.deepEqual(
    readChatHandle(g({ [DISPATCH_HANDLE_KEY]: { sessionId: 's1', baseline: 3 } }), DISPATCH_HANDLE_KEY),
    { sessionId: 's1', baseline: 3 },
  )
})

test('读句柄：缺失 / 空串 sessionId / 形状不对一律当没有', () => {
  assert.equal(readChatHandle(g(), DISPATCH_HANDLE_KEY), undefined)
  assert.equal(readChatHandle(g({ [DISPATCH_HANDLE_KEY]: { sessionId: '  ', baseline: 0 } }), DISPATCH_HANDLE_KEY), undefined)
  assert.equal(readChatHandle(g({ [DISPATCH_HANDLE_KEY]: 'stale-string' }), DISPATCH_HANDLE_KEY), undefined)
  assert.equal(readChatHandle(g({ [DISPATCH_HANDLE_KEY]: null }), DISPATCH_HANDLE_KEY), undefined)
})

test('读句柄：baseline 非法回落 0，不整条丢弃', () => {
  assert.deepEqual(
    readChatHandle(g({ 'chat:nl:account': { sessionId: 's2', baseline: -1 } }), 'chat:nl:account'),
    { sessionId: 's2', baseline: 0 },
  )
})

test('nlHandleKey 按 kind 分开——三类解析互不串槽', () => {
  assert.equal(nlHandleKey('account'), 'chat:nl:account')
  assert.notEqual(nlHandleKey('account'), nlHandleKey('persona'))
})

test('写句柄不改入参，读到的是新值', () => {
  const base = g({ other: 1 })
  const next = withChatHandle(base, DISPATCH_HANDLE_KEY, { sessionId: 's3', baseline: 7 })
  assert.equal('chat:dispatch' in base, false) // 原对象没被动
  assert.deepEqual(next.other, 1)
  assert.deepEqual(readChatHandle(next, DISPATCH_HANDLE_KEY), { sessionId: 's3', baseline: 7 })
})

test('清句柄：键没了；本来就没有时原样返回', () => {
  const next = withoutChatHandle(withChatHandle(g(), 'chat:nl:review', { sessionId: 's4', baseline: 1 }), 'chat:nl:review')
  assert.equal(readChatHandle(next, 'chat:nl:review'), undefined)
  const untouched = g({ keep: true })
  assert.equal(withoutChatHandle(untouched, 'chat:nl:persona'), untouched)
})
