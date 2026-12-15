/**
 * 多车道模型目录（零依赖）。
 *
 * 车道：
 *   - openrouter: 需要 OPENROUTER_API_KEY；免费判定要求输入/输出单价都明确为 0。
 *   - opencode:   OpenCode Zen 公共免密车道；只取 listing 中的免费 id。
 *   - kilo:       Kilo 公共免费池；只取 isFree:true 的行。
 *
 * 网关对外的模型 id 使用稳定前缀避免跨车道重名：
 *   OpenCode -> opencode/<raw-id>
 *   Kilo     -> kilo/<raw-id>
 *   OpenRouter 保持原始 id（兼容既有配置）；若与保留前缀冲突则加 openrouter/。
 *
 * @module src/catalog.js
 */

const TTL_MS = 5 * 60 * 1000

export const LANE_DEFINITIONS = {
  openrouter: {
    prefix: '',
    base: (process.env.OPEN_TOKEN_OPENROUTER_BASE || 'https://openrouter.ai/api/v1').replace(/\/+$/, ''),
    modelsPath: '/models',
    chatPath: '/chat/completions',
    ownedBy: 'openrouter',
  },
  opencode: {
    prefix: 'opencode/',
    base: (process.env.OPEN_TOKEN_OPENCODE_BASE || 'https://opencode.ai').replace(/\/+$/, ''),
    modelsPath: '/inference/v1/models',
    chatPath: '/inference/openai/v1/chat/completions',
    ownedBy: 'opencode',
  },
  kilo: {
    prefix: 'kilo/',
    base: (process.env.OPEN_TOKEN_KILO_BASE || 'https://ai-gateway.kilo.ai/api/v1').replace(/\/+$/, ''),
    modelsPath: '/models',
    chatPath: '/chat/completions',
    ownedBy: 'kilo',
  },
}

const ALL_LANES = Object.keys(LANE_DEFINITIONS)
const RESERVED_PREFIXES = ['opencode/', 'kilo/']

/** @type {Map<string, { at: number, items: ModelEntry[] }>} */
const caches = new Map()

/** 允许用 OPEN_TOKEN_LANES=openrouter,kilo 启用子集（测试/部署常用）。 */
export function enabledLanes() {
  const raw = process.env.OPEN_TOKEN_LANES
  if (typeof raw !== 'string' || raw.trim() === '') return ALL_LANES
  const wanted = raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  const lanes = ALL_LANES.filter(l => wanted.includes(l))
  return lanes.length > 0 ? lanes : ALL_LANES
}

/**
 * @typedef {object} ModelEntry
 * @property {string} id 网关对外 id
 * @property {string} upstreamId 上游原始 id
 * @property {'openrouter'|'opencode'|'kilo'} lane
 * @property {string} name
 * @property {number | null} context
 * @property {number | null} maxOutput
 * @property {{ input: number | null, output: number | null }} price 每百万 token 美元
 * @property {boolean} free
 * @property {boolean} vision
 * @property {boolean} reasoning
 * @property {boolean} tools
 * @property {boolean} mayTrainOnYourPrompts
 */

