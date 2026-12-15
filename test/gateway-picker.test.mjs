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
const upstream = globalThis.fetch;
const attempts = new Map();
globalThis.fetch = async (url, options) => {
  if (url === 'https://openrouter.ai/api/v1/models') return Response.json({ data: ['ready','limited','removed'].map(id => ({id, pricing: {prompt:'0', completion:'0'}})) });
  if (url !== 'https://openrouter.ai/api/v1/chat/completions') throw new Error('Unexpected upstream');
  const { model, stream } = JSON.parse(Buffer.from(options.body).toString());
  attempts.set(model, (attempts.get(model) || 0) + 1);
  if (model === 'limited' && attempts.get(model) > 1) throw new Error('Cooling model must not reach upstream again');
  if (model === 'limited') return Response.json({error:{message:'Limited'}}, {status:429,headers:{'retry-after':'20'}});
  if (model === 'removed' && attempts.get(model) === 1) return Response.json({error:{message:'No such model'}}, {status:404});
  if (attempts.get(model) > (model === 'removed' ? 2 : 1)) return Response.json({error:{message:'Unexpected additional inference request'}},{status:500});
  if (stream) return new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\\n\\ndata: [DONE]\\n\\n',{headers:{'content-type':'text/event-stream'}});
  return Response.json({choices:[{message:{content:'OK'}}]});
};`

test('catalog makes no inference calls; explicit probe restores a refused model', { timeout: 15_000 }, async (t) => {
  const reservation = createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const { port } = reservation.address()
  await new Promise(resolve => reservation.close(resolve))
  const base = `http://127.0.0.1:${port}/v1`
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mockUpstream), 'src/gateway.js'], {
    cwd: root, env: {
      ...runEnv, HOST: '127.0.0.1', PORT: String(port), MODELS: '',
      OPENROUTER_API_KEY: 'test-fixture', OPEN_TOKEN_LANES: 'openrouter',
      OPEN_TOKEN_STATE_FILE: '', OPEN_TOKEN_SHORTLIST_FILE: '',
    }, stdio: ['ignore', 'ignore', 'pipe'],
  })
  let logs = ''
  child.stderr.on('data', chunk => { logs += chunk })
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit') } })
  const request = (path, init) => fetch(`${base}/${path}`, { ...init, signal: AbortSignal.timeout(2000) })
  const models = async (all = false) => (await (await request(`models${all ? '?all=1' : ''}`)).json()).data
  for (let i = 0; i < 25 && !logs.includes('listening'); i++) await new Promise(r => setTimeout(r, 40))
  assert.match(logs, /listening/)
  assert.deepEqual((await models()).map(x => x.availability.state), ['unknown','unknown','unknown'])
  const turn = async (model) => {
    const res = await request('chat/completions', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({model, messages:[{role:'user',content:'ping'}]}) })
    await res.text()
    return res
  }
  assert.equal((await turn('ready')).status, 200)
  const limited = await turn('limited')
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get('retry-after'), '20')
  assert.equal((await turn('limited')).status, 429)
  assert.ok((await models()).find(x => x.id === 'limited').availability.retryAt > Date.now())
  assert.equal((await turn('removed')).status, 404)
  assert.deepEqual((await models()).map(x => x.id), ['ready','limited'])
  assert.equal((await models(true)).find(x => x.id === 'removed').availability.state, 'unavailable')
  const probe = spawn(process.execPath, ['scripts/probe-model.mjs', 'removed'], { cwd: root, env: { ...runEnv, OPEN_TOKEN_BASE_URL: base }, stdio: ['ignore','pipe','pipe'] })
  let output = '', errors = ''
  probe.stdout.on('data', chunk => { output += chunk })
  probe.stderr.on('data', chunk => { errors += chunk })
  t.after(() => { if (probe.exitCode === null && probe.signalCode === null) probe.kill() })
  const [code] = await once(probe, 'close')
  assert.equal(code, 0, errors)
  assert.equal(JSON.parse(output).availability.state, 'available')
  assert.ok((await models()).some(x => x.id === 'removed'))
})
