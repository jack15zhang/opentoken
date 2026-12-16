/**
 * 命名降级链：`combo:<name>` 是一个虚拟模型。
 *
 * 已实现策略：
 *   - fallback: 每次都从链首开始。
 *   - round-robin: 按 stickyLimit 轮换起点（游标只在内存中）。
 *
 * 上游还列出 smart / usage / pace 三种按配额/用量排序的策略；本项目尚无
 * 配额读数与按模型用量表，暂不宣称支持，遇到时退回 fallback。
 *
 * 链容量取各成员交集：上下文与最大输出取最小值；视觉/推理只要至少一个成员
 * 支持即可广播（实际请求按成员能力过滤/尝试，见上游 f1445642 src/combos.js）。
 *
 * @module src/combos.js
 */

import { createHash } from 'node:crypto'

export const COMBO_CHANNEL = 'combo'
export const COMBO_PREFIX = 'combo:'
export const COMBO_STRATEGIES = ['fallback', 'round-robin']

const rotation = new Map()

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
  if (members.length <= 1 || entry.strategy !== 'round-robin') return members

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
}

export function resetRotation() {
  rotation.clear()
}
