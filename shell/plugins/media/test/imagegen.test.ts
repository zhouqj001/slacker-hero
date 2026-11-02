/**
 * imagegen 纯函数单测 —— 用 Node 内置 test runner 直接跑 .ts 源码，
 * 不引入 vitest/jest：`imagegen.ts` 只有 type-only import，运行期零依赖，
 * `node --experimental-strip-types --test` 就能加载。
 *
 * 这里锁的是「改方言时最容易漏」的三件事：
 *   1. 新增 ImageProtocol 成员却忘了加进 IMAGE_PROTOCOLS（曾导致渠道存进去被静默丢弃）
 *   2. pickModelId 的优先级语义（置顶按钮就是靠它切价位档）
 *   3. channelReady 对匿名方言（pollinations）的豁免
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  IMAGE_PROTOCOLS,
  adapterForProtocol,
  channelReady,
  dashscopeNativeBase,
  normalizeProtocol,
  pickModelId,
  type ImageChannel,
  type ImageProtocol,
} from '../src/imagegen.ts'

function channel(over: Partial<ImageChannel> = {}): ImageChannel {
  return {
    id: 'c1',
    name: '测试渠道',
    baseUrl: 'https://example.com/v1',
    apiKey: 'sk-test',
    models: [{ alias: '默认', id: 'model-a' }],
    protocol: 'openai',
    ...over,
  }
}

test('IMAGE_PROTOCOLS 覆盖全部方言，且每个都能拿到适配器', () => {
  // 方言全集写死在类型里；漏一个就是「界面选得动、存进去被丢弃」。
  const all: ImageProtocol[] = ['openai', 'dashscope', 'modelscope', 'cloudflare', 'pollinations']
  assert.deepEqual([...IMAGE_PROTOCOLS].sort(), [...all].sort())

  for (const protocol of all) {
    const adapter = adapterForProtocol(protocol)
    assert.ok(adapter, `${protocol} 没有适配器`)
    assert.equal(typeof adapter.generate, 'function')
  }
})

test('normalizeProtocol 收敛未知值到 openai', () => {
  assert.equal(normalizeProtocol('dashscope'), 'dashscope')
  assert.equal(normalizeProtocol('cloudflare'), 'cloudflare')
  // 老数据 / 手改配置 / 空值都不能炸，一律回落 openai
  for (const raw of [undefined, null, '', 'DASHSCOPE', 'midjourney', 42, {}]) {
    assert.equal(normalizeProtocol(raw), 'openai', `raw=${String(raw)}`)
  }
})

test('pickModelId 取第一个有 id 的模型（顺序即价位优先级）', () => {
  const c = channel({
    models: [
      { alias: '贵的', id: 'qwen-image-3.0' },
      { alias: '便宜', id: 'qwen-image-2.1-turbo' },
    ],
  })
  // 设置页「置顶」就是把便宜档挪到第一位，这里锁死「第一位生效」
  assert.equal(pickModelId(c), 'qwen-image-3.0')
  assert.equal(pickModelId({ ...c, models: [{ alias: '空', id: '' }, { alias: '有', id: 'x' }] }), 'x')
  assert.equal(pickModelId({ ...c, models: [] }), '', '没有模型时返回空串而不是崩')
  assert.equal(pickModelId({ ...c, models: [{ alias: '只有别名', id: '' }] }), '')
})

test('channelReady 对匿名方言豁免 apiKey', () => {
  const base = { baseUrl: 'https://example.com', models: [{ alias: 'a', id: 'm' }] }

  assert.equal(channelReady(channel({ ...base, apiKey: 'sk' })), true)
  assert.equal(channelReady(channel({ ...base, apiKey: '' })), false, '付费方言没 key 不能算就绪')

  // pollinations 是 GET 直链，本来就没有 key；要 key 会逼用户填假值
  assert.equal(
    channelReady({ id: 'p', name: 'pollinations', protocol: 'pollinations', apiKey: '', ...base }),
    true,
  )

  assert.equal(channelReady(channel({ ...base, baseUrl: '' })), false, '缺端点不能用')
  assert.equal(channelReady(channel({ baseUrl: 'https://example.com', models: [] })), false)
  // 模型列表里只有占位空行，同样不算就绪
  assert.equal(
    channelReady(channel({ baseUrl: 'https://example.com', models: [{ alias: '空', id: '' }] })),
    false,
  )
})

test('dashscopeNativeBase 把兼容模式端点折算成原生端点', () => {
  // 存量渠道配的是 OpenAI 兼容地址，原生协议要换成 /api/v1
  assert.equal(
    dashscopeNativeBase('https://dashscope.aliyuncs.com/compatible-mode/v1'),
    'https://dashscope.aliyuncs.com/api/v1',
  )
  assert.equal(
    dashscopeNativeBase('https://dashscope.aliyuncs.com/compatible-mode/v1/'),
    'https://dashscope.aliyuncs.com/api/v1',
    '结尾斜杠要吃掉',
  )
  // 已经是原生地址时不该再被改写
  assert.equal(
    dashscopeNativeBase('https://dashscope.aliyuncs.com/api/v1'),
    'https://dashscope.aliyuncs.com/api/v1',
  )
})
