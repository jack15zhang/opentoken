// Picker behavior adapted from dsh-our-free-model f1445642, src/core.js:795
// and scripts/picker-test.mjs. Verdicts are specific to this gateway and key.
const TTL_MS = 15 * 60_000
const LIMIT = 2048
const FALLBACK_RETRY_MS = 60_000
const MAX_RETRY_MS = 24 * 60 * 60_000
// 推广额度墙不是限流，重试短窗口没有意义；默认一天后再看。
const QUOTA_MS = 24 * 60 * 60_000

function retryAt(header, at) {
  const value = String(header ?? '').trim()
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - at
  return at + (Number.isFinite(delay) && delay >= 0 ? Math.min(delay, MAX_RETRY_MS) : FALLBACK_RETRY_MS)
}

export function classify(status, payload) {
  const err = payload?.error ?? payload
  const codes = [err?.code, err?.type].map(x => String(x ?? ''))
  const text = String(err?.message ?? '')
  // Kilo/OpenCode 的推广额度墙：按模型计数已满，长时间不可再试，与 429 的短冷却分开。
  if (codes.some(code => /^(PROMOTION_MODEL_LIMIT_REACHED|promotion_model_limit_reached|FreeUsageLimitExceeded)$/i.test(code))
      || /promotion model limit (has been )?reached/i.test(text)) return 'quota-exhausted'
  if (status === 429 || codes.some(code => /^(FreeUsageLimitError|rate_limit)$/i.test(code))) return 'throttled'
  if (codes.some(code => /^FreeTierError$/i.test(code)) || /free tier can only be used from within/i.test(text)) return 'lane-locked'
  if (codes.some(code => /^RegionError$/i.test(code)) || (status === 403 && /not available in your (country|region)/i.test(text))) return 'region-blocked'
  if (status >= 500 || [401, 402, 403, 407, 408, 425].includes(status)) return 'unknown'
  // 400 基本是请求形状/模型能力不匹配；422 也能是参数问题，故仅当报错文本指向模型本身时才判不可用。
  const modelUnavailable = /\b(model\b.*\b(unavailable|not supported|not found|does not exist)|no such model|unknown model|invalid model|model_not_found)\b/i.test(text)
  if (status === 404 || status === 400 || (status === 422 && modelUnavailable)) return 'unavailable'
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
    // quota-exhausted 的窗口远长于普通 429：默认一天，上游给了更长的 Retry-After 则取较大值。
    const retry = state === 'throttled'
      ? retryAt(retryAfter, at)
      : state === 'quota-exhausted'
        ? at + Math.max(QUOTA_MS, retryAt(retryAfter, at) - at)
        : undefined
    rows.set(id, { state, startedAt, at, ...(retry !== undefined ? { retryAt: retry } : {}) })
    if (rows.size > LIMIT) rows.delete(rows.keys().next().value)
    notify()
  }
  function get(id) {
    const row = rows.get(id)
    const time = now()
    if (!row || (row.retryAt !== undefined ? time >= row.retryAt : time - row.at >= ttlMs)) return { state: 'unknown', at: null }
    return { state: row.state, at: row.at, ...(row.retryAt !== undefined ? { retryAt: row.retryAt } : {}) }
  }
  /**
   * 观测健康（供 combo smart 排序）：冷却窗口按 retryAt 判定，失败次数作为惩罚分。
   * 不改变 picker 的可见性语义，只读。
   */
  function health(id, now = Date.now()) {
    const row = rows.get(id)
    if (!row) return { blockedUntil: 0, penalty: 0 }
    const blockedUntil = row.retryAt !== undefined && row.retryAt > now ? row.retryAt : 0
    const penalty = row.state === 'throttled' ? 1
      : row.state === 'quota-exhausted' ? 3
        : row.state === 'lane-locked' || row.state === 'region-blocked' ? 2 : 0
    return { blockedUntil, penalty }
  }
  function healthMap(ids, now = Date.now()) {
    const out = {}
    for (const id of ids) out[id] = health(id, now)
    return out
  }
  function picker(items, { exposeRegion = false } = {}) {
    const refusedAll = items.length > 0 && items.every(m => {
      const state = get(m.id).state
      return state === 'unavailable' || state === 'lane-locked' || state === 'quota-exhausted'
    })
    return items.filter(m => {
      if (m.lane === 'combo') return true
      const state = get(m.id).state
      const refused = state === 'unavailable' || state === 'lane-locked' || state === 'quota-exhausted'
      return (!refused || refusedAll) && (state !== 'region-blocked' || exposeRegion)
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
  return { record, get, health, healthMap, picker, snapshot, restore }
}

// Observe the same SSE bytes sent to the client; errors take precedence over deltas.
export function createStreamVerdict() {
  // pending：上游已发出普通 delta、但还没产出可交付正文；遇到正常结束帧即视为已交付，
  // 否则（中途报错/断流）仍可安全换下一个成员。
  let line = '', discard = false, content = false, reasoning = false, error = false, order = 'none'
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
      if (d.choices?.some(c => c?.delta?.reasoning_content)) reasoning = true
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
    finish() {
      feed(decoder.decode()); parse()
      if (error) return 'unknown'
      return content || reasoning ? 'available' : 'unknown'
    },
    claimed() { return content || reasoning },
  }
}
