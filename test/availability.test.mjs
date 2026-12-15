import assert from 'node:assert/strict'
import test from 'node:test'
import { classify, createAvailability, createStreamVerdict } from '../src/availability.js'

test('picker keeps untested, throttled and temporary failures; hides explicit refusals', () => {
  const store = createAvailability()
  const items = ['good', 'throttled', 'missing', 'server', 'untested', 'region'].map(id => ({ id }))
  store.record('good', classify(200, { choices: [{ message: { content: 'OK' } }] }))
  store.record('throttled', classify(429, { error: { message: 'rate limited' } }))
  store.record('missing', classify(404))
  store.record('server', classify(503, { error: { message: 'Service Unavailable' } }))
  store.record('region', classify(403, { error: { type: 'RegionError' } }))
  assert.deepEqual(store.picker(items).map(m => m.id), ['good', 'throttled', 'server', 'untested'])
  assert.equal(store.get('throttled').state, 'throttled')
  assert.equal(store.get('server').state, 'unknown')
  assert.ok(store.picker(items, { exposeRegion: true }).some(m => m.id === 'region'))
  store.record('missing', 'available')
  assert.ok(store.picker(items).some(m => m.id === 'missing'))
})

test('an all-refused catalog remains visible and old samples expire', () => {
  let now = 10
  const store = createAvailability({ now: () => now, ttlMs: 10 })
  const items = [{ id: 'a' }, { id: 'b' }]
  store.record('a', 'unavailable')
  store.record('b', 'unavailable')
  assert.deepEqual(store.picker(items), items)
  now = 12
  store.record('a', 'available')
  store.record('a', 'unavailable', 11)
  assert.equal(store.get('a').state, 'available')
  now = 22
  assert.deepEqual(store.get('a'), { state: 'unknown', at: null })
})

test('promotion quota walls and generic 400s are classified as refusals', () => {
  assert.equal(classify(429, { error: { code: 'PROMOTION_MODEL_LIMIT_REACHED', message: 'limit' } }), 'quota-exhausted')
  assert.equal(classify(400, { error: { message: 'bad request' } }), 'unavailable')
  assert.equal(classify(422, { error: { message: 'max_tokens too large' } }), 'unknown')
  assert.equal(classify(422, { error: { message: 'model does not exist' } }), 'unavailable')
})

test('quota-exhausted models stay out of the picker for a full day', () => {
  let now = 1_000
  const store = createAvailability({ now: () => now, ttlMs: 1_000 })
  const items = [{ id: 'good' }, { id: 'wall' }]
  store.record('good', 'unknown')
  store.record('wall', 'quota-exhausted')
  assert.deepEqual(store.picker(items).map(m => m.id), ['good'])
  const verdict = store.get('wall')
  assert.equal(verdict.state, 'quota-exhausted')
  assert.ok(verdict.retryAt - now >= 24 * 60 * 60_000)
  now = verdict.retryAt
  assert.equal(store.get('wall').state, 'unknown')
})

test('reasoning-only streams count as delivered output', () => {
  const verdict = createStreamVerdict()
  verdict.write(Buffer.from('data: {"choices":[{"delta":{"reasoning_content":"think"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'))
  assert.equal(verdict.outputStarted(), false)
  assert.equal(verdict.finish(), 'available')
})

test('stream verdict tolerates split SSE frames but rejects errors even in HTTP 200', () => {
  const good = createStreamVerdict()
  good.write(Buffer.from('da'))
  good.write(Buffer.from('ta: {"choices":[{"delta":{"content":"OK"}}]}\n\n'))
  assert.equal(good.finish(), 'available')
  const bad = createStreamVerdict()
  bad.write(Buffer.from('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: {"error":{"message":"no"}}\n\n'))
  assert.equal(bad.finish(), 'unknown')
  assert.equal(createStreamVerdict().finish(), 'unknown')
})


test('temporary errors preserve the last verdict and Retry-After controls a per-model cooldown', () => {
  let now = 10_000
  const store = createAvailability({ now: () => now })
  store.record('healthy', 'available')
  store.record('healthy', classify(503, { error: { message: 'Service Unavailable' } }))
  assert.equal(store.get('healthy').state, 'available')
  store.record('limited', 'throttled', now, '20')
  assert.deepEqual(store.get('limited'), { state: 'throttled', at: 10_000, retryAt: 30_000 })
  assert.equal(store.get('healthy').state, 'available')
  now = 30_000
  assert.equal(store.get('limited').state, 'unknown')
  store.record('limited', 'throttled')
  assert.equal(store.get('limited').retryAt, 90_000)
  assert.equal(classify(403, { error: { type: 'RegionError', code: 403 } }), 'region-blocked')
})
