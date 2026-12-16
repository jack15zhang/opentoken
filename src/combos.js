/**
 * 命名降级链：`combo:<name>` 是一个虚拟模型。
 *
 * 已实现策略：
 *   - fallback: 每次都从链首开始。
 *   - round-robin: 按 stickyLimit 轮换起点（游标只在内存中）。
 *   - smart: 按观测到的健康状态（可用/冷却/惩罚）与配额窗口重置时间排序；stickyLimit
 *     可让健康的首选多轮保持，以维持提示缓存。
 *   - usage: 优先用量最少（unused 视为未知）的成员。
 *   - pace: 优先配额消耗节奏（剩余百分比/剩余小时）最高的成员。
 *
 * smart / usage / pace 只依赖调用方传入的 quota / health / usage 读数；读数缺失
 * 时按成员顺序稳定排序。
 *
 * 链容量取各成员交集：上下文与最大输出取最小值；视觉/推理只要至少一个成员
 * 支持即可广播（实际请求按成员能力过滤/尝试，见上游 f1445642 src/combos.js）。
 *
 * @module src/combos.js
 */

import { createHash } from 'node:crypto'

export const COMBO_CHANNEL = 'combo'
export const COMBO_PREFIX = 'combo:'
export const COMBO_STRATEGIES = ['fallback', 'round-robin', 'smart', 'usage', 'pace']

const rotation = new Map()
const smartStarts = new Map()

// 配额读数超过 15 分钟视为过期（与上游 quotaReadings 一致）。
const QUOTA_FRESH_MS = 15 * 60_000

/**
 * 从一组配额窗口里取有效读数；只接受已检查且状态 ok/available 的条目。
 */
export function quotaReadings(quota, now = Date.now()) {
  const checked = Date.parse(quota?.checkedAt ?? '')
  if (!quota || !['ok', 'available'].includes(quota.status) || !Number.isFinite(checked)
      || now - checked > QUOTA_FRESH_MS || checked > now + 60_000) return []
  return (Array.isArray(quota.windows) ? quota.windows : []).filter(window => {
    const reset = Date.parse(window?.resetsAt ?? '')
    return typeof window?.remainingPercent === 'number' && window.remainingPercent >= 0
      && window.remainingPercent <= 100 && (!Number.isFinite(reset) || reset > now)
  })
}

export const isComboEntry = (entry) =>
  entry?.lane === COMBO_CHANNEL && Array.isArray(entry.combo)

export function comboId(name) {
  const normalized = String(name ?? '').trim().toLowerCase()
  if (normalized === '') return ''
  const slug = normalized
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  const identity = slug && !/[^\x20-\x7e]/.test(normalized)
    ? slug
    : `${slug || 'u'}-${createHash('sha256').update(normalized).digest('hex').slice(0, 16)}`
  return `${COMBO_PREFIX}${identity}`
}

/** 读取并规范化 combo 配置（数组或 {combos:[...]}）。 */
export function normalizeCombos(raw) {
  const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.combos) ? raw.combos : []
  const seen = new Set()
  const out = []
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue
    const explicit = typeof row.id === 'string'
      && (row.id.startsWith(COMBO_PREFIX) || row.id.startsWith('open-token:'))
    let id = explicit ? row.id.trim() : comboId(row.name ?? row.id)
    if (id === '' || (explicit && seen.has(id))) continue
    if (!explicit && seen.has(id)) {
      const hash = createHash('sha256')
        .update(String(row.name ?? row.id ?? '').trim().toLowerCase())
        .digest('hex').slice(0, 8)
      for (let collision = 0; seen.has(id); collision++) {
        id = `${id}-${hash}${collision === 0 ? '' : `-${collision + 1}`}`
      }
    }
    const models = [...new Set((Array.isArray(row.models) ? row.models : [])
      .map(value => String(value ?? '').trim())
      .filter(value => value !== '' && value !== id))]
    if (models.length === 0) continue
    seen.add(id)
    out.push({
      id,
      name: String(row.name ?? '').trim() || id.slice(COMBO_PREFIX.length),
      models,
      strategy: COMBO_STRATEGIES.includes(row.strategy) ? row.strategy : 'fallback',
      stickyLimit: Number.isFinite(Number(row.stickyLimit)) && Number(row.stickyLimit) > 0
        ? Math.trunc(Number(row.stickyLimit)) : 1,
      enabled: row.enabled !== false,
    })
  }
  return out
}

