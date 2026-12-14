import assert from 'node:assert/strict'
import test from 'node:test'
import { fetchCatalog, freeModels, resetCache } from '../src/catalog.js'

test('Free catalog requires explicit zero prices and excludes batch variants', async (t) => {
  const previous = process.env.OPEN_TOKEN_LANES
  process.env.OPEN_TOKEN_LANES = 'openrouter'
  t.after(() => {
    if (previous === undefined) delete process.env.OPEN_TOKEN_LANES
    else process.env.OPEN_TOKEN_LANES = previous
  })
  resetCache()
  t.after(resetCache)
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ data: [
    { id: 'test/free', pricing: { prompt: '0', completion: 0 } },
    { id: 'test/free:batch', pricing: { prompt: '0', completion: '0' } },
    { id: 'test/paid', pricing: { prompt: '0.001', completion: '0' } },
    { id: 'test/unknown', pricing: { prompt: null, completion: '' } },
    { id: 'test/invalid', pricing: { prompt: 'invalid', completion: false } },
    { id: 'test/missing' },
  ] })))
  assert.deepEqual((await freeModels()).map(m => m.id), ['test/free'])
  const all = await fetchCatalog()
  for (const id of ['test/unknown', 'test/invalid', 'test/missing']) {
    assert.deepEqual(all.find(m => m.id === id).price, { input: null, output: null })
  }
})
