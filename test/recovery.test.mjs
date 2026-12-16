import assert from 'node:assert/strict'
import test from 'node:test'
import { startRecoveryProber } from '../src/recovery.js'

const rows = (now) => [
  { id: 'cooling', state: 'throttled', retryAt: now + 60_000 },
  { id: 'wall', state: 'quota-exhausted', retryAt: now + 20 * 60 * 60_000 },
  { id: 'healthy', state: 'available' },
]

test('only near-term cool-downs are probed, and a successful probe is reported', async () => {
  const now = 1_000_000
  const probed = []
  const prober = startRecoveryProber({
    candidates: () => rows(now),
    probe: async (id) => { probed.push(id); return 'available' },
    now: () => now,
    intervalMs: 1000,
    probeWithinMs: 30 * 60_000,
    enabled: true,
  })
  try {
    const results = await prober.runNow()
    // 一天的额度墙超出 probeWithinMs，不打上游；已可用的模型也不探。
    assert.deepEqual(probed, ['cooling'])
    assert.deepEqual(results, [{ id: 'cooling', outcome: 'available' }])
    assert.equal(prober.stats().recovered, 1)
    // 同一模型在间隔内不会重复探测。
    assert.deepEqual(await prober.runNow(), [])
  } finally {
    prober.stop()
  }
})

test('failed probes are counted and retried after the interval', async () => {
  let time = 5_000
  let attempts = 0
  const prober = startRecoveryProber({
    candidates: () => [{ id: 'flaky', state: 'throttled', retryAt: time + 10_000 }],
    probe: async () => { attempts += 1; return 'failed' },
    now: () => time,
    intervalMs: 100,
    probeWithinMs: 60_000,
    enabled: true,
  })
  try {
    await prober.runNow()
    assert.equal(attempts, 1)
    assert.equal(prober.stats().failed, 1)
    time += 100
    await prober.runNow()
    assert.equal(attempts, 2)
  } finally {
    prober.stop()
  }
})

test('missing models are not probed again and failures back off', async () => {
  let time = 10_000
  const calls = []
  const prober = startRecoveryProber({
    candidates: () => [{ id: 'gone', state: 'throttled', retryAt: time + 10_000 }],
    probe: async (id) => { calls.push(id); return 'missing' },
    now: () => time,
    intervalMs: 100,
    probeWithinMs: 60_000,
    enabled: true,
  })
  try {
    await prober.runNow()
    assert.deepEqual(calls, ['gone'])
    time += 100
    await prober.runNow()
    assert.deepEqual(calls, ['gone'], 'missing model should stay suppressed')
  } finally {
    prober.stop()
  }
})

test('disabled prober is inert', async () => {
  const prober = startRecoveryProber({ enabled: false, candidates: () => [], probe: async () => 'available' })
  assert.deepEqual(await prober.runNow(), [])
  prober.stop()
})