/** 把成员组合展开为实际存在的叶子模型；丢弃当前目录不存在的成员。 */
export function buildComboCatalog(combos, catalog) {
  const byId = new Map()
  for (const entry of catalog) if (!isComboEntry(entry)) byId.set(entry.id, entry)
  const definitions = new Map(combos.map(combo => [combo.id, combo]))
  const built = new Map()
  const resolving = new Set()

  const resolve = (combo) => {
    if (built.has(combo.id)) return built.get(combo.id)
    if (combo.enabled === false || resolving.has(combo.id)) return null
    resolving.add(combo.id)
    const members = []
    const seen = new Set()
    const push = (entry) => {
      if (!entry || seen.has(entry.id)) return
      seen.add(entry.id)
      members.push(entry)
    }
    for (const id of combo.models) {
      if (byId.has(id)) {
        push(byId.get(id))
        continue
      }
      const nested = definitions.get(id)
      if (!nested) continue
      const child = resolve(nested)
      if (child) for (const memberId of child.combo) {
        const member = byId.get(memberId)
        if (member) push(member)
      }
    }
    resolving.delete(combo.id)
    if (members.length === 0) return null
    const context = Math.min(...members.map(m => m.context ?? 131072))
    const maxOutput = Math.min(...members.map(m => m.maxOutput ?? 32768))
    const prices = members.map(m => m.price?.input)
    const allZero = prices.every(p => p === 0)
    const entry = {
      id: combo.id,
      upstreamId: null,
      lane: COMBO_CHANNEL,
      name: combo.name,
      combo: members.map(m => m.id),
      strategy: combo.strategy,
      stickyLimit: combo.stickyLimit,
      context,
      maxOutput,
      price: { input: allZero ? 0 : null, output: allZero ? 0 : null },
      free: allZero,
      vision: members.some(m => m.vision === true),
      reasoning: members.some(m => m.reasoning === true),
      tools: members.every(m => m.tools === true),
      wire: 'chat',
      mayTrainOnYourPrompts: members.some(m => m.mayTrainOnYourPrompts === true),
    }
    built.set(combo.id, entry)
    return entry
  }

  const out = []
  for (const combo of combos) {
    const entry = resolve(combo)
    if (entry) out.push(entry)
  }
  return out
}

/**
 * 解析一次请求使用的成员顺序。`peek` 不推进 round-robin 游标。
 */
