/**
 * OpenClaw Provider 插件（薄适配器）— open-token
 *
 * 边界（刻意保持窄）：
 *   ✅ 注册一个 provider、指向 open-token 网关的 baseUrl
 *   ✅ 把网关的 /v1/models 映射成 OpenClaw 的模型条目
 *   ❌ 不做模型排序策略、不做回退决策、不碰凭据存储
 *      —— 这些全部留在 open-token 网关（src/catalog.js / src/gateway.js）
 *
 * 依据官方文档：
 *   docs/plugins/sdk-entrypoints/define-plugin-entry.md
 *   docs/plugins/sdk-provider-plugins.md
 *   docs/plugins/manifest.md
 */

import { definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry'
import { createProviderApiKeyAuthMethod } from 'openclaw/plugin-sdk/provider-auth'

const PROVIDER_ID = 'open-token'
const DEFAULT_BASE_URL = 'http://127.0.0.1:8799/v1'
const OPENROUTER_CATALOG = 'https://openrouter.ai/api/v1/models'
const CACHE_MS = 5 * 60 * 1000
const DEFAULT_MAX_TOKENS = 32768

type ModelEntry = {
  id: string
  name: string
  contextWindow: number | null
}

let cache: { at: number; models: ModelEntry[] } | null = null

const baseUrl = () => (process.env.OPEN_TOKEN_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '')

const asModel = (id: string, name: string, contextWindow: number | null): ModelEntry => ({
  id,
  name,
  contextWindow,
})

/**
 * 取免费模型清单：优先问本地 open-token 网关（免鉴权），失败则退化到
 * OpenRouter 公共目录并按「prompt 与 completion 单价均为 0」筛选。
 * 两份来源都失败时返回空数组 —— provider 仍然注册，只是没有模型可列。
 */
async function loadFreeModels(): Promise<ModelEntry[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.models

  // 1) 本地路由
  try {
    const res = await fetch(`${baseUrl()}/models`, { signal: AbortSignal.timeout(8_000) })
    if (res.ok) {
      const body = (await res.json()) as { data?: Array<Record<string, unknown>> }
      const models = (body.data ?? [])
        .map((m) => asModel(String(m.id), String(m.name ?? m.id), Number(m.context_length) || null))
        .filter((m) => m.id !== '')
      if (models.length > 0) {
        cache = { at: Date.now(), models }
        return models
      }
    }
  } catch {
    /* 网关没起：走退化路径 */
  }

  // 2) OpenRouter 公共目录
  try {
    const res = await fetch(OPENROUTER_CATALOG, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(20_000),
    })
    if (res.ok) {
      const body = (await res.json()) as { data?: Array<Record<string, any>> }
      const models = (body.data ?? [])
        .filter((m) => !String(m.id ?? '').includes(':batch'))
        .filter((m) => Number(m?.pricing?.prompt ?? 1) === 0 && Number(m?.pricing?.completion ?? 1) === 0)
        .map((m) => asModel(String(m.id), String(m.name ?? m.id), Number(m.context_length) || null))
      cache = { at: Date.now(), models }
      return models
    }
  } catch {
    /* 落到空清单 */
  }

  return []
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
      envVars: ['OPEN_TOKEN_BASE_URL', 'OPENROUTER_API_KEY'],

      auth: [
        createProviderApiKeyAuthMethod({
          providerId: PROVIDER_ID,
          methodId: 'api-key',
          label: 'OpenRouter API key',
          hint: 'open-token 网关代为持有 key；此处填你的 OpenRouter key 即可',
          optionKey: 'openTokenApiKey',
          flagName: '--open-token-api-key',
          envVar: 'OPENROUTER_API_KEY',
          promptMessage: 'Enter your OpenRouter API key',
          defaultModel: `${PROVIDER_ID}/deepseek/deepseek-v4.1-flash-1017`,
        }),
      ],

      catalog: {
        order: 'simple',
        run: async () => {
          const apiKey = process.env.OPENROUTER_API_KEY
          if (!apiKey) return null

          const models = await loadFreeModels()
          if (models.length === 0) return null

          return {
            provider: {
              baseUrl: baseUrl(),
              apiKey,
              api: 'openai-completions',
              models: models.map((m) => ({
                id: m.id,
                name: m.name,
                reasoning: false,
                input: ['text'],
                // 免费模型：价格全 0，避免 OpenClaw 侧产生成本告警
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: m.contextWindow ?? 128_000,
                maxTokens: DEFAULT_MAX_TOKENS,
              })),
            },
          }
        },
      },
    })
  },
})