const finiteNonNegative = (value) => {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

const perMillion = (raw) => {
  const n = finiteNonNegative(raw)
  return n === null ? null : n * 1e6
}

const positiveOrNull = (value) => {
  const n = finiteNonNegative(value)
  return n !== null && n > 0 ? n : null
}

const asStringList = (value) => Array.isArray(value) ? value.filter(x => typeof x === 'string') : []

/** OpenCode 免费车道判定（对齐上游 f1445642 的 isFreeLane）。 */
const OPENCODE_ALWAYS_FREE = new Set(['big-pickle', 'union-alpha', 'space-bunny-free'])
export function isOpenCodeFreeId(id) {
  const base = String(id ?? '').replace(/\([^()]+\)\s*$/, '').trim()
  if (OPENCODE_ALWAYS_FREE.has(base)) return true
  return /(?:^|[-_])free(?:$|[-_.])/.test(base)
}

/** Kilo 免费池判定（对齐上游 isKiloFreeRow）。 */
export function isKiloFreeRow(row) {
  return row?.isFree === true && typeof row?.id === 'string' && row.id.trim() !== ''
}

function kiloDisplayName(row) {
  const raw = typeof row?.name === 'string' ? row.name.trim() : ''
  const bare = (raw !== '' ? raw : String(row?.id ?? ''))
    .replace(/^[^:]{1,40}:\s+/, '')
    .replace(/\s*\(free\)\s*$/i, '')
    .trim()
  const pretty = bare !== '' ? bare : String(row?.id ?? '')
    .replace(/[-_.]+/g, ' ').trim()
    .split(' ')
    .map(word => (/^\d/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ')
  return `Kilo ${pretty}`
}

function normalizeOpenRouter(m, id) {
  const price = {
    input: perMillion(m?.pricing?.prompt),
    output: perMillion(m?.pricing?.completion),
  }
  const inputModalities = asStringList(m?.architecture?.input_modalities)
  const supported = asStringList(m?.supported_parameters)
  return {
    id,
    upstreamId: m.id,
    lane: 'openrouter',
    name: typeof m?.name === 'string' ? m.name : m.id,
    context: finiteNonNegative(m?.context_length),
    maxOutput: finiteNonNegative(m?.top_provider?.max_completion_tokens),
    price,
    free: price.input === 0 && price.output === 0,
    vision: inputModalities.includes('image'),
    reasoning: supported.includes('reasoning') || m?.architecture?.modality === 'text+image->text',
    tools: supported.includes('tools'),
    wire: 'chat',
    mayTrainOnYourPrompts: false,
  }
}

function normalizeOpenCode(row, id) {
  const cost = row?.cost?.text
  const price = {
    input: finiteNonNegative(cost?.input?.price),
    output: finiteNonNegative(cost?.output?.price),
  }
  const inputModalities = asStringList(row?.modalities?.input)
  const tools = row?.capabilities?.tools?.supported === true
  const reasoning = row?.capabilities?.reasoning?.supported === true
  const apiKeys = Object.keys(row?.api ?? {})
  const recommended = typeof row?.recommended_api === 'string' ? row.recommended_api : ''
  const wire = recommended === 'responses' || (!apiKeys.includes('chat-completions') && apiKeys.includes('responses'))
    ? 'responses'
    : recommended === 'messages' || (!apiKeys.includes('chat-completions') && apiKeys.includes('messages'))
      ? 'messages'
      : recommended === 'systemone' ? 'systemone' : 'chat'
  return {
    id,
    upstreamId: row.id,
    lane: 'opencode',
    name: typeof row?.name === 'string' && row.name.trim() !== '' ? row.name : row.id,
    context: finiteNonNegative(row?.limit?.context),
    maxOutput: finiteNonNegative(row?.limit?.output),
    price,
    free: true,
    vision: inputModalities.includes('image'),
    reasoning,
    tools,
    wire,
    mayTrainOnYourPrompts: false,
  }
}

function normalizeKilo(row, id) {
  const price = {
    input: finiteNonNegative(row?.pricing?.prompt),
    output: finiteNonNegative(row?.pricing?.completion),
  }
  const modalities = asStringList(row?.architecture?.input_modalities)
  const supported = asStringList(row?.supported_parameters)
  return {
    id,
    upstreamId: row.id.trim(),
    lane: 'kilo',
    name: kiloDisplayName(row),
    context: finiteNonNegative(row?.context_length) ?? finiteNonNegative(row?.top_provider?.context_length),
    maxOutput: finiteNonNegative(row?.top_provider?.max_completion_tokens),
    price,
    free: true,
    vision: modalities.includes('image'),
    reasoning: supported.includes('reasoning') || supported.includes('include_reasoning'),
    tools: supported.includes('tools'),
    wire: 'chat',
    mayTrainOnYourPrompts: row?.mayTrainOnYourPrompts === true,
  }
}

function buildLaneItems(lane, data) {
  const def = LANE_DEFINITIONS[lane]
  const seen = new Set()
  const items = []
  for (const row of Array.isArray(data) ? data : []) {
    if (typeof row?.id !== 'string' || row.id.trim() === '') continue
    const rawId = row.id.trim()
    if (lane === 'openrouter') {
      if (rawId.includes(':batch')) continue
      const id = RESERVED_PREFIXES.some(prefix => rawId.startsWith(prefix))
        ? `openrouter/${rawId}` : rawId
      const entry = normalizeOpenRouter(row, id)
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      items.push(entry)
    } else if (lane === 'opencode') {
      if (!isOpenCodeFreeId(rawId)) continue
      const id = def.prefix + rawId
      if (seen.has(id)) continue
      seen.add(id)
      items.push(normalizeOpenCode(row, id))
    } else if (lane === 'kilo') {
      if (!isKiloFreeRow(row)) continue
      const id = def.prefix + rawId
      if (seen.has(id)) continue
      seen.add(id)
      items.push({ ...normalizeKilo(row, id), free: true })
    }
  }
  return items
}

/**
 * 抓取指定车道的目录。只读，不触发推理。
 * @param {'openrouter'|'opencode'|'kilo'} lane
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<ModelEntry[]>}
 */
export async function fetchLaneCatalog(lane, opts = {}) {
  const def = LANE_DEFINITIONS[lane]
  if (!def) throw new Error(`catalog: unknown lane ${lane}`)
  const now = Date.now()
  const cached = caches.get(lane)
  if (!opts.force && cached && now - cached.at < TTL_MS) return cached.items

  const headers = { accept: 'application/json', 'user-agent': 'open-token/0.1' }
  if (lane === 'opencode') headers.authorization = ['Bea', 'rer ', 'public'].join('')
  if (lane === 'kilo') {
    headers['http-referer'] = 'https://kilo.ai/'
    headers['x-title'] = 'Open Token'
  }

  const res = await fetch(`${def.base}${def.modelsPath}`, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) throw new Error(`catalog(${lane}): upstream ${res.status}`)

  const body = await res.json()
  const data = Array.isArray(body?.data) ? body.data : []
  const items = buildLaneItems(lane, data)
  caches.set(lane, { at: now, items })
  return items
}

/**
 * 抓取所有启用车道并合并。单个车道失败时保留其他车道的结果；
 * 全部失败且无缓存时抛出。
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<ModelEntry[]>}
 */
export async function fetchCatalog(opts = {}) {
  const lanes = enabledLanes()
  const results = await Promise.allSettled(lanes.map(lane => fetchLaneCatalog(lane, opts)))
  const items = []
  const errors = []
  for (const result of results) {
    if (result.status === 'fulfilled') items.push(...result.value)
    else errors.push(result.reason)
  }
  if (items.length === 0 && errors.length === lanes.length) throw errors[0]

  const seen = new Set()
  const unique = []
  for (const item of items) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    unique.push(item)
  }
  return unique
}

/**
 * 只取免费模型。
 * @param {{ force?: boolean }} [opts]
 */
export async function freeModels(opts = {}) {
  const items = await fetchCatalog(opts)
  return items.filter(m => m.free)
}

/** 所有已缓存车道的最大缓存年龄（毫秒）；无缓存为 null。 */
export function cacheAgeMs() {
  const ages = [...caches.values()].map(c => Date.now() - c.at)
  return ages.length ? Math.max(...ages) : null
}

/** 测试用：清空目录缓存。 */
export function resetCache() {
  caches.clear()
}

/** 测试用：清空并重新读取环境覆盖后的车道定义。 */
export function resetLaneDefinitions() {
  const defs = {
    openrouter: process.env.OPEN_TOKEN_OPENROUTER_BASE || 'https://openrouter.ai/api/v1',
    opencode: process.env.OPEN_TOKEN_OPENCODE_BASE || 'https://opencode.ai',
    kilo: process.env.OPEN_TOKEN_KILO_BASE || 'https://ai-gateway.kilo.ai/api/v1',
  }
  for (const [lane, base] of Object.entries(defs)) {
    LANE_DEFINITIONS[lane].base = String(base).replace(/\/+$/, '')
  }
}
