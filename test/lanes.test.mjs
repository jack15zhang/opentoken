import assert from 'node:assert/strict'
import test from 'node:test'
import { fetchCatalog, freeModels, resetCache, resetLaneDefinitions } from '../src/catalog.js'

const openrouterCatalog = {
  data: [
    { id: 'meta/free', name: 'Meta Free', pricing: { prompt: '0', completion: '0' }, context_length: 131072 },
    { id: 'meta/paid', pricing: { prompt: '0.001', completion: '0.002' } },
  ],
}
const opencodeCatalog = {
  data: [
    {
      id: 'big-pickle', name: 'Big Pickle', cost: { text: { input: { price: 0 }, output: { price: 0 } } },
      limit: { context: 200000, output: 32000 }, modalities: { input: ['text', 'image'] },
      capabilities: { tools: { supported: true }, reasoning: { supported: true } },
    },
    { id: 'paid-model', name: 'Paid', cost: { text: { input: { price: 3 }, output: { price: 9 } } } },
    {
      id: 'x-free', name: 'X Free', cost: { text: { input: { price: 0 }, output: { price: 0 } } },
      limit: { context: 64000, output: 8000 }, modalities: { input: ['text'] },
      capabilities: { tools: { supported: false }, reasoning: { supported: false } },
    },
  ],
}
const kiloCatalog = {
  data: [
    {
      id: 'kilo-auto/free', name: 'Kilo: Auto Free (free)', isFree: true, mayTrainOnYourPrompts: true,
      context_length: 256000, pricing: { prompt: '0', completion: '0' },
      supported_parameters: ['tools', 'reasoning', 'temperature'], architecture: { input_modalities: ['text', 'image'] },
      top_provider: { max_completion_tokens: 65536 },
    },
    {
      id: 'paid/model', name: 'Paid', isFree: false, pricing: { prompt: '0.1', completion: '0.2' },
    },
    {
      id: 'openrouter/free', name: 'OpenRouter: Free (free)', isFree: true, mayTrainOnYourPrompts: false,
      context_length: 200000, pricing: { prompt: '0', completion: '0' }, supported_parameters: ['tools'],
    },
  ],
}

test('multi-lane catalog keeps lane namespaces and capability metadata without inference', async (t) => {
  resetCache()
  resetLaneDefinitions()
  const previousLanes = process.env.OPEN_TOKEN_LANES
  delete process.env.OPEN_TOKEN_LANES
  t.after(() => {
    if (previousLanes === undefined) delete process.env.OPEN_TOKEN_LANES
    else process.env.OPEN_TOKEN_LANES = previousLanes
    resetCache()
  })
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url: String(url), method: options?.method || 'GET' })
    if (String(url).includes('openrouter')) return Response.json(openrouterCatalog)
    if (String(url).includes('opencode')) return Response.json(opencodeCatalog)
    if (String(url).includes('kilo')) return Response.json(kiloCatalog)
    throw new Error(`unexpected URL ${url}`)
  })

  const all = await fetchCatalog()
  const byId = new Map(all.map(m => [m.id, m]))
  assert.ok(byId.has('meta/free'))
  assert.ok(byId.has('meta/paid'))
  assert.ok(byId.has('opencode/big-pickle'))
  assert.ok(byId.has('opencode/x-free'))
  assert.ok(!byId.has('opencode/paid-model'))
  assert.ok(byId.has('kilo/kilo-auto/free'))
  assert.ok(byId.has('kilo/openrouter/free'))
  assert.ok(!byId.has('kilo/paid/model'))

  const oc = byId.get('opencode/big-pickle')
  assert.equal(oc.lane, 'opencode')
  assert.equal(oc.upstreamId, 'big-pickle')
  assert.equal(oc.free, true)
  assert.equal(oc.vision, true)
  assert.equal(oc.tools, true)
  assert.equal(oc.reasoning, true)
  assert.equal(oc.price.input, 0)

  const kilo = byId.get('kilo/kilo-auto/free')
  assert.equal(kilo.name, 'Kilo Auto Free')
  assert.equal(kilo.context, 256000)
  assert.equal(kilo.maxOutput, 65536)
  assert.equal(kilo.mayTrainOnYourPrompts, true)
  assert.equal(kilo.vision, true)

  assert.deepEqual((await freeModels()).filter(m => m.lane === 'openrouter').map(m => m.id), ['meta/free'])
  assert.ok(calls.length === 3)
  assert.ok(calls.every(c => c.method === 'GET' && !String(c.url).includes('/chat/completions')))
})

test('OpenRouter ids that collide with reserved lane prefixes are namespaced', async (t) => {
  resetCache()
  resetLaneDefinitions()
  const previousLanes = process.env.OPEN_TOKEN_LANES
  process.env.OPEN_TOKEN_LANES = 'openrouter,opencode'
  t.after(() => {
    if (previousLanes === undefined) delete process.env.OPEN_TOKEN_LANES
    else process.env.OPEN_TOKEN_LANES = previousLanes
    resetCache()
  })
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).includes('openrouter')) return Response.json({ data: [
      { id: 'opencode/big-pickle', pricing: { prompt: '0', completion: '0' } },
    ] })
    if (String(url).includes('opencode')) return Response.json(opencodeCatalog)
    throw new Error(`unexpected URL ${url}`)
  })
  const items = await fetchCatalog()
  const ids = items.map(m => m.id)
  assert.ok(ids.includes('openrouter/opencode/big-pickle'))
  assert.ok(ids.includes('opencode/big-pickle'))
  assert.ok(ids.includes('opencode/x-free'))
})

test('OpenCode outbound wire follows the listing recommended API', async (t) => {
  resetCache()
  resetLaneDefinitions()
  const previousLanes = process.env.OPEN_TOKEN_LANES
  process.env.OPEN_TOKEN_LANES = 'opencode'
  t.after(() => {
    if (previousLanes === undefined) delete process.env.OPEN_TOKEN_LANES
    else process.env.OPEN_TOKEN_LANES = previousLanes
    resetCache()
  })
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [
    { id: 'chat-free', name: 'Chat', recommended_api: 'chat-completions', api: { 'chat-completions': {} }, cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
    { id: 'resp-free', name: 'Resp', recommended_api: 'responses', api: { responses: {} }, cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
    { id: 'msg-free', name: 'Msg', recommended_api: 'messages', api: { messages: {} }, cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
    { id: 'sys-free', name: 'Sys', recommended_api: 'systemone', api: { systemone: {} }, cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
  ] }))
  const byId = new Map((await fetchCatalog()).map(m => [m.id, m]))
  assert.equal(byId.get('opencode/chat-free').wire, 'chat')
  assert.equal(byId.get('opencode/resp-free').wire, 'responses')
  assert.equal(byId.get('opencode/msg-free').wire, 'messages')
  assert.equal(byId.get('opencode/sys-free').wire, 'systemone')
})