export function comboChain(entry, catalog, options = {}) {
  const ids = Array.isArray(entry?.combo) ? entry.combo : []
  const byId = new Map(catalog.map(row => [row.id, row]))
  const seen = new Set()
  let members = ids.map(id => byId.get(id)).filter(row => row && !isComboEntry(row))
    .filter(row => { if (seen.has(row.id)) return false; seen.add(row.id); return true })
  if (members.length <= 1) return members

  if (['smart', 'usage', 'pace'].includes(entry.strategy)) {
    const now = Number.isFinite(options.now) ? options.now : Date.now()
    const score = (row, index) => {
      const windows = quotaReadings(options.quota?.[row.id], now)
      const health = options.health?.[row.id]
      const cooling = Number.isFinite(health?.blockedUntil) && health.blockedUntil > now
      const penalty = Number.isFinite(health?.penalty) ? health.penalty : 0
      const exhausted = windows.some(window => window.remainingPercent <= 0)
      const resets = windows.filter(window => window.remainingPercent > 0)
        .map(window => Date.parse(window.resetsAt ?? '')).filter(Number.isFinite)
      const reset = resets.length ? Math.min(...resets) : Number.POSITIVE_INFINITY
      const weekly = windows.find(window => window.kind === 'weekly' || window.windowSeconds === 604800)
      const hours = weekly ? (Date.parse(weekly.resetsAt ?? '') - now) / 3_600_000 : NaN
      const pace = weekly && Number.isFinite(hours) && hours > 0
        ? weekly.remainingPercent / Math.max(hours, 1 / 60) : null
      const use = options.usage?.[row.id]
      const usage = typeof use === 'number' && Number.isFinite(use) && use >= 0 ? use : null
      return { row, index, exhausted, cooling, penalty, known: windows.length > 0, reset, pace, usage }
    }
    const sorted = members.map(score).sort((left, right) => {
      if (left.exhausted !== right.exhausted) return left.exhausted ? 1 : -1
      if (left.cooling !== right.cooling) return left.cooling ? 1 : -1
      if (entry.strategy === 'smart' && left.penalty !== right.penalty) return left.penalty - right.penalty
      if (entry.strategy === 'usage') {
        if ((left.usage !== null) !== (right.usage !== null)) return left.usage !== null ? -1 : 1
        if (left.usage !== null && right.usage !== null && left.usage !== right.usage) return left.usage - right.usage
      } else if (entry.strategy === 'pace') {
        if ((left.pace !== null) !== (right.pace !== null)) return left.pace !== null ? -1 : 1
        if (left.pace !== null && right.pace !== null && left.pace !== right.pace) return right.pace - left.pace
      } else {
        if (left.known !== right.known) return left.known ? -1 : 1
        if (left.reset !== right.reset) return left.reset - right.reset
      }
      return left.penalty - right.penalty || left.index - right.index
    }).filter(value => !value.exhausted)
    // smart 的首选在健康时可多轮保持，维持提示缓存；耗尽或冷却会立即让位。
    if (entry.strategy === 'smart' && entry.stickyLimit > 1 && sorted.length) {
      const cursor = smartStarts.get(entry.id)
      const composition = JSON.stringify(ids)
      const hold = cursor?.used < entry.stickyLimit && cursor.members === composition
        ? sorted.findIndex(item => !item.cooling && item.row.id === cursor.id) : -1
      if (hold > 0) sorted.unshift(...sorted.splice(hold, 1))
      if (options.peek !== true) {
        smartStarts.set(entry.id, {
          id: sorted[0].row.id,
          members: composition,
          used: hold >= 0 ? cursor.used + 1 : 1,
        })
      }
    }
    return sorted.map(item => item.row)
  }

  if (entry.strategy !== 'round-robin') return members

  const limit = Number.isFinite(Number(entry.stickyLimit)) && Number(entry.stickyLimit) > 0
    ? Math.trunc(Number(entry.stickyLimit)) : 1
  const cursor = rotation.get(entry.id) ?? { index: 0, used: 0 }
  const index = Math.min(Math.max(cursor.index, 0), members.length - 1)
  const ordered = [...members.slice(index), ...members.slice(0, index)]
  if (options.peek !== true) {
    const used = cursor.used + 1
    rotation.set(entry.id, used >= limit
      ? { index: (index + 1) % members.length, used: 0 }
      : { index, used })
  }
  return ordered
}

export function pruneRotation(combos) {
  const live = new Set(combos.map(combo => combo.id))
  for (const key of rotation.keys()) if (!live.has(key)) rotation.delete(key)
  const sticky = new Set(combos.filter(row => row.strategy === 'smart' && row.stickyLimit > 1).map(row => row.id))
  for (const key of smartStarts.keys()) if (!sticky.has(key)) smartStarts.delete(key)
}

export function resetRotation() {
  rotation.clear()
  smartStarts.clear()
}
