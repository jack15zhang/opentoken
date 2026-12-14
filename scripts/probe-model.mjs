#!/usr/bin/env node
// An explicit invocation makes one inference request, with no automatic retry.
const [model, ...extra] = process.argv.slice(2)
if (!model || extra.length) {
  console.error('Usage: npm run probe -- <model-id>')
  process.exit(2)
}
const base = process.env.OPEN_TOKEN_BASE_URL || 'http://127.0.0.1:8799/v1'
const url = new URL(base)
if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.protocol !== 'http:' || url.username || url.password || url.search || url.hash) throw new Error('Use a loopback HTTP gateway URL')
const endpoint = path => `${url.href.replace(/\/+$/, '')}/${path}`
const request = async (path, options = {}) => fetch(endpoint(path), { ...options, redirect: 'error', signal: AbortSignal.timeout(45_000) })
const find = async (path) => {
  const response = await request(path)
  if (!response.ok) throw new Error(`Model catalog unavailable (HTTP ${response.status})`)
  return (await response.json()).data.find(row => row.id === model)
}
const candidate = await find('models?all=1')
if (!candidate || candidate.pricing?.prompt !== 0 || candidate.pricing?.completion !== 0) throw new Error('Model is not explicitly zero-priced in the gateway catalog')
const response = await request('chat/completions', {
  method: 'POST', headers: {
    'content-type': 'application/json',
    // Explicit human-invoked probe: allowed through model/lane cooldowns.
    'x-open-token-manual-probe': '1',
  },
  body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 16, stream: true }),
})
if (!response.body) throw new Error('No response body')
for await (const _ of response.body) { /* drain: gateway records the full-stream verdict */ }
const { availability } = await find('models?all=1') ?? {}
console.log(JSON.stringify({ model, httpStatus: response.status, availability }))
if (availability?.state !== 'available') process.exitCode = 1
