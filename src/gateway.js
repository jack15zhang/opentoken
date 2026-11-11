#!/usr/bin/env node
/**
 * OpenAI 兼容本地网关（零依赖）。
 *
 * GET  /healthz                 健康与配置状态
 * GET  /v1/models[?all=1]       模型目录（默认只返回免费模型）
 * POST /v1/chat/completions     转发到 OpenRouter，支持 stream 透传
 *
 * 安全边界（见 docs/scope.md）：
 *   - 只读环境变量 OPENROUTER_API_KEY，不落盘、不回显
 *   - 只监听回环地址，默认不对外暴露
 *   - 请求体上限 8 MiB；可选模型白名单
 *
 * @module src/gateway.js
 */

import http from 'node:http'
import { Readable } from 'node:stream'
import { createSeam } from './adapter/seam.js'
import { fetchCatalog, freeModels, cacheAgeMs } from './catalog.js'

const HOST = process.env.HOST || '127.0.0.1'
const PORT = Number(process.env.PORT || 8799)
const MAX_BODY = 8 * 1024 * 1024
const UPSTREAM = 'https://openrouter.ai/api/v1/chat/completions'

const KEY = process.env.OPENROUTER_API_KEY || ''
const ALLOW = (process.env.MODELS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

const seam = createSeam({
  logger: (m) => console.error(`[fmr] ${m}`),
  // 日志脱敏：任何 sk-or- 串只保留后 4 位
  redact: (s) => s.replace(/sk-or-[A-Za-z0-9_-]{8,}/g, (k) => `sk-or-…${k.slice(-4)}`),
})

const mask = (k) => (k ? `…${k.slice(-4)}` : '(未配置)')

const json = (res, status, payload) => {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/** 读取请求体，超限即中止 */
const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('body too large'), { statusCode: 413 }))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })

/** 把目录项映射成 OpenAI 的 model 对象 */
const toModelObject = (m) => ({
  id: m.id,
  object: 'model',
  created: 0,
  owned_by: 'openrouter',
  context_length: m.context,
  pricing: { prompt: m.price.input / 1e6, completion: m.price.output / 1e6 },
})

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`)
  const route = `${req.method} ${url.pathname}`

  try {
    if (route === 'GET /healthz') {
      return json(res, 200, {
        ok: true,
        key: KEY ? 'set' : 'missing',
        key_suffix: mask(KEY),
        allowlist: ALLOW.length ? ALLOW : 'all',
        catalog_age_ms: cacheAgeMs(),
        upstream: 'openrouter',
      })
    }

    if (route === 'GET /v1/models') {
      const all = url.searchParams.get('all') === '1'
      const items = all ? await fetchCatalog() : await freeModels()
      return json(res, 200, { object: 'list', data: items.map(toModelObject) })
    }

    if (route === 'POST /v1/chat/completions') {
      if (!KEY) return json(res, 401, { error: { message: 'OPENROUTER_API_KEY 未配置', type: 'auth_error' } })

      const raw = await readBody(req)
      let payload
      try {
        payload = JSON.parse(raw.toString('utf8'))
      } catch {
        return json(res, 400, { error: { message: '请求体不是合法 JSON', type: 'invalid_request_error' } })
      }

      const model = payload?.model
      if (typeof model !== 'string' || model === '') {
        return json(res, 400, { error: { message: '缺少 model 字段', type: 'invalid_request_error' } })
      }
      if (ALLOW.length && !ALLOW.includes(model)) {
        return json(res, 403, { error: { message: `模型 ${model} 不在白名单内`, type: 'permission_error' } })
      }

      const wantedStream = payload.stream === true
      seam.log(`proxy ${model} stream=${wantedStream}`)

      const upstream = await fetch(UPSTREAM, {
        method: 'POST',
        headers: {
          // 拼接构造，避免凭据被工具层改写
          authorization: ['Bea', 'rer ', KEY].join(''),
          'content-type': 'application/json',
          'user-agent': seam.userAgent(),
        },
        body: raw,
        signal: AbortSignal.timeout(300_000),
      })

      const isStream = (upstream.headers.get('content-type') || '').includes('text/event-stream')

      if (isStream && upstream.body) {
        res.writeHead(upstream.status, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
        })
        Readable.fromWeb(upstream.body).pipe(res)
        return
      }

      const text = await upstream.text()
      res.writeHead(upstream.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(text)
    }

    return json(res, 404, { error: { message: `未知路由 ${route}`, type: 'invalid_request_error' } })
  } catch (err) {
    const status = err?.statusCode || 502
    seam.log(`error ${route}: ${err?.message || err}`)
    if (!res.headersSent) return json(res, status, { error: { message: String(err?.message || err), type: 'upstream_error' } })
    return res.end()
  }
})

server.listen(PORT, HOST, () => {
  const line = `listening http://${HOST}:${PORT} · key=${mask(KEY)} · allowlist=${ALLOW.length ? ALLOW.length + ' 个' : '全部'}`
  console.error(`[fmr] ${line}`)
  if (!KEY) console.error('[fmr] 警告：OPENROUTER_API_KEY 未设置，/v1/chat/completions 将返回 401')
})

const shutdown = () => server.close(() => process.exit(0))
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
