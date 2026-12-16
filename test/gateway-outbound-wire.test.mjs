import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer } from 'node:net'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const runEnv = { ...process.env }
delete runEnv.NODE_OPTIONS

const mockUpstream = `
import fs from 'node:fs';
const logFile = process.env.MOCK_ATTEMPTS_FILE;
globalThis.fetch = async (url, options = {}) => {
  url = String(url);
  const method = options.method || 'GET';
  const body = options.body ? JSON.parse(Buffer.from(options.body).toString()) : null;
  fs.appendFileSync(logFile, JSON.stringify({ url, method, body }) + '\\n');
  if (method === 'GET') return Response.json({ data: [
    { id: 'oc-resp-free', name: 'Resp', recommended_api: 'responses', api: { responses: {} }, cost: { text: { input: { price: 0 }, output: { price: 0 } } }, limit: { context: 100000, output: 8000 } },
    { id: 'oc-msg-free', name: 'Msg', recommended_api: 'messages', api: { messages: {} }, cost: { text: { input: { price: 0 }, output: { price: 0 } } }, limit: { context: 100000, output: 8000 } },
  ] });
  if (method === 'POST' && url.includes('/responses')) {
    return Response.json({ status: 'completed', output: [
      { type: 'message', content: [{ type: 'output_text', text: 'RESP-OK' }] },
      { type: 'function_call', call_id: 'call_r', name: 'weather', arguments: '{"city":"Paris"}' },
    ], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } });
  }
  if (method === 'POST' && url.includes('/messages')) {
    return Response.json({ type: 'message', role: 'assistant', content: [
      { type: 'text', text: 'MSG-OK' },
      { type: 'tool_use', id: 'toolu_1', name: 'weather', input: { city: 'Paris' } },
    ], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 } });
  }
  return Response.json({ error: { message: 'unexpected endpoint' } }, { status: 500 });
};`

async function freePort() {
  const reservation = createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const { port } = reservation.address()
  await new Promise(resolve => reservation.close(resolve))
  return port
}

test('Chat requests to OpenCode responses/messages models use the outbound protocol and convert back', { timeout: 20_000 }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'open-token-wire-'))
  const attemptsFile = path.join(tmp, 'attempts.jsonl')
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const port = await freePort()
  const base = `http://127.0.0.1:${port}/v1`
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mockUpstream), 'src/gateway.js'], {
    cwd: root,
    env: {
      ...runEnv,
      HOST: '127.0.0.1', PORT: String(port), MODELS: '',
      OPENROUTER_API_KEY: '', OPEN_TOKEN_LANES: 'opencode',
      OPEN_TOKEN_STATE_FILE: '', OPEN_TOKEN_SHORTLIST_FILE: '', MOCK_ATTEMPTS_FILE: attemptsFile,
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

  const chat = (model, stream = false) => fetch(`${base}/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 32, stream }),
    signal: AbortSignal.timeout(4000),
  })

  let res = await chat('opencode/oc-resp-free')
  assert.equal(res.status, 200)
  let body = await res.json()
  assert.equal(body.choices[0].message.content, 'RESP-OK')
  assert.equal(body.choices[0].message.tool_calls[0].function.name, 'weather')
  assert.equal(body.usage.total_tokens, 15)

  const attempts = () => fs.readFileSync(attemptsFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
  let posts = attempts().filter(r => r.method === 'POST')
  assert.equal(posts.length, 1)
  assert.ok(posts[0].url.endsWith('/inference/openai/v1/responses'))
  assert.ok(Array.isArray(posts[0].body.input))
  assert.equal(posts[0].body.max_output_tokens, 32)
  assert.equal(posts[0].body.stream, false)

  res = await chat('opencode/oc-resp-free', true)
  assert.equal(res.status, 200)
  const streamText = await res.text()
  assert.match(streamText, /RESP-OK/)
  assert.match(streamText, /data: \[DONE\]/)

  res = await chat('opencode/oc-msg-free')
  assert.equal(res.status, 200)
  body = await res.json()
  assert.equal(body.choices[0].message.content, 'MSG-OK')
  assert.equal(body.choices[0].message.tool_calls[0].function.name, 'weather')
  posts = attempts().filter(r => r.method === 'POST')
  const msg = posts.find(r => r.url.includes('/inference/anthropic/v1/messages'))
  assert.ok(msg)
  assert.ok(Array.isArray(msg.body.messages))
  assert.equal(msg.body.max_tokens, 32)
})

test('Chat requests to OpenCode systemone models use the decision endpoint and wrap the answer', { timeout: 20_000 }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'open-token-wire-so-'))
  const attemptsFile = path.join(tmp, 'attempts.jsonl')
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const upstream = `
import fs from 'node:fs';
const logFile = process.env.MOCK_ATTEMPTS_FILE;
globalThis.fetch = async (url, options = {}) => {
  url = String(url);
  const method = options.method || 'GET';
  const body = options.body ? JSON.parse(Buffer.from(options.body).toString()) : null;
  fs.appendFileSync(logFile, JSON.stringify({ url, method, body }) + '\\n');
  if (method === 'GET') return Response.json({ data: [
    { id: 'oc-sys-free', name: 'Sys', recommended_api: 'systemone', api: { systemone: {} }, cost: { text: { input: { price: 0 }, output: { price: 0 } } }, limit: { context: 64000, output: 8000 } },
  ] });
  if (method === 'POST' && url.endsWith('/inference/systemone/v1/systemone')) {
    return Response.json({ model: 'oc-sys-free', answers: { intent: { type: 'choice', choice: 'answer', confidence: 0.9, probabilities: { answer: 0.9, chat: 0.1 } } }, usage: { input_tokens: 20, output_tokens: 4 } });
  }
  return Response.json({ error: { message: 'unexpected endpoint' } }, { status: 500 });
};`
  const port = await freePort()
  const base = `http://127.0.0.1:${port}/v1`
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(upstream), 'src/gateway.js'], {
    cwd: root,
    env: {
      ...runEnv,
      HOST: '127.0.0.1', PORT: String(port), MODELS: '',
      OPENROUTER_API_KEY: '', OPEN_TOKEN_LANES: 'opencode',
      OPEN_TOKEN_STATE_FILE: '', OPEN_TOKEN_SHORTLIST_FILE: '', MOCK_ATTEMPTS_FILE: attemptsFile,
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

  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'opencode/oc-sys-free', messages: [{ role: 'user', content: 'What is the capital of France?' }] }),
    signal: AbortSignal.timeout(4000),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.choices[0].message.content, 'answer (90%)')
  assert.equal(body.usage.total_tokens, 24)
  const posts = fs.readFileSync(attemptsFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter(r => r.method === 'POST')
  assert.equal(posts.length, 1)
  assert.ok(posts[0].url.endsWith('/inference/systemone/v1/systemone'))
  assert.equal(posts[0].body.model, 'oc-sys-free')
  assert.ok(typeof posts[0].body.state === 'string' && posts[0].body.state.includes('capital of France'))
  assert.equal(posts[0].body.questions.intent.type, 'choice')
})
