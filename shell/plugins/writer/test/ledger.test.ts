import assert from 'node:assert/strict'
import test from 'node:test'
import { pickOpenForeshadows, rankOpenForeshadow } from '../src/ledger.ts'

const mk = (id: string, plantedAt: number, suggestPayoffAt?: number, paidAt?: number) => ({
  id,
  desc: `伏笔${id}`,
  plantedAt,
  createdAt: plantedAt,
  ...(suggestPayoffAt != null ? { suggestPayoffAt } : {}),
  ...(paidAt != null ? { paidAt } : {}),
})

test('优先级：本章已销 > 已到期 > 近 30 章 > 陈年', () => {
  const no = 50
  assert.equal(rankOpenForeshadow(mk('a', 1, 5, 50), no), 0)
  assert.equal(rankOpenForeshadow(mk('b', 1, 20), no), 1)
  assert.equal(rankOpenForeshadow(mk('c', 30), no), 2)
  assert.equal(rankOpenForeshadow(mk('d', 1), no), 3)
})

test('本章已销账的条目一定排在最前（否则重定稿会丢账）', () => {
  const list = [mk('old', 1, 3), mk('paid', 2, 3, 50), mk('due', 3, 4)]
  const picked = pickOpenForeshadows(list, 50, 10)
  assert.equal(picked[0]?.id, 'paid')
})

test('同优先级按建议回收章升序 → 埋设章升序', () => {
  const list = [mk('x', 9, 40), mk('y', 3, 20), mk('z', 5, 20)]
  const picked = pickOpenForeshadows(list, 50, 10)
  assert.deepEqual(picked.map(f => f.id), ['y', 'z', 'x'])
})

test('超过上限时截断，但保留最高优先级', () => {
  const list = [
    ...Array.from({ length: 50 }, (_, i) => mk(`d${i}`, i + 1, i + 1)),
    mk('paid', 1, 1, 50),
  ]
  const picked = pickOpenForeshadows(list, 50, 40)
  assert.equal(picked.length, 40)
  assert.equal(picked[0]?.id, 'paid')
})

test('不修改入参数组（纯函数）', () => {
  const list = [mk('b', 2, 9), mk('a', 1, 5)]
  pickOpenForeshadows(list, 50, 10)
  assert.deepEqual(list.map(f => f.id), ['b', 'a'])
})

test('max 为 0 时返回空', () => {
  assert.deepEqual(pickOpenForeshadows([mk('a', 1, 1)], 50, 0), [])
})
