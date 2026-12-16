/**
 * 受限模型的自主恢复探测。
 *
 * 某模型被判为 throttled / quota-exhausted 后，不再等下一次全量扫描或人工探测：
 * 网关在后台按间隔对它发起极短的探测请求，成功即把状态改回 available，让它重新
 * 参与降级链的首选排序。
 *
 * 约束：
 *   - 只有冷却时长在 `probeWithinMs` 内的条目才探（额度墙这类一天级的不去刷上游）；
 *   - 同一时间最多 `concurrency` 个探测，且每条目有最小间隔，避免打爆上游；
 *   - 探测请求与外部请求走同一上游通道，但带 manual 标记，绕过本地冷却拦截。
 *
 * @module src/recovery.js
 */

const DEFAULT_INTERVAL_MS = 5 * 60_000
const DEFAULT_PROBE_WITHIN_MS = 30 * 60_000
const DEFAULT_CONCURRENCY = 2

/**
 * @param {object} options
 * @param {() => Array<{id:string,state:string,retryAt?:number}>} options.candidates 当前状态快照
 * @param {(id:string) => Promise<'available'|'failed'|'missing'>} options.probe 探测一个模型
 * @param {() => number} [options.now]
 * @param {number} [options.intervalMs]
 * @param {number} [options.probeWithinMs]
 * @param {number} [options.concurrency]
 * @param {boolean} [options.enabled]
 */
export function startRecoveryProber({
  candidates,
  probe,
  now = Date.now,
  intervalMs = DEFAULT_INTERVAL_MS,
  probeWithinMs = DEFAULT_PROBE_WITHIN_MS,
  concurrency = DEFAULT_CONCURRENCY,
  enabled = true,
  onResult,
} = {}) {
  if (!enabled || typeof candidates !== 'function' || typeof probe !== 'function') {
    return { stop() {}, runNow: async () => [], stats: () => ({ probed: 0 }) }
  }

  const lastProbeAt = new Map()
  const failureState = new Map()
  const retryable = new Set(['throttled', 'quota-exhausted', 'unknown-failed'])
  let running = false
  let timer = null
  let stopped = false
  const totals = { probed: 0, recovered: 0, failed: 0 }

  function dueEntries() {
    const time = now()
    return candidates().filter(row => {
      if (!row || typeof row.id !== 'string') return false
      if (!retryable.has(row.state)) return false
      // 冷却窗口过长的（如一天的额度墙）不浪费上游请求。
      if (Number.isFinite(row.retryAt) && row.retryAt - time > probeWithinMs) return false
      const failure = failureState.get(row.id)
      if (failure && time < failure.nextAt) return false
      const last = lastProbeAt.get(row.id) ?? 0
      return time - last >= intervalMs
    })
  }

  async function runNow() {
    if (running) return []
    const due = dueEntries()
    if (due.length === 0) return []
    running = true
    const results = []
    try {
      let index = 0
      const worker = async () => {
        while (index < due.length && !stopped) {
          const row = due[index++]
          lastProbeAt.set(row.id, now())
          totals.probed += 1
          let outcome = 'failed'
          try {
            outcome = await probe(row.id)
          } catch {
            outcome = 'failed'
          }
          if (outcome === 'available') {
            failureState.delete(row.id)
            totals.recovered += 1
          } else if (outcome === 'missing') {
            failureState.set(row.id, { count: 99, nextAt: now() + 24 * 60 * 60_000 })
            totals.failed += 1
          } else {
            const previous = failureState.get(row.id)?.count ?? 0
            const count = previous + 1
            const delay = Math.min(intervalMs * 2 ** Math.max(0, count - 1), 60 * 60_000)
            failureState.set(row.id, { count, nextAt: now() + delay })
            totals.failed += 1
          }
          results.push({ id: row.id, outcome })
          if (typeof onResult === 'function') {
            try { onResult({ id: row.id, outcome }) } catch {}
          }
        }
      }
      const workers = Array.from({ length: Math.min(concurrency, due.length) }, worker)
      await Promise.all(workers)
    } finally {
      running = false
    }
    return results
  }

  function schedule() {
    if (stopped) return
    timer = setTimeout(async () => {
      try { await runNow() } catch {}
      schedule()
    }, intervalMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  schedule()

  return {
    runNow,
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
    },
    stats() {
      return { ...totals, tracked: lastProbeAt.size, enabled: true }
    },
  }
}
