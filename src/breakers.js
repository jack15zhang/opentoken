/**
 * 免费车道断路器（对齐上游 f1445642）：
 *   - OpenCode 免费车道按出口/IP 记额度；一次真实 429 开窗。
 *   - 未给 Retry-After 时默认 6 小时；给了则取该值并封顶 30 分钟。
 *   - 403 FreeTierError 是独立的车道锁（client gate），不按普通模型故障处理。
 *   - 窗口内本地直接拒绝新回合，不再请求上游；手动探测由调用方显式放行。
 *
 * Kilo 的 429 只按模型冷却，不使用本模块的车道断路器。
 *
 * @module src/breakers.js
 */

const DEFAULT_RETRY_MS = 6 * 60 * 60 * 1000
const MAX_PROVIDER_RETRY_MS = 30 * 60 * 1000

/** 解析 Retry-After 头为毫秒；无法解析返回 null。 */
export function retryDelayMs(header, at = Date.now()) {
  const value = String(header ?? '').trim()
  if (value === '') return null
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - at
  return Number.isFinite(delay) && delay >= 0 ? delay : null
}

/** 上游 laneWindowFor：无值默认 6h，有值封顶 30m。 */
export function laneWindowMs(providerRetryAfterMs) {
  const asked = Number(providerRetryAfterMs)
  if (!Number.isFinite(asked) || asked <= 0) return DEFAULT_RETRY_MS
  return Math.min(Math.trunc(asked), MAX_PROVIDER_RETRY_MS)
}

export function createLaneBreakers({ now = Date.now, onChange } = {}) {
  const rows = new Map()
  const notify = () => { if (typeof onChange === 'function') onChange() }

  function get(lane) {
    const row = rows.get(lane)
    if (!row) return { state: 'ok' }
    if (row.state === 'quota' && now() >= row.retryAt) {
      rows.delete(lane)
      notify()
      return { state: 'ok' }
    }
    return { ...row }
  }

  function trip(lane, { at = now(), retryAfter, message = '' } = {}) {
    const delay = retryDelayMs(retryAfter, at)
    const windowMs = delay !== null && delay > 0 ? laneWindowMs(delay) : laneWindowMs(null)
    rows.set(lane, {
      state: 'quota',
      at,
      retryAt: at + windowMs,
      message: String(message || 'free usage limit reached').slice(0, 300),
    })
    notify()
  }

  function lock(lane, { message = '', at = now() } = {}) {
    rows.set(lane, {
      state: 'locked',
      at,
      message: String(message || 'free tier is locked for this client').slice(0, 300),
    })
    notify()
  }

  function clear(lane) {
    if (!rows.has(lane)) return
    rows.delete(lane)
    notify()
  }

  function snapshot() {
    return [...rows.entries()].map(([lane, row]) => ({ lane, ...row }))
  }

  function restore(list) {
    rows.clear()
    for (const row of Array.isArray(list) ? list : []) {
      if (!row || typeof row.lane !== 'string') continue
      if (row.state !== 'quota' && row.state !== 'locked') continue
      if (row.state === 'quota' && !Number.isFinite(row.retryAt)) continue
      rows.set(row.lane, {
        state: row.state,
        at: Number.isFinite(row.at) ? row.at : now(),
        ...(row.state === 'quota' ? { retryAt: row.retryAt } : {}),
        message: typeof row.message === 'string' ? row.message.slice(0, 300) : '',
      })
    }
  }

  return { get, trip, lock, clear, snapshot, restore }
}
