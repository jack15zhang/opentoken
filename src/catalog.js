/**
 * 模型目录：从 OpenRouter 公共 API 拉取，筛出免费模型，带 TTL 内存缓存。
 *
 * 只做只读抓取，不写盘、不需要密钥。
 * "免费" 的判定口径见 docs/scope.md：prompt 与 completion 单价均为 0。
 *
 * @module src/catalog.js
 */

const ENDPOINT = 'https://openrouter.ai/api/v1/models'
const TTL_MS = 5 * 60 * 1000

/** @type {{ at: number, items: ModelEntry[] } | null} */
let cache = null

/**
 * @typedef {object} ModelEntry
 * @property {string} id
 * @property {string} name
 * @property {number | null} context
 * @property {{ input: number, output: number }} price  每百万 token 美元
 * @property {boolean} free
 */

const perMillion = (raw) => {
  const n = Number(raw)
  return Number.isFinite(n) ? n * 1e6 : 0
}

/**
 * 抓取并规范化目录。
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<ModelEntry[]>}
 */
export async function fetchCatalog(opts = {}) {
  const now = Date.now()
  if (!opts.force && cache && now - cache.at < TTL_MS) return cache.items

  const res = await fetch(ENDPOINT, {
    headers: { accept: 'application/json', 'user-agent': 'free-model-router/0.1' },
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) throw new Error(`catalog: upstream ${res.status}`)

  const body = await res.json()
  const data = Array.isArray(body?.data) ? body.data : []

  /** @type {ModelEntry[]} */
  const items = data
    .filter((m) => typeof m?.id === 'string' && !m.id.includes(':batch'))
    .map((m) => {
      const price = {
        input: perMillion(m?.pricing?.prompt),
        output: perMillion(m?.pricing?.completion),
      }
      return {
        id: m.id,
        name: typeof m?.name === 'string' ? m.name : m.id,
        context: Number.isFinite(Number(m?.context_length)) ? Number(m.context_length) : null,
        price,
        free: price.input === 0 && price.output === 0,
      }
    })

  cache = { at: now, items }
  return items
}

/**
 * 只取免费模型。
 * @param {{ force?: boolean }} [opts]
 */
export async function freeModels(opts = {}) {
  const items = await fetchCatalog(opts)
  return items.filter((m) => m.free)
}

/** 目录缓存是否有效 */
export function cacheAgeMs() {
  return cache ? Date.now() - cache.at : null
}

/** 测试用：清空缓存 */
export function resetCache() {
  cache = null
}
