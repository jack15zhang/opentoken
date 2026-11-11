#!/usr/bin/env node
/**
 * 冒烟测试：在随机端口拉起网关，验证 /healthz 与 /v1/models 可用，然后关闭。
 * 不需要 OPENROUTER_API_KEY（只测只读端点）。
 *
 * 用法：node scripts/smoke.mjs
 */

import { spawn } from 'node:child_process'
import { once } from 'node:events'

const PORT = 18000 + Math.floor(Math.random() * 1000)
const BASE = `http://127.0.0.1:${PORT}`

const child = spawn(process.execPath, ['src/gateway.js'], {
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' },
  stdio: ['ignore', 'pipe', 'pipe'],
})

let stderr = ''
child.stderr.on('data', (b) => {
  stderr += b.toString()
})

const fail = async (msg) => {
  console.error(`✗ ${msg}`)
  console.error(stderr.trim())
  child.kill('SIGTERM')
  process.exit(1)
}

const waitReady = async (timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/healthz`, { signal: AbortSignal.timeout(1000) })
      if (r.ok) return r.json()
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error('网关未能就绪')
}

try {
  const health = await waitReady()
  console.log('✓ /healthz', JSON.stringify(health))

  const modelsRes = await fetch(`${BASE}/v1/models`, { signal: AbortSignal.timeout(25_000) })
  if (!modelsRes.ok) await fail(`/v1/models 返回 ${modelsRes.status}`)
  const models = await modelsRes.json()
  if (models.object !== 'list' || !Array.isArray(models.data)) await fail('/v1/models 响应结构不对')
  console.log(`✓ /v1/models 免费模型 ${models.data.length} 个`)
  for (const m of models.data.slice(0, 5)) console.log(`    - ${m.id}  ctx=${m.context_length}`)

  const badRes = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
  })
  if (badRes.status !== 400 && badRes.status !== 401) await fail(`缺 model 时应为 400/401，实际 ${badRes.status}`)
  console.log(`✓ 参数校验返回 ${badRes.status}`)

  console.log('\n冒烟测试通过')
} catch (err) {
  await fail(err?.message || String(err))
} finally {
  child.kill('SIGTERM')
  await once(child, 'exit').catch(() => {})
}
