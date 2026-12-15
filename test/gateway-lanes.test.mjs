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
const readLog = () => { try { return fs.readFileSync(logFile, 'utf8').trim().split('\\n').filter(Boolean).map(JSON.parse); } catch { return []; } };
const append = row => fs.appendFileSync(logFile, JSON.stringify(row) + '\\n');
globalThis.fetch = async (url, options = {}) => {
  url = String(url);
  const method = options.method || 'GET';
  const bodyText = typeof options.body === 'string' ? options.body : '';
  let body = null;
  try { body = bodyText ? JSON.parse(bodyText) : null; } catch {}
  append({ url, method, model: body?.model || null, auth: options.headers?.authorization || null,
    xTitle: options.headers?.['x-title'] || null, referer: options.headers?.['http-referer'] || null });
  if (method === 'GET' && url === 'https://openrouter.ai/api/v1/models') {
    return Response.json({ data: [
      { id: 'meta/free', pricing: { prompt: '0', completion: '0' } },
      { id: 'muse/free', pricing: { prompt: '0', completion: '0' } },
    ] });
  }
  if (method === 'GET' && url === 'https://opencode.ai/inference/v1/models') {
    const zero = { text: { input: { price: 0 }, output: { price: 0 } } };
    return Response.json({ data: [
      { id: 'oc-ok-free', name: 'OC OK', cost: zero, limit: { context: 64000, output: 8192 }, capabilities: { tools: { supported: true } } },
      { id: 'oc-limit-free', name: 'OC Limit', cost: zero, limit: { context: 64000, output: 8192 } },
      { id: 'oc-lock-free', name: 'OC Lock', cost: zero, limit: { context: 64000, output: 8192 } },
      { id: 'paid-model', name: 'Paid', cost: { text: { input: { price: 1 }, output: { price: 2 } } } },
    ] });
  }
  if (method === 'GET' && url === 'https://ai-gateway.kilo.ai/api/v1/models') {
    return Response.json({ data: [
      { id: 'kilo-auto/free', name: 'Kilo: Auto Free (free)', isFree: true, context_length: 256000, pricing: { prompt: '0', completion: '0' }, supported_parameters: ['tools'], mayTrainOnYourPrompts: true },
      { id: 'paid/model', name: 'Paid', isFree: false, pricing: { prompt: '1', completion: '2' } },
    ] });
  }
  if (method === 'POST' && url === 'https://opencode.ai/inference/openai/v1/chat/completions') {
    if (body?.model === 'oc-lock-free') return Response.json({ error: { type: 'FreeTierError', message: 'free tier locked' } }, { status: 403 });
    if (body?.model === 'oc-limit-free') {
      const count = readLog().filter(r => r.model === 'oc-limit-free').length;
      if (count <= 1) return Response.json({ error: { type: 'FreeUsageLimitError', message: 'limit' } }, { status: 429, headers: { 'retry-after': '120' } });
      return Response.json({ choices: [{ message: { content: 'OK' } }] });
    }
    return Response.json({ choices: [{ message: { content: 'OK' } }] });
  }
  if (method === 'POST' && url === 'https://ai-gateway.kilo.ai/api/v1/chat/completions') {
    return Response.json({ choices: [{ message: { content: 'OK' } }] });
  }
  if (method === 'POST' && url === 'https://openrouter.ai/api/v1/chat/completions') {
    // 只有 meta 模型限流，muse 始终正常：用于验证 OpenRouter 的 429 不会锁整条车道。
    if (body?.model === 'meta/free') return Response.json({ error: { message: 'rate limited', type: 'rate_limit' } }, { status: 429, headers: { 'retry-after': '60' } });
    return Response.json({ choices: [{ message: { content: 'OK' } }] });
  }
  return Response.json({ choices: [{ message: { content: 'OK' } }] });
};`

async function freePort() {
  const reservation = createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const { port } = reservation.address()
  await new Promise(resolve => reservation.close(resolve))
  return port
}

async function startGateway(t, { stateFile, attemptsFile, apiKey = '' }) {
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const base = `${origin}/v1`
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mockUpstream), 'src/gateway.js'], {
    cwd: root,
    env: {
      ...runEnv,
      HOST: '127.0.0.1', PORT: String(port), MODELS: '',
      OPENROUTER_API_KEY: apiKey, OPEN_TOKEN_LANES: '',
      OPEN_TOKEN_STATE_FILE: stateFile,
      OPEN_TOKEN_SHORTLIST_FILE: '',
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
  const request = (route, init) => fetch(`${base}/${route}`, { ...init, signal: AbortSignal.timeout(3000) })
  const jsonRequest = async (model, extraHeaders = {}) => {
    const res = await request('chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...extraHeaders },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }] }),
    })
    return { res, body: await res.json() }
  }
  return { child, base, origin, request, jsonRequest }
}

test('keyless lanes route, trip the OpenCode lane breaker, persist across restart, and allow an explicit manual probe', { timeout: 25_000 }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'open-token-test-'))
  const stateFile = path.join(tmp, 'state.json')
  const attemptsFile = path.join(tmp, 'attempts.jsonl')
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const first = await startGateway(t, { stateFile, attemptsFile })

  const catalog = await (await first.request('models')).json()
  const ids = catalog.data.map(m => m.id)
  assert.deepEqual(ids.sort(), [
    'kilo/kilo-auto/free',
    'meta/free',
    'muse/free',
    'opencode/oc-limit-free',
    'opencode/oc-lock-free',
    'opencode/oc-ok-free',
  ])
  assert.ok(catalog.data.find(m => m.id === 'kilo/kilo-auto/free').privacy.may_train_on_prompts)
  assert.equal(catalog.data.find(m => m.id === 'opencode/oc-ok-free').capabilities.tools, true)

  const attempts = () => fs.existsSync(attemptsFile)
    ? fs.readFileSync(attemptsFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    : []
  assert.ok(attempts().every(r => r.method === 'GET' && r.url.endsWith('/models')))

  const ok = await first.jsonRequest('opencode/oc-ok-free')
  assert.equal(ok.res.status, 200)
  const okAttempt = attempts().findLast(r => r.model === 'oc-ok-free')
  assert.equal(okAttempt.auth, 'Bearer public')
  assert.equal(okAttempt.url, 'https://opencode.ai/inference/openai/v1/chat/completions')

  const kilo = await first.jsonRequest('kilo/kilo-auto/free')
  assert.equal(kilo.res.status, 200)
  const kiloAttempt = attempts().findLast(r => r.model === 'kilo-auto/free')
  assert.equal(kiloAttempt.auth, null)
  assert.equal(kiloAttempt.xTitle, 'Open Token')
  assert.equal(kiloAttempt.referer, 'https://kilo.ai/')

  const limited = await first.jsonRequest('opencode/oc-limit-free')
  assert.equal(limited.res.status, 429)
  assert.equal(limited.res.headers.get('retry-after'), '120')
  assert.equal(limited.body.error.type, 'FreeUsageLimitError')

  const blocked = await first.jsonRequest('opencode/oc-ok-free')
  assert.equal(blocked.res.status, 429)
  assert.equal(blocked.body.error.code, 'lane_cooldown')
  assert.equal(attempts().filter(r => r.model === 'oc-ok-free').length, 1)
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(state.laneBreakers.find(b => b.lane === 'opencode').state, 'quota')
  assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600)
  assert.ok(!fs.readFileSync(stateFile, 'utf8').includes('sk-or'))

  first.child.kill()
  await once(first.child, 'exit')
  const second = await startGateway(t, { stateFile, attemptsFile })
  const afterRestart = await second.jsonRequest('opencode/oc-ok-free')
  assert.equal(afterRestart.res.status, 429)
  assert.equal(afterRestart.body.error.code, 'lane_cooldown')
  assert.equal(attempts().filter(r => r.model === 'oc-ok-free').length, 1)

  const manual = await second.jsonRequest('opencode/oc-limit-free', { 'x-open-token-manual-probe': '1' })
  assert.equal(manual.res.status, 200)
  assert.equal(manual.body.choices[0].message.content, 'OK')
  assert.equal(attempts().filter(r => r.model === 'oc-limit-free').length, 2)
  const recovered = await second.jsonRequest('opencode/oc-ok-free')
  assert.equal(recovered.res.status, 200)

  const locked = await second.jsonRequest('opencode/oc-lock-free')
  assert.equal(locked.res.status, 403)
  assert.equal(locked.body.error.type, 'FreeTierError')
  const lockedAgain = await second.jsonRequest('opencode/oc-ok-free')
  assert.equal(lockedAgain.res.status, 403)
  assert.equal(lockedAgain.body.error.code, 'lane_locked')
  assert.equal(attempts().filter(r => r.model === 'oc-ok-free').length, 2)
  const manualRecover = await second.jsonRequest('opencode/oc-ok-free', { 'x-open-token-manual-probe': '1' })
  assert.equal(manualRecover.res.status, 200)
  const normalAfterLock = await second.jsonRequest('opencode/oc-ok-free')
  assert.equal(normalAfterLock.res.status, 200)

  const health = await (await fetch(`${second.origin}/healthz`)).json()
  assert.equal(health.state_file, 'enabled')
  assert.deepEqual(health.lane_breakers.opencode, { state: 'ok' })
})
