// Picker behavior adapted from dsh-our-free-model f1445642, src/core.js:795
// and scripts/picker-test.mjs. Verdicts are specific to this gateway and key.
const TTL_MS = 15 * 60_000
const LIMIT = 2048
const FALLBACK_RETRY_MS = 60_000
const MAX_RETRY_MS = 24 * 60 * 60_000

function retryAt(header, at) {
  const value = String(header ?? '').trim()
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - at
  return at + (Number.isFinite(delay) && delay >= 0 ? Math.min(delay, MAX_RETRY_MS) : FALLBACK_RETRY_MS)
}

export function classify(status, payload) {
  const err = payload?.error ?? payload
  const codes = [err?.code, err?.type].map(x => String(x ?? ''))
  const text = String(err?.message ?? '')
  if (status === 429 || codes.some(code => /^(FreeUsageLimitError|rate_limit)$/i.test(code))) return 'throttled'
  if (codes.some(code => /^FreeTierError$/i.test(code)) || /free tier can only be used from within/i.test(text)) return 'lane-locked'
  if (codes.some(code => /^RegionError$/i.test(code)) || (status === 403 && /not available in your (country|region)/i.test(text))) return 'region-blocked'
  if (status >= 500 || [401, 402, 403, 407, 408, 425].includes(status)) return 'unknown'
  if (status === 404 || ([400, 422].includes(status) && /\b(model\b.*\b(unavailable|not supported|not found)|no such model|unknown model|invalid model)\b/i.test(text))) return 'unavailable'
  if (status >= 200 && status < 300 && !payload?.error && payload?.choices?.some(c => c?.message?.content || c?.message?.tool_calls?.length)) return 'available'
  return 'unknown'
}

export function createAvailability({ now = Date.now, ttlMs = TTL_MS, onChange } = {}) {
  const rows = new Map()
  const notify = () => { if (typeof onChange === 'function') onChange() }
  function record(id, state, startedAt = now(), retryAfter) {
    if (state === 'unknown' || (rows.get(id)?.startedAt ?? -Infinity) > startedAt) return
    const at = now()
    rows.delete(id)
    rows.set(id, { state, startedAt, at, ...(state === 'throttled' ? { retryAt: retryAt(retryAfter, at) } : {}) })
    if (rows.size > LIMIT) rows.delete(rows.keys().next().value)
    notify()
  }
  function get(id) {
    const row = rows.get(id)
    const time = now()
    if (!row || (row.retryAt !== undefined ? time >= row.retryAt : time - row.at >= ttlMs)) return { state: 'unknown', at: null }
    return { state: row.state, at: row.at, ...(row.retryAt !== undefined ? { retryAt: row.retryAt } : {}) }
  }
  function picker(items, { exposeRegion = false } = {}) {
    const refusedAll = items.length > 0 && items.every(m => {
      const state = get(m.id).state
      return state === 'unavailable' || state === 'lane-locked'
    })
    return items.filter(m => {
      if (m.lane === 'combo') return true
      const state = get(m.id).state
      return (state !== 'unavailable' && state !== 'lane-locked' || refusedAll) && (state !== 'region-blocked' || exposeRegion)
    })
  }
  function snapshot() {
    return [...rows.entries()].map(([id, row]) => ({ id, ...row }))
  }
  function restore(list) {
    rows.clear()
    for (const row of Array.isArray(list) ? list : []) {
      if (!row || typeof row.id !== 'string' || typeof row.state !== 'string') continue
      rows.set(row.id, {
        state: row.state,
        startedAt: Number.isFinite(row.startedAt) ? row.startedAt : now(),
        at: Number.isFinite(row.at) ? row.at : now(),
        ...(Number.isFinite(row.retryAt) ? { retryAt: row.retryAt } : {}),
      })
    }
  }
  return { record, get, picker, snapshot, restore }
}

// Observe the same SSE bytes sent to the client; errors take precedence over deltas.
export function createStreamVerdict() {
  let line = '', discard = false, content = false, error = false, order = 'none'
  const decoder = new TextDecoder()
  function parse() {
    if (discard || !line.startsWith('data:')) return
    try {
      const d = JSON.parse(line.slice(5))
      if (d.error || d.type === 'error') {
        error = true
        if (order === 'none') order = 'error'
      }
      if (d.choices?.some(c => c?.delta?.content || c?.delta?.tool_calls?.length)) {
        content = true
        if (order === 'none') order = 'content'
      }
    } catch {}
  }
  function feed(text) {
    const parts = text.split('\n')
    for (let i = 0; i < parts.length; i++) {
      if (!discard) {
        if (line.length + parts[i].length <= 65536) line += parts[i]
        else discard = true
      }
      if (i < parts.length - 1) { parse(); line = ''; discard = false }
    }
  }
  return {
    write(chunk) { feed(decoder.decode(chunk, { stream: true })) },
    outputStarted() { return order === 'content' },
    errored() { return error },
    finish() { feed(decoder.decode()); parse(); return content && !error ? 'available' : 'unknown' },
  }
}
