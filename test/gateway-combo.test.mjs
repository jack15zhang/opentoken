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
  fs.appendFileSync(logFile, JSON.stringify({ url, method, model: body?.model || null, stream: body?.stream === true }) + '\\n');
  if (method === 'GET') {
    const ids = ['a-free','a-reason-free','b-free','c-free','d-limit-free','meta/free'];
    return Response.json({ data: ids.map(id => ({ id, name: id, pricing: { prompt: '0', completion: '0' }, context_length: 128000 })) });
  }
  const sse = (lines) => new Response(lines.map(x => 'data: ' + JSON.stringify(x) + '\\n\\n').join(''), { headers: { 'content-type': 'text/event-stream' } });
  const model = body?.model;
  if (model === 'a-free') return sse([{ choices: [{ delta: { reasoning_content: 'thinking' } }] }, { error: { message: 'boom' } }]);
  if (model === 'a-reason-free') return sse([{ choices: [{ delta: { reasoning_content: 'thinking' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]']);
  if (model === 'b-free') {
    if (body.stream) return sse([{ choices: [{ delta: { content: 'OK' } }] }, '[DONE]']);
    return Response.json({ choices: [{ message: { content: 'OK' } }] });
  }
  if (model === 'c-free') return sse([{ choices: [{ delta: { content: 'PARTIAL' } }] }, { error: { message: 'after output' } }]);
  if (model === 'd-limit-free') return Response.json({ error: { type: 'FreeUsageLimitError', message: 'limit' } }, { status: 429, headers: { 'retry-after': '5' } });
  if (model === 'meta/free') return Response.json({ choices: [{ message: { content: 'META' } }] });
  return Response.json({ error: { message: 'unexpected model' } }, { status: 500 });
};`

async function freePort() {
  const reservation = createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const { port } = reservation.address()
  await new Promise(resolve => reservation.close(resolve))
  return port
}

test('combo routes fall back before output, never after output, and round-robins with stickiness', { timeout: 20_000 }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'open-token-combo-'))
  const attemptsFile = path.join(tmp, 'attempts.jsonl')
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const port = await freePort()
  const base = `http://127.0.0.1:${port}/v1`
  const combos = [
    { name: 'stream-fallback', models: ['a-free', 'b-free'] },
    { name: 'reason-only', models: ['a-reason-free', 'b-free'] },
    { name: 'after-output', models: ['c-free', 'b-free'] },
    { name: 'nonstream', models: ['d-limit-free', 'b-free'] },
    { name: 'rr', models: ['b-free', 'meta/free'], strategy: 'round-robin', stickyLimit: 1 },
  ]
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mockUpstream), 'src/gateway.js'], {
    cwd: root,
    env: {
      ...runEnv,
      HOST: '127.0.0.1', PORT: String(port), MODELS: '',
      OPENROUTER_API_KEY: 'test-fixture', OPEN_TOKEN_LANES: 'openrouter',
      OPEN_TOKEN_STATE_FILE: '', OPEN_TOKEN_SHORTLIST_FILE: '', OPEN_TOKEN_COMBOS: JSON.stringify(combos),
      MOCK_ATTEMPTS_FILE: attemptsFile,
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

  const request = (route, init) => fetch(`${base}/${route}`, { ...init, signal: AbortSignal.timeout(4000) })
  const models = async () => (await (await request('models')).json()).data
  const ids = (await models()).map(m => m.id)
  assert.ok(ids.includes('combo:stream-fallback'))
  assert.ok(ids.includes('combo:after-output'))
  const attempts = () => fs.readFileSync(attemptsFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
  const chats = () => attempts().filter(r => r.method === 'POST')

  const chat = (model, stream = false) => request('chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], stream }),
  })

  let res = await chat('combo:stream-fallback', true)
  assert.equal(res.status, 200)
  let text = await res.text()
  assert.match(text, /OK/)
  let calls = chats()
  assert.deepEqual(calls.slice(-2).map(c => c.model), ['a-free', 'b-free'])

  res = await chat('combo:reason-only', true)
  assert.equal(res.status, 200)
  text = await res.text()
  assert.match(text, /OK/)
  calls = chats()
  assert.deepEqual(calls.slice(-2).map(c => c.model), ['a-reason-free', 'b-free'])

  const beforeAfter = chats().filter(c => c.model === 'b-free').length
  res = await chat('combo:after-output', true)
  assert.equal(res.status, 200)
  text = await res.text()
  assert.match(text, /PARTIAL/)
  assert.match(text, /after output/)
  calls = chats()
  assert.equal(calls.filter(c => c.model === 'c-free').length, 1)
  assert.equal(calls.filter(c => c.model === 'b-free').length, beforeAfter)

  res = await chat('combo:nonstream', false)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.choices[0].message.content, 'OK')
  calls = chats()
  assert.deepEqual(calls.slice(-2).map(c => c.model), ['d-limit-free', 'b-free'])

  res = await chat('combo:rr', false)
  assert.equal(res.status, 200)
  await res.text()
  res = await chat('combo:rr', false)
  assert.equal(res.status, 200)
  await res.text()
  calls = chats()
  assert.deepEqual(calls.slice(-2).map(c => c.model), ['b-free', 'meta/free'])
})
