#!/usr/bin/env node
/**
 * 增量补测：只测短名单里已有的成员，刷新延迟与可用性，不扩大名单。
 *
 * 与 refresh-shortlist.mjs（全量扫描）分工：
 *   - 全量扫描慢、会打很多上游，适合手动或低频运行；
 *   - 本脚本成本 = 短名单条数 × 一次极短请求，适合定时跑（默认每 30 分钟）。
 *
 * 失败成员保留在原名单里（顺序按最近成功情况调整），除非它被网关判为
 * unavailable / quota-exhausted / lane-locked —— 那类模型直接从名单里移除，
 * 等下次全量扫描再决定是否回归。
 *
 * 用法：npm run refresh-members
 * 环境：OPEN_TOKEN_BASE_URL、OPEN_TOKEN_TEST_TIMEOUT_MS、OPEN_TOKEN_MEMBERS_LIMIT
 */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadShortlist, saveShortlist } from '../src/shortlist.js'

const BASE = (process.env.OPEN_TOKEN_BASE_URL || 'http://127.0.0.1:8799/v1').replace(/\/+$/, '')
const origin = new URL(BASE)
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.protocol !== 'http:') {
  throw new Error('Use a loopback HTTP gateway URL')
}
const TIMEOUT_MS = Number(process.env.OPEN_TOKEN_TEST_TIMEOUT_MS || 45_000)
const MAX_MEMBERS = Number(process.env.OPEN_TOKEN_MEMBERS_LIMIT || 8)
const CHAT_PATH = `${origin.pathname.replace(/\/+$/, '')}/chat/completions`
// 这些状态说明模型确实拿不到了，重测也没有意义，直接移出名单。
const DROP_STATES = new Set(['unavailable', 'quota-exhausted', 'region-blocked'])
// 车道级额度墙：本车道剩余成员这次跳过，保持名单原样等待恢复。
const LANE_LANES = new Set(['opencode'])

function postChat(model, timeoutMs) {
  return new Promise((resolve) => {
    const data = JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8, stream: false })
    const started = Date.now()
    const req = http.request({
      host: origin.hostname,
      port: origin.port || 80,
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
        resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), ms: Date.now() - started })
      })
    })
    const timer = setTimeout(() => resolve({ status: null, text: 'timeout', ms: Date.now() - started, timedOut: true }), timeoutMs)
    req.on('error', () => {
      clearTimeout(timer)
      resolve({ status: null, text: 'error', ms: Date.now() - started })
    })
    req.end(data)
  })
}

const current = loadShortlist()
const members = (current.models || [])
  .map(row => (typeof row === 'string' ? { id: row } : row))
  .filter(row => typeof row?.id === 'string' && row.id !== '')

if (members.length === 0) {
  console.log(JSON.stringify({ ok: true, tested: 0, message: 'shortlist is empty; run the full scan first' }))
  process.exit(0)
}

const results = []
const laneBlocked = new Set()
for (const member of members) {
  const lane = member.id.split('/')[0]
  if (LANE_LANES.has(lane) && laneBlocked.has(lane)) {
    results.push({ id: member.id, ok: null, reason: 'lane_skipped', ms: member.ms })
    continue
  }
  const res = await postChat(member.id, TIMEOUT_MS)
  const ok = typeof res.status === 'number' && res.status >= 200 && res.status < 300
  let code = null
  try { code = JSON.parse(res.text)?.error?.type || JSON.parse(res.text)?.error?.code || null } catch {}
  if (!ok && code === 'FreeUsageLimitError') laneBlocked.add(lane)
  const fails = ok ? 0 : (Number(member.fails) || 0) + 1
  results.push({ id: member.id, ok, status: res.status, code, ms: ok ? res.ms : member.ms, fails })
}

// 保留可用的与未被判死的；被明确拒绝的移出，等待下次全量扫描决定是否回归。
const kept = results
  .filter(r => r.ok === true || (r.ok === null) || (!DROP_STATES.has(r.code) && r.code !== 'FreeTierError' && r.fails < 3))
  .map(r => {
    const entry = Number.isFinite(r.ms) ? { id: r.id, ms: r.ms } : { id: r.id }
    if (r.fails > 0) entry.fails = r.fails
    return entry
  })

// 可用成员按本次实测延迟排前面，失败/跳过成员保持相对次序排在后面。
kept.sort((left, right) => {
  const leftResult = results.find(r => r.id === left.id)
  const rightResult = results.find(r => r.id === right.id)
  const leftOk = leftResult?.ok === true ? 0 : 1
  const rightOk = rightResult?.ok === true ? 0 : 1
  if (leftOk !== rightOk) return leftOk - rightOk
  if (leftOk === 1) {
    const byFails = (leftResult?.fails ?? 0) - (rightResult?.fails ?? 0)
    if (byFails !== 0) return byFails
  }
  return (Number.isFinite(left.ms) ? left.ms : Number.MAX_SAFE_INTEGER) - (Number.isFinite(right.ms) ? right.ms : Number.MAX_SAFE_INTEGER)
})
kept.splice(MAX_MEMBERS)

const file = saveShortlist(kept, { testedAt: Date.now() })
const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'test-results')
fs.mkdirSync(outDir, { recursive: true })
const report = path.join(outDir, `members-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
fs.writeFileSync(report, JSON.stringify({ testedAt: new Date().toISOString(), gateway: BASE, results, kept }, null, 2))

console.log(JSON.stringify({
  tested: results.length,
  ok: results.filter(r => r.ok === true).length,
  dropped: results.length - kept.length,
  members: kept.length,
  target: MAX_MEMBERS,
  file,
  report,
}, null, 2))
