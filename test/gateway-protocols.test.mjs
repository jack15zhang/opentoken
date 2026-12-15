import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const runEnv = { ...process.env }
delete runEnv.NODE_OPTIONS

const mockUpstream = `
const sseChunk = obj => 'data: ' + JSON.stringify(obj) + '\\n\\n';
const streamBody = [
  { choices: [{ delta: { reasoning_content: 'think' } }] },
  { choices: [{ delta: { content: 'he' } }] },
  { choices: [{ delta: { content: 'llo' } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":' } }] } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
].map(sseChunk).join('') + 'data: [DONE]\\n\\n';
globalThis.fetch = async (url, options = {}) => {
  url = String(url);
  const method = options.method || 'GET';
  if (method === 'GET' && url.endsWith('/models')) {
    return Response.json({ data: ['m-free','err-free'].map(id => ({ id, name: id, pricing: { prompt: '0', completion: '0' }, context_length: 128000 })) });
  }
  if (method === 'POST') {
    const body = JSON.parse(Buffer.from(options.body).toString());
    if (body.model === 'err-free') return Response.json({ error: { type: 'FreeUsageLimitError', message: 'limit' } }, { status: 429, headers: { 'retry-after': '7' } });
    if (body.stream) return new Response(streamBody, { headers: { 'content-type': 'text/event-stream' } });
    return Response.json({
      id: 'chatcmpl-1', model: body.model,
      choices: [{ message: {
        role: 'assistant', content: 'RESP', reasoning_content: 'think',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } }],
      }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  }
  return Response.json({ error: { message: 'unexpected' } }, { status: 500 });
};`

async function freePort() {
  const reservation = createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const { port } = reservation.address()
  await new Promise(resolve => reservation.close(resolve))
  return port
}

function parseSSE(text) {
  return text.split('\n\n').filter(Boolean).map(block => {
    const lines = block.split('\n')
    const event = lines.find(l => l.startsWith('event:'))?.slice(6).trim()
    const data = lines.filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n')
    let parsed
    try { parsed = JSON.parse(data) } catch {}
    return { event, data: parsed }
  })
}

test('Responses and Anthropic endpoints bridge JSON, streaming, tools and errors', { timeout: 20_000 }, async (t) => {
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mockUpstream), 'src/gateway.js'], {
    cwd: root,
    env: {
      ...runEnv,
      HOST: '127.0.0.1', PORT: String(port), MODELS: '',
      OPENROUTER_API_KEY: 'test-fixture', OPEN_TOKEN_LANES: 'openrouter',
      OPEN_TOKEN_STATE_FILE: '', OPEN_TOKEN_SHORTLIST_FILE: '',
      OPEN_TOKEN_COMBOS: JSON.stringify([{ name: 'proto', models: ['m-free'] }]),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let logs = ''
  child.stderr.on('data', chunk => { logs += chunk })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
      await once(child, 'exit')
    }
  })
  for (let i = 0; i < 50 && !logs.includes('listening'); i++) await new Promise(r => setTimeout(r, 40))
  assert.match(logs, /listening/)

  const post = (route, body) => fetch(`${origin}${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  })

  // OpenAI Responses, non-stream
  let res = await post('/v1/responses', {
    model: 'm-free', instructions: 'Be brief', input: 'hello', max_output_tokens: 64,
    tools: [{ type: 'function', name: 'weather', parameters: { type: 'object' } }],
  })
  assert.equal(res.status, 200)
  let body = await res.json()
  assert.equal(body.object, 'response')
  assert.equal(body.output_text, 'RESP')
  assert.equal(body.output.find(x => x.type === 'function_call').name, 'weather')
  assert.equal(body.usage.total_tokens, 15)

  // OpenAI Responses, stream
  res = await post('/v1/responses', { model: 'm-free', input: 'stream', stream: true })
  assert.equal(res.status, 200)
  let text = await res.text()
  let events = parseSSE(text)
  assert.ok(events.some(e => e.event === 'response.created'))
  assert.ok(events.some(e => e.event === 'response.output_item.added' && e.data.item?.type === 'message'))
  assert.equal(events.filter(e => e.event === 'response.output_text.delta').map(e => e.data.delta).join(''), 'hello')
  assert.ok(events.some(e => e.event === 'response.function_call_arguments.delta'))
  assert.ok(events.some(e => e.event === 'response.output_item.added' && e.data.item?.type === 'function_call'))
  const completed = events.find(e => e.event === 'response.completed')
  assert.ok(completed)
  assert.equal(completed.data.response.output_text, 'hello')
  assert.equal(completed.data.response.output.find(x => x.type === 'function_call').arguments, '{"city":"Paris"}')

  // Anthropic Messages, non-stream
  res = await post('/v1/messages', {
    model: 'm-free', max_tokens: 64,
    messages: [{ role: 'user', content: 'hello' }],
    tools: [{ name: 'weather', description: 'Get weather', input_schema: { type: 'object' } }],
  })
  assert.equal(res.status, 200)
  body = await res.json()
  assert.equal(body.type, 'message')
  assert.equal(body.content[0].type, 'thinking')
  assert.equal(body.content[1].text, 'RESP')
  assert.equal(body.content[2].type, 'tool_use')
  assert.equal(body.stop_reason, 'tool_use')

  // Anthropic Messages, stream
  res = await post('/v1/messages', {
    model: 'combo:proto', max_tokens: 64, stream: true,
    messages: [{ role: 'user', content: 'stream' }],
  })
  assert.equal(res.status, 200)
  text = await res.text()
  events = parseSSE(text)
  assert.equal(events[0].event, 'message_start')
  assert.ok(events.some(e => e.event === 'content_block_start' && e.data.content_block?.type === 'thinking'))
  assert.ok(events.some(e => e.event === 'content_block_start' && e.data.content_block?.type === 'text'))
  assert.equal(events.filter(e => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta').map(e => e.data.delta.text).join(''), 'hello')
  assert.ok(events.some(e => e.event === 'content_block_start' && e.data.content_block?.type === 'tool_use'))
  assert.ok(events.some(e => e.event === 'content_block_delta' && e.data.delta?.type === 'input_json_delta'))
  const delta = events.find(e => e.event === 'message_delta')
  assert.equal(delta.data.delta.stop_reason, 'tool_use')
  assert.equal(events.at(-1).event, 'message_stop')

  // Anthropic count_tokens is local and does not call inference.
  res = await post('/v1/messages/count_tokens', {
    model: 'm-free', system: 'abcd', messages: [{ role: 'user', content: '12345678' }],
  })
  assert.equal(res.status, 200)
  body = await res.json()
  assert.ok(body.input_tokens >= 16)

  // Error envelopes preserve status/retry-after.
  res = await post('/v1/messages', { model: 'err-free', max_tokens: 8, messages: [{ role: 'user', content: 'x' }] })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get('retry-after'), '7')
  body = await res.json()
  assert.equal(body.type, 'error')
  assert.equal(body.error.type, 'rate_limit_error')

  res = await post('/v1/responses', { model: 'err-free', input: 'x' })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get('retry-after'), '7')
  body = await res.json()
  assert.equal(body.error.type, 'rate_limit_error')
})
