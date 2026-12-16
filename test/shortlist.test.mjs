import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  QUALITY_ORDER,
  buildAutoCombo,
  loadShortlist,
  qualityScore,
  saveShortlist,
} from '../src/shortlist.js'

const entry = (id, extra = {}) => ({
  id,
  upstreamId: id,
  lane: 'kilo',
  name: id,
  context: 100_000,
  maxOutput: 8_000,
  price: { input: 0, output: 0 },
  free: true,
  vision: false,
  reasoning: false,
  tools: true,
  mayTrainOnYourPrompts: false,
  wire: 'chat',
  ...extra,
})

test('shortlist saves/loads atomically and falls back when missing', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-token-shortlist-'))
  const file = path.join(dir, 'shortlist.json')
  const previous = process.env.OPEN_TOKEN_SHORTLIST_FILE
  process.env.OPEN_TOKEN_SHORTLIST_FILE = file
  t.after(() => {
    if (previous === undefined) delete process.env.OPEN_TOKEN_SHORTLIST_FILE
    else process.env.OPEN_TOKEN_SHORTLIST_FILE = previous
    fs.rmSync(dir, { recursive: true, force: true })
  })
  assert.ok(loadShortlist().models.length > 0)
  saveShortlist(['b', 'a', 'b'], { testedAt: 123 })
  // 条目允许带实测延迟；纯 id 保存为 { id }，加载时保持同一结构。
  assert.deepEqual(loadShortlist().models, [{ id: 'b' }, { id: 'a' }])
  saveShortlist([{ id: 'b', ms: 210 }, { id: 'a' }], { testedAt: 456 })
  assert.deepEqual(loadShortlist().models, [{ id: 'b', ms: 210 }, { id: 'a' }])
  saveShortlist([{ id: 'c', ms: 42, fails: 2 }], { testedAt: 789 })
  assert.deepEqual(loadShortlist().models, [{ id: 'c', ms: 42, fails: 2 }])
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
})

test('quality score prefers curated order and larger capabilities', () => {
  const top = entry(QUALITY_ORDER[0])
  const next = entry(QUALITY_ORDER[1])
  assert.ok(qualityScore(top) < qualityScore(next))
  const large = entry('unknown/large', { context: 1_000_000, maxOutput: 500_000, reasoning: true, vision: true })
  const small = entry('unknown/small', { context: 8_000, maxOutput: 1_000 })
  assert.ok(qualityScore(large) < qualityScore(small))
})

test('auto combo expands only existing shortlist members', () => {
  const catalog = [entry('a'), entry('b'), entry('c')]
  const combo = buildAutoCombo({ models: ['b', 'missing', 'a'] }, catalog)
  assert.equal(combo.id, 'open-token:auto')
  assert.deepEqual(combo.combo, ['b', 'a'])
  assert.equal(combo.strategy, 'fallback')
})

test('shortlist entries may carry measured latency without breaking id resolution', async () => {
  const { buildAutoCombo } = await import('../src/shortlist.js')
  const catalog = [
    { id: 'slow:free', lane: 'kilo', price: { input: 0, output: 0 }, context: 4096, maxOutput: 1024 },
    { id: 'fast:free', lane: 'kilo', price: { input: 0, output: 0 }, context: 4096, maxOutput: 1024 },
  ]
  const combo = buildAutoCombo({ models: [ { id: 'fast:free', ms: 120 }, { id: 'slow:free', ms: 900 } ] }, catalog)
  assert.deepEqual(combo.combo, ['fast:free', 'slow:free'])
})
