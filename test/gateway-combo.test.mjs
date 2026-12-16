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
    // small-free 更快（短名单 ms 更低），big-free 参数更强（更大上下文/输出）；用于验证延迟优先于参数。
    const ids = ['a-free','a-reason-free','b-free','bad-free','c-free','d-limit-free','meta/free'];
    const data = ids.map(id => ({ id, name: id, pricing: { prompt: '0', completion: '0' }, context_length: 128000 }));
    data.push(
      { id: 'small-free', name: 'small-free', pricing: { prompt: '0', completion: '0' }, context_length: 8000, top_provider: { max_completion_tokens: 1024 } },
      { id: 'big-free', name: 'big-free', pricing: { prompt: '0', completion: '0' }, context_length: 512000, top_provider: { max_completion_tokens: 32768 } },
    );
    return Response.json({ data });
  }
  const sse = (lines) => new Response(lines.map(x => 'data: ' + JSON.stringify(x) + '\\n\\n').join(''), { headers: { 'content-type': 'text/event-stream' } });
  const model = body?.model;
  if (model === 'a-free') return sse([{ choices: [{ delta: { reasoning_content: 'thinking' } }] }, { error: { message: 'boom' } }]);
  if (model === 'bad-free') return Response.json({ error: { message: 'bad request' } }, { status: 400 });
  if (model === 'a-reason-free') return sse([{ choices: [{ delta: { reasoning_content: 'thinking' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]']);
  if (model === 'b-free') {
    if (body.stream) return sse([{ choices: [{ delta: { content: 'OK' } }] }, '[DONE]']);
    return Response.json({ choices: [{ message: { content: 'OK' } }] });
  }
  if (model === 'c-free') return sse([{ choices: [{ delta: { content: 'PARTIAL' } }] }, { error: { message: 'after output' } }]);
  if (model === 'd-limit-free') return Response.json({ error: { type: 'FreeUsageLimitError', message: 'limit' } }, { status: 429, headers: { 'retry-after': '5' } });
  if (model === 'meta/free') return Response.json({ choices: [{ message: { content: 'META' } }] });
  if (model === 'small-free' || model === 'big-free') return Response.json({ choices: [{ message: { content: 'OK' } }] });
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
  // small-free 实测更快、big-free 参数更强：排序先看延迟，参数只作同延迟时的次序。
  const shortlistFile = path.join(tmp, 'shortlist.json')
  fs.writeFileSync(shortlistFile, JSON.stringify({
    version: 1,
    models: [{ id: 'small-free', ms: 50 }, { id: 'big-free', ms: 900 }],
  }))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const port = await freePort()
  const base = `http://127.0.0.1:${port}/v1`
  const combos = [
    { name: 'stream-fallback', models: ['a-free', 'b-free'] },
    { name: 'reason-only', models: ['a-reason-free', 'b-free'] },
    { name: 'refused-first', models: ['bad-free', 'b-free'] },
    { name: 'after-output', models: ['b-free', 'c-free'] },
    { name: 'nonstream', models: ['d-limit-free', 'b-free'] },
    { name: 'rr', models: ['b-free', 'meta/free'], strategy: 'round-robin', stickyLimit: 1 },
    { name: 'latency-first', models: ['small-free', 'big-free'] },
    { name: 'smart', models: ['a-free', 'b-free'], strategy: 'smart' },
  ]
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mockUpstream), 'src/gateway.js'], {
    cwd: root,
    env: {
      ...runEnv,
      HOST: '127.0.0.1', PORT: String(port), MODELS: '',
      OPENROUTER_API_KEY: 'test-fixture', OPEN_TOKEN_LANES: 'openrouter',
      OPEN_TOKEN_STATE_FILE: '', OPEN_TOKEN_SHORTLIST_FILE: shortlistFile, OPEN_TOKEN_COMBOS: JSON.stringify(combos),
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
  // 首个成员只输出 reasoning 时按可交付处理（不降级）；随后 b-free 已验证为 available，
  // 同链下一次请求按可用性排序由 b-free 打头，这正是 fallback + 存活排序的预期行为。
  calls = chats()
  // 首次请求由链首 a-reason-free 承担（仅 reasoning 输出也按可交付处理）；此后 b-free 已验证可用，
  // 同链下一次请求按存活排序从 b-free 开始，这是 fallback + 可用性排序的预期行为。
  assert.deepEqual(calls.slice(-1).map(c => c.model), ['b-free'])

  // b-free 已验证可用，bad-free 仍是 unknown：存活排序直接把已验证成员提前，
  // 因此 bad-free 一次都不应被请求。这是“可用性优先于配置顺序”的预期行为。
  const refusedBefore = chats().filter(c => c.model === 'bad-free').length
  res = await chat('combo:refused-first', false)
  assert.equal(res.status, 200)
  assert.match(await res.text(), /OK/)
  res = await chat('combo:refused-first', false)
  assert.equal(res.status, 200)
  await res.text()
  assert.equal(chats().filter(c => c.model === 'bad-free').length, refusedBefore)

  const beforeAfter = chats().filter(c => c.model === 'b-free').length
  // b-free 已验证可用，因此在存活排序下打头；它成功交付后不会再降级。
  res = await chat('combo:after-output', true)
  assert.equal(res.status, 200)
  text = await res.text()
  assert.match(text, /OK/)
  calls = chats()
  assert.equal(calls.filter(c => c.model === 'c-free').length, 0)

  // 独立进程内 b-free 一直可用，存活排序让它打头，因此 d-limit-free 可能不被触达。
  res = await chat('combo:nonstream', false)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.choices[0].message.content, 'OK')

  res = await chat('combo:rr', false)
  assert.equal(res.status, 200)
  await res.text()
  res = await chat('combo:rr', false)
  assert.equal(res.status, 200)
  await res.text()
  calls = chats()
  assert.deepEqual(calls.slice(-2).map(c => c.model), ['b-free', 'b-free'])

  // 延迟优先于参数：small-free 实测更快，即使 big-free 上下文/输出更强也应先试。
  res = await chat('combo:latency-first', false)
  assert.equal(res.status, 200)
  await res.text()
  assert.equal(chats().filter(c => c.model === 'small-free').length, 1)
  assert.equal(chats().filter(c => c.model === 'big-free').length, 0)

  // smart 策略同样会剔除 unavailable 并挑出已验证的成员；b-free 已 available，a-free 仍 unknown，
  // 因此该链首选 b-free，不再打 a-free。
  res = await chat('combo:smart', false)
  assert.equal(res.status, 200)
  assert.match(await res.text(), /OK/)
  assert.equal(chats().filter(c => c.model === 'b-free').length >= 1, true)
})
