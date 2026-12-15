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
const startedAt = Date.now()
let firstEventAt = null
let streamed = ''
const decoder = new TextDecoder()
for await (const chunk of response.body) {
  if (firstEventAt === null) firstEventAt = Date.now()
  streamed += decoder.decode(chunk, { stream: true })
}
streamed += decoder.decode()
const finishedAt = Date.now()
const events = []
let usage = null
let content = ''
for (const line of streamed.split('\n')) {
  if (!line.startsWith('data:')) continue
  const raw = line.slice(5).trim()
  if (raw === '' || raw === '[DONE]') continue
  try {
    const data = JSON.parse(raw)
    events.push(data)
    if (data?.usage) usage = data.usage
    for (const choice of data?.choices ?? []) {
      if (typeof choice?.delta?.content === 'string') content += choice.delta.content
    }
  } catch {}
}
const { availability } = await find('models?all=1') ?? {}
const outputTokens = Number(usage?.completion_tokens) || null
const generationMs = firstEventAt === null ? null : finishedAt - firstEventAt
console.log(JSON.stringify({
  model,
  httpStatus: response.status,
  availability,
  elapsedMs: finishedAt - startedAt,
  firstEventMs: firstEventAt === null ? null : firstEventAt - startedAt,
  outputTokens,
  tokensPerSec: outputTokens !== null && generationMs ? Number((outputTokens / (generationMs / 1000)).toFixed(2)) : null,
  contentChars: content.length,
  events: events.length,
}))
if (availability?.state !== 'available') process.exitCode = 1
