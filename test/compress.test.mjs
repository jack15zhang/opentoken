import assert from 'node:assert/strict'
import test from 'node:test'
import { compressToolContent, compressToolMessages } from '../src/compress.js'

test('tool output compression folds repeats and truncates long lines without touching short/error content', () => {
  const repeated = Array.from({ length: 50 }, () => 'same line').join('\n')
  const long = 'x'.repeat(5000) + '\n' + repeated
  const compressed = compressToolContent(long)
  assert.ok(compressed.length < long.length)
  assert.match(compressed, /repeated lines/)
  assert.match(compressed, /chars truncated/)

  const error = 'Error: failed to build\n' + 'z'.repeat(5000)
  assert.equal(compressToolContent(error), error)
  assert.equal(compressToolContent('short'), 'short')
})

test('tool messages are copied only when something changed and can be disabled', () => {
  const original = {
    model: 'm',
    messages: [
      { role: 'system', content: 'keep' },
      { role: 'tool', content: Array.from({ length: 1000 }, (_, i) => `line ${i % 3}`).join('\n') },
    ],
  }
  const out = compressToolMessages(original)
  assert.notEqual(out, original)
  assert.ok(out.messages[1].content.length < original.messages[1].content.length)
  assert.equal(out.messages[0], original.messages[0])

  const previous = process.env.OPEN_TOKEN_COMPRESS_TOOL_OUTPUT
  process.env.OPEN_TOKEN_COMPRESS_TOOL_OUTPUT = '0'
  assert.equal(compressToolMessages(original), original)
  if (previous === undefined) delete process.env.OPEN_TOKEN_COMPRESS_TOOL_OUTPUT
  else process.env.OPEN_TOKEN_COMPRESS_TOOL_OUTPUT = previous
})
