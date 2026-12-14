/**
 * OpenClaw Provider 插件（薄适配器）— open-token
 *
 * 边界（刻意保持窄）：
 *   ✅ 注册一个 provider、指向 open-token 网关的 baseUrl
 *   ✅ 把网关的 /v1/models 映射成 OpenClaw 的模型条目
 *   ❌ 不做模型排序策略、不做回退决策、不碰凭据存储
 *      —— 这些全部留在 open-token 网关（src/catalog.js / src/gateway.js）
 *
 * 为什么是 .js 而不是 .ts：
 *   本地路径安装要求「已编译的运行时输出」（./src/index.js 或 ./dist/index.js），
 *   TypeScript 源入口只在源码检出场景可用。本项目零依赖、不带编译器，
 *   所以入口直接写成 JS，与仓库其余 src/*.js 保持一致。
 *
 * 依据官方文档：
 *   docs/plugins/sdk-entrypoints/define-plugin-entry.md
 *   docs/plugins/sdk-provider-plugins.md
 *   docs/plugins/manifest.md
 */

import { definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry'

const PROVIDER_ID = 'open-token'
const DEFAULT_BASE_URL = 'http://127.0.0.1:8799/v1'
const CACHE_MS = 5 * 60 * 1000
const DEFAULT_MAX_TOKENS = 32768

/** @type {{ at: number, models: Array<object> } | null} */
let cache = null

const baseUrl = () => (process.env.OPEN_TOKEN_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '')

/** Gateway owns picker membership; never recreate it from the raw public catalog. */
async function loadFreeModels() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.models
  try {
    const res = await fetch(`${baseUrl()}/models`, { signal: AbortSignal.timeout(8_000) })
    if (!res.ok) return []
    const body = await res.json()
    const models = (Array.isArray(body.data) ? body.data : [])
      .filter(m => typeof m?.id === 'string' && m.id.length > 0)
      .map((m) => {
        const hasCost = Number.isFinite(m?.pricing?.prompt) && Number.isFinite(m?.pricing?.completion)
        return {
          id: m.id,
          name: String(m.name ?? m.id),
          reasoning: m?.capabilities?.reasoning === true,
          input: m?.capabilities?.vision === true ? ['text', 'image'] : ['text'],
          ...(hasCost ? {
            cost: {
              input: m.pricing.prompt,
              output: m.pricing.completion,
              cacheRead: 0,
              cacheWrite: 0,
            },
          } : {}),
          contextWindow: Number(m.context_length) || 128_000,
          maxTokens: Number(m.max_output_tokens) || DEFAULT_MAX_TOKENS,
        }
      })
    cache = { at: Date.now(), models }
    return models
  } catch {
    return []
  }
}

export default definePluginEntry({
  id: PROVIDER_ID,
  name: 'Open Token',
  description: '免费模型路由层（open-token）的 OpenClaw 适配器',

  register(api) {
    api.registerProvider({
      id: PROVIDER_ID,
      label: 'Open Token',
      docsPath: '/providers/open-token',
      envVars: ['OPEN_TOKEN_BASE_URL'],

      // OpenCode / Kilo 公共免费车道不需要账号或 Key。OpenRouter key 由网关进程
      // 自己的环境变量持有；这里声明 no-auth provider，不把 key 交给插件或模型层。
      auth: [],

      catalog: {
        order: 'simple',
        run: async () => {
          const models = await loadFreeModels()
          if (models.length === 0) return null

          return {
            provider: {
              baseUrl: baseUrl(),
              // Loopback gateway 对公共免费车道不要求鉴权；OpenRouter 车道的 key
              // 由网关进程自身持有，不经过 OpenClaw 的模型凭据存储。
              apiKey: 'open-token-public',
              api: 'openai-completions',
              models,
            },
          }
        },
      },
    })
  },
})
