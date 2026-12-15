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
globalThis.fetch = async (url, options = {}) => {
  url = String(url);
  if ((options.method || 'GET') === 'GET') {
    return Response.json({ data: ['aa-free','zz-region-free'].map(id => ({ id, name: id, pricing: { prompt: '0', completion: '0' } })) });
  }
  const body = JSON.parse(Buffer.from(options.body).toString());
  if (body.model === 'zz-region-free') {
    return Response.json({ error: { type: 'RegionError', message: 'not available in your region' } }, { status: 403 });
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

test('models view supports region exposure and explicit sorting', { timeout: 15_000 }, async (t) => {
  const port = await freePort()
  const base = `http://127.0.0.1:${port}/v1`
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mockUpstream), 'src/gateway.js'], {
    cwd: root,
    env: {
      ...runEnv, HOST: '127.0.0.1', PORT: String(port), MODELS: '',
      OPENROUTER_API_KEY: 'test-fixture', OPEN_TOKEN_LANES: 'openrouter', OPEN_TOKEN_STATE_FILE: '', OPEN_TOKEN_SHORTLIST_FILE: '',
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
  const request = (path, init) => fetch(`${base}/${path}`, { ...init, signal: AbortSignal.timeout(3000) })

  const region = await request('chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'zz-region-free', messages: [{ role: 'user', content: 'ping' }] }),
  })
  assert.equal(region.status, 403)

  let rows = (await (await request('models')).json()).data
  assert.deepEqual(rows.map(r => r.id), ['aa-free'])

  rows = (await (await request('models?region=1')).json()).data
  assert.ok(rows.some(r => r.id === 'zz-region-free' && r.group === 'region-limited'))

  rows = (await (await request('models?sort=name&region=1')).json()).data
  assert.deepEqual(rows.map(r => r.id), ['aa-free', 'zz-region-free'])

  rows = (await (await request('models?sort=availability&region=1')).json()).data
  assert.equal(rows[0].id, 'aa-free')
})
