#!/usr/bin/env node
/**
 * 测试当前目录中的全部候选，生成 `open-token:auto` 使用的短名单。
 *
 * 用法：npm run shortlist
 * 只使用本地回环网关；短请求、短输出、每车道顺序执行，遇到 OpenCode
 * 车道配额墙后停止该车道剩余请求，避免刷上游。
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { qualityScore, saveShortlist, shortlistPath } from '../src/shortlist.js'

const BASE = (process.env.OPEN_TOKEN_BASE_URL || 'http://127.0.0.1:8799/v1').replace(/\/+$/, '')
const url = new URL(BASE)
if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.protocol !== 'http:') {
  throw new Error('Use a loopback HTTP gateway URL')
}
const LIMIT = Number(process.env.OPEN_TOKEN_SHORTLIST_LIMIT || 8)
const TIMEOUT_MS = Number(process.env.OPEN_TOKEN_TEST_TIMEOUT_MS || 45_000)
const ORIGIN = new URL(BASE)
const CHAT_PATH = `${ORIGIN.pathname.replace(/\/+$/, '')}/chat/completions`

function postChat(body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = http.request({
      host: ORIGIN.hostname,
      port: ORIGIN.port || 80,
      path: CHAT_PATH,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(data),
        'x-open-token-manual-probe': '1',
      },
    }, (res) => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        clearTimeout(timer)
        resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') })
      })
    })
    const timer = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs)
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')))
    req.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    req.end(data)
  })
}

const catalog = (await (await fetch(`${BASE}/models`, { signal: AbortSignal.timeout(20_000) })).json()).data
const byId = new Map(catalog.map(m => [m.id, m]))
const byLane = new Map()
for (const model of catalog) {
  if (model.lane === 'combo') continue
  if (!byLane.has(model.lane)) byLane.set(model.lane, [])
  byLane.get(model.lane).push(model)
}

async function testModel(model) {
  const started = Date.now()
  try {
    const pending = postChat({
      model: model.id,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 8,
      stream: false,
    }, TIMEOUT_MS)
    pending.catch(() => {})
    const response = await Promise.race([
      pending,
      new Promise(resolve => setTimeout(() => resolve({ timeout: true }), TIMEOUT_MS + 500)),
    ])
    if (response.timeout) {
      return {
        id: model.id, lane: model.lane, status: null, ok: false,
        ms: Date.now() - started, textLen: 0, reasoningLen: 0, error: 'timeout',
      }
    }
    const text = response.text
    let parsed
    try { parsed = JSON.parse(text) } catch {}
    const message = parsed?.choices?.[0]?.message ?? {}
    return {
      id: model.id,
      lane: model.lane,
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      ms: Date.now() - started,
      textLen: typeof message.content === 'string' ? message.content.length : 0,
      reasoningLen: typeof message.reasoning_content === 'string' ? message.reasoning_content.length : 0,
      error: response.status >= 200 && response.status < 300 ? null : String(parsed?.error?.type || parsed?.error?.code || text.slice(0, 160)),
    }
  } catch (err) {
    return {
      id: model.id, lane: model.lane, status: null, ok: false,
      ms: Date.now() - started, textLen: 0, reasoningLen: 0, error: String(err?.name || err),
    }
  }
}

async function testLane(lane, models) {
  const results = []
  let laneBlocked = false
  for (const model of models) {
    if (laneBlocked) {
      results.push({ id: model.id, lane, status: null, ok: false, ms: 0, textLen: 0, reasoningLen: 0, error: 'lane_quota' })
      continue
    }
    const result = await testModel(model)
    results.push(result)
    // OpenCode 的免费额度按出口 IP 共享：任一模型 429 即说明整条车道已限额，停止剩余请求。
    if (lane === 'opencode' && result.status === 429) laneBlocked = true
    // Kilo 的推广额度墙按模型计，遇到后仍需逐个探测其他模型。
  }
  return results
}

const laneResults = await Promise.all([...byLane.entries()].map(([lane, models]) => testLane(lane, models)))
const results = laneResults.flat()
const successes = results.filter(r => r.ok).map(r => byId.get(r.id)).filter(Boolean)
// 每个条目带实测总耗时：排序先看最小延迟，其次才是模型参数；没测到延迟的沉底。
const msById = new Map(results.filter(r => r.ok).map(r => [r.id, r.ms]))
const msOf = entry => (Number.isFinite(msById.get(entry.id)) ? msById.get(entry.id) : Number.MAX_SAFE_INTEGER)
successes.sort((a, b) => msOf(a) - msOf(b) || qualityScore(a) - qualityScore(b))
const successByLane = new Map()
for (const entry of successes) {
  if (!successByLane.has(entry.lane)) successByLane.set(entry.lane, [])
  successByLane.get(entry.lane).push(entry)
}
const picked = []
const seen = new Set()
const add = (entry) => {
  if (!entry || seen.has(entry.id)) return
  seen.add(entry.id)
  picked.push(entry)
}
// 先保证每个可用车道至少两个候选，再用全局质量分补满。
for (let round = 0; round < 2; round++) {
  for (const lane of [...successByLane.keys()].sort()) add(successByLane.get(lane)[round])
}
for (const entry of successes) {
  if (picked.length >= LIMIT) break
  add(entry)
}
// 车道均衡只决定保留哪些成员，最终顺序仍以延迟为准（同延迟再比质量）。
picked.sort((a, b) => msOf(a) - msOf(b) || qualityScore(a) - qualityScore(b))
const shortlist = picked.slice(0, LIMIT).map(m => ({ id: m.id, ms: msById.get(m.id) }))
const file = saveShortlist(shortlist, { testedAt: Date.now() })


const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'test-results')
fs.mkdirSync(outDir, { recursive: true })
const report = path.join(outDir, `shortlist-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
fs.writeFileSync(report, JSON.stringify({
  testedAt: new Date().toISOString(),
  gateway: BASE,
  total: results.length,
  success: successes.length,
  shortlist,
  results,
}, null, 2))

const failures = results.filter(r => !r.ok)
console.log(JSON.stringify({
  total: results.length,
  success: successes.length,
  failures: failures.length,
  shortlist,
  shortlistFile: file,
  report,
}, null, 2))
process.exit(0)
