import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildComboCatalog,
  comboChain,
  comboId,
  normalizeCombos,
  resetRotation,
} from '../src/combos.js'

const member = (id, extra = {}) => ({
  id,
  upstreamId: id,
  lane: 'openrouter',
  name: id,
  context: 100_000,
  maxOutput: 8_000,
  price: { input: 0, output: 0 },
  free: true,
  vision: false,
  reasoning: false,
  tools: true,
  mayTrainOnYourPrompts: false,
  ...extra,
})

test('normalizeCombos creates stable ids, drops empty chains, and falls back unknown strategies', () => {
  assert.equal(comboId('My Fast Chain'), 'combo:my-fast-chain')
  assert.equal(comboId('快速链'), comboId('快速链'))
  const combos = normalizeCombos([
    { name: 'My Fast Chain', models: ['a', 'a', '', 'b'], strategy: 'smart' },
    { name: 'empty', models: [] },
    { id: 'combo:explicit', models: ['a'], strategy: 'round-robin', stickyLimit: 2 },
    { id: 'combo:explicit', models: ['b'] },
  ])
  assert.equal(combos.length, 2)
  assert.equal(combos[0].id, 'combo:my-fast-chain')
  assert.deepEqual(combos[0].models, ['a', 'b'])
  assert.equal(combos[0].strategy, 'smart')
  assert.equal(combos[1].id, 'combo:explicit')
  assert.equal(combos[1].strategy, 'round-robin')
  assert.equal(combos[1].stickyLimit, 2)
})

test('buildComboCatalog drops missing members, intersects capacities, and expands nested combos', () => {
  const catalog = [
    member('a', { context: 200_000, maxOutput: 16_000, vision: true, reasoning: true }),
    member('b', { context: 64_000, maxOutput: 4_000, tools: false }),
    member('c', { context: 128_000, maxOutput: 8_000 }),
  ]
  const combos = normalizeCombos([
    { name: 'inner', models: ['a', 'missing'] },
    { name: 'outer', models: ['combo:inner', 'b', 'c'] },
    { name: 'cycle-a', models: ['combo:cycle-b'] },
    { name: 'cycle-b', models: ['combo:cycle-a'] },
  ])
  const built = buildComboCatalog(combos, catalog)
  const ids = built.map(c => c.id)
  assert.ok(ids.includes('combo:inner'))
  assert.ok(ids.includes('combo:outer'))
  assert.ok(!ids.includes('combo:cycle-a'))
  assert.ok(!ids.includes('combo:cycle-b'))
  const outer = built.find(c => c.id === 'combo:outer')
  assert.deepEqual(outer.combo, ['a', 'b', 'c'])
  assert.equal(outer.context, 64_000)
  assert.equal(outer.maxOutput, 4_000)
  assert.equal(outer.vision, true)
  assert.equal(outer.reasoning, true)
  assert.equal(outer.tools, false)
  assert.equal(outer.free, true)
})

test('round-robin rotates at stickyLimit and peek does not consume a turn', () => {
  resetRotation()
  const catalog = [member('a'), member('b'), member('c')]
  const entry = {
    id: 'combo:rr', lane: 'combo', combo: ['a', 'b', 'c'],
    strategy: 'round-robin', stickyLimit: 2,
  }
  assert.deepEqual(comboChain(entry, catalog, { peek: true }).map(m => m.id), ['a', 'b', 'c'])
  assert.deepEqual(comboChain(entry, catalog, { peek: true }).map(m => m.id), ['a', 'b', 'c'])
  assert.deepEqual(comboChain(entry, catalog).map(m => m.id), ['a', 'b', 'c'])
  assert.deepEqual(comboChain(entry, catalog).map(m => m.id), ['a', 'b', 'c'])
  assert.deepEqual(comboChain(entry, catalog).map(m => m.id), ['b', 'c', 'a'])
  assert.deepEqual(comboChain(entry, catalog).map(m => m.id), ['b', 'c', 'a'])
  assert.deepEqual(comboChain(entry, catalog).map(m => m.id), ['c', 'a', 'b'])
})

test('smart orders healthy first, honors quota reset and sticky hold', () => {
  resetRotation()
  const catalog = [member('a'), member('b'), member('c')]
  const entry = { id: 'combo:smart', lane: 'combo', combo: ['a', 'b', 'c'], strategy: 'smart', stickyLimit: 2 }
  const now = 1_000_000
  const quota = {
    a: { status: 'ok', checkedAt: new Date(now - 1000).toISOString(), windows: [{ remainingPercent: 80, resetsAt: new Date(now + 60_000).toISOString() }] },
    b: { status: 'ok', checkedAt: new Date(now - 1000).toISOString(), windows: [{ remainingPercent: 80, resetsAt: new Date(now + 30_000).toISOString() }] },
  }
  const first = comboChain(entry, catalog, { now, quota, peek: true }).map(m => m.id)
  assert.deepEqual(first, ['b', 'a', 'c'])
  // 健康首选在 stickyLimit 内保持，即使 b 的重置时间更早。
  assert.deepEqual(comboChain(entry, catalog, { now, quota }).map(m => m.id), ['b', 'a', 'c'])
  assert.deepEqual(comboChain(entry, catalog, { now, quota }).map(m => m.id), ['b', 'a', 'c'])
  // 达到 stickyLimit 后回到配额排序
  const settled = comboChain(entry, catalog, { now, quota })
  assert.deepEqual(settled.map(m => m.id), ['b', 'a', 'c'])
  // 冷却/耗尽优先于顺序
  const health = { b: { blockedUntil: now + 10_000, penalty: 0 } }
  assert.deepEqual(comboChain(entry, catalog, { now, quota, health, peek: true }).map(m => m.id), ['a', 'c', 'b'])
})

test('usage orders by lowest recorded usage and pace by highest remaining-per-hour', () => {
  resetRotation()
  const catalog = [member('a'), member('b')]
  const usageEntry = { id: 'combo:usage', lane: 'combo', combo: ['a', 'b'], strategy: 'usage' }
  assert.deepEqual(
    comboChain(usageEntry, catalog, { usage: { a: 12, b: 3 } }).map(m => m.id),
    ['b', 'a'],
  )
  const paceEntry = { id: 'combo:pace', lane: 'combo', combo: ['a', 'b'], strategy: 'pace' }
  const now = 1_000_000
  const quota = {
    a: { status: 'ok', checkedAt: new Date(now - 1000).toISOString(), windows: [{ kind: 'weekly', remainingPercent: 10, resetsAt: new Date(now + 3_600_000).toISOString() }] },
    b: { status: 'ok', checkedAt: new Date(now - 1000).toISOString(), windows: [{ kind: 'weekly', remainingPercent: 20, resetsAt: new Date(now + 3_600_000).toISOString() }] },
  }
  assert.deepEqual(comboChain(paceEntry, catalog, { now, quota }).map(m => m.id), ['b', 'a'])
})
