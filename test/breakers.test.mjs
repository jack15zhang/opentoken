import assert from 'node:assert/strict'
import test from 'node:test'
import { createLaneBreakers, laneWindowMs, retryDelayMs } from '../src/breakers.js'
import { classify, createAvailability } from '../src/availability.js'

test('lane window matches upstream: 6h default, 30m cap for a supplied Retry-After', () => {
  assert.equal(laneWindowMs(null), 6 * 60 * 60 * 1000)
  assert.equal(laneWindowMs(0), 6 * 60 * 60 * 1000)
  assert.equal(laneWindowMs(120_000), 120_000)
  assert.equal(laneWindowMs(24 * 60 * 60 * 1000), 30 * 60 * 1000)
  assert.equal(retryDelayMs('20', 1000), 20_000)
  assert.equal(retryDelayMs('Thu, 01 Jan 1970 00:00:30 GMT', 1000), 29_000)
  assert.equal(retryDelayMs('', 1000), null)
})

test('OpenCode lane breaker persists quota and client-lock states until expiry/recovery', () => {
  let now = 1_000_000
  const breaks = createLaneBreakers({ now: () => now })
  assert.deepEqual(breaks.get('opencode'), { state: 'ok' })

  breaks.trip('opencode', { retryAfter: '3600' })
  assert.equal(breaks.get('opencode').state, 'quota')
  assert.equal(breaks.get('opencode').retryAt, now + 30 * 60_000)

  now += 30 * 60_000
  assert.deepEqual(breaks.get('opencode'), { state: 'ok' })

  breaks.trip('opencode')
  assert.equal(breaks.get('opencode').retryAt, now + 6 * 60 * 60_000)
  breaks.clear('opencode')
  assert.deepEqual(breaks.get('opencode'), { state: 'ok' })

  breaks.lock('opencode', { message: 'Free tier can only be used from within OpenCode' })
  assert.deepEqual(breaks.get('opencode').state, 'locked')
  const snap = breaks.snapshot()
  const restored = createLaneBreakers({ now: () => now })
  restored.restore(snap)
  assert.deepEqual(restored.get('opencode'), breaks.get('opencode'))
})

test('FreeTierError is a lane lock and hidden from the picker, while other lanes stay visible', () => {
  const state = createAvailability()
  assert.equal(classify(403, { error: { type: 'FreeTierError', message: 'no' } }), 'lane-locked')
  assert.equal(classify(403, { error: { message: 'The free tier can only be used from within OpenCode' } }), 'lane-locked')
  state.record('opencode/x', 'lane-locked')
  state.record('kilo/y', 'available')
  const items = [{ id: 'opencode/x', lane: 'opencode' }, { id: 'kilo/y', lane: 'kilo' }]
  assert.deepEqual(state.picker(items).map(m => m.id), ['kilo/y'])
  assert.deepEqual(state.picker([items[0]], { exposeRegion: true }).map(m => m.id), ['opencode/x'])
})
