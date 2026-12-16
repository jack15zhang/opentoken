#!/usr/bin/env node
/**
 * OpenAI 兼容本地网关（零依赖）。
 *
 * GET  /healthz                 健康与配置状态
 * GET  /v1/models[?all=1]       模型目录（默认只返回当前可见免费模型）
 * POST /v1/chat/completions     按模型所属车道转发，支持流式透传
 *
 * 车道：
 *   - openrouter: 需要 OPENROUTER_API_KEY
 *   - opencode:   OpenCode Zen 公共免密车道
 *   - kilo:       Kilo 公共免费池
 *
 * 安全边界（见 docs/scope.md）：
 *   - OpenRouter key 只读环境变量 OPENROUTER_API_KEY，不落盘、不回显
 *   - 只监听回环地址，默认不对外暴露
 *   - 请求体上限 8 MiB；可选模型白名单
 *   - 状态文件只保存模型可用性与车道断路窗口，不保存凭据或对话内容
 *
 * @module src/gateway.js
 */

import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { Readable, Transform, pipeline } from 'node:stream'
import { createSeam } from './adapter/seam.js'
import { fetchCatalog, cacheAgeMs, LANE_DEFINITIONS, enabledLanes } from './catalog.js'
import { classify, createAvailability, createStreamVerdict } from './availability.js'
import { createLaneBreakers } from './breakers.js'
import { buildComboCatalog, comboChain, isComboEntry, normalizeCombos, pruneRotation } from './combos.js'
import { compressToolMessages } from './compress.js'
import { startRecoveryProber } from './recovery.js'
import { buildAutoCombo, loadShortlist, qualityScore } from './shortlist.js'
import {
  anthropicToChatCompletion,
  anthropicRequestToChat,
  chatRequestToAnthropic,
  chatRequestToResponses,
  chatToAnthropic,
  chatToResponses,
  countTokens,
  createAnthropicStream,
  createChatSSEReader,
  createResponsesStream,
  responsesToChatCompletion,
  responsesRequestToChat,
  writeChatAsSSE,
} from './protocols.js'

const HOST = process.env.HOST || '127.0.0.1'
const PORT = Number(process.env.PORT || 8799)
const MAX_BODY = 8 * 1024 * 1024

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

function defaultStateFile() {
  if (Object.prototype.hasOwnProperty.call(process.env, 'OPEN_TOKEN_STATE_FILE')) {
    return process.env.OPEN_TOKEN_STATE_FILE || null
  }
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state')
  return path.join(base, 'open-token', 'state.json')
}

const stateFile = defaultStateFile()
let stateWriteWarned = false

function persistState() {
  if (!stateFile) return
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 })
    const tmp = `${stateFile}.${process.pid}.tmp`
    const payload = {
      version: 1,
      savedAt: Date.now(),
      availability: availability.snapshot(),
      laneBreakers: breakers.snapshot(),
    }
    fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 })
    fs.renameSync(tmp, stateFile)
  } catch (err) {
    if (!stateWriteWarned) {
      stateWriteWarned = true
      seam.log(`state persistence disabled after write error: ${err?.message || err}`)
    }
  }
}

const availability = createAvailability({ onChange: persistState })
const breakers = createLaneBreakers({ onChange: persistState })

if (stateFile) {
  try {
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    availability.restore(saved.availability)
    breakers.restore(saved.laneBreakers)
  } catch (err) {
    if (err?.code !== 'ENOENT') seam.log(`state load skipped: ${err?.message || err}`)
  }
}

const json = (res, status, payload, headers = {}) => {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...headers,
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

const isLoopbackAddress = (address) =>
  address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'

const isManualProbe = (req) =>
  req.headers['x-open-token-manual-probe'] === '1' && isLoopbackAddress(req.socket.remoteAddress)

/** 把目录项映射成 OpenAI 的 model 对象 */
const toModelObject = (m) => ({
  id: m.id,
  object: 'model',
  created: 0,
  owned_by: m.lane,
  name: m.name,
  lane: m.lane,
  upstream_id: m.upstreamId,
  group: availability.get(m.id).state === 'region-blocked'
    ? 'region-limited' : m.lane === 'combo' ? 'combo' : m.lane,
  context_length: m.context,
  max_output_tokens: m.maxOutput,
  availability: availability.get(m.id),
  capabilities: {
    vision: m.vision,
    reasoning: m.reasoning,
    tools: m.tools,
    wire: m.wire || 'chat',
  },
  privacy: {
    may_train_on_prompts: m.mayTrainOnYourPrompts === true,
  },
  pricing: {
    prompt: m.price.input === null ? null : m.price.input / 1e6,
    completion: m.price.output === null ? null : m.price.output / 1e6,
  },
})

const LANE_ORDER = { openrouter: 0, opencode: 1, kilo: 2, combo: 3 }
const STATE_ORDER = {
  available: 0,
  unknown: 1,
  throttled: 2,
  'region-blocked': 3,
  unavailable: 4,
  'quota-exhausted': 5,
  'lane-locked': 6,
}

function sortModels(items, sort) {
  const copy = [...items]
  if (sort === 'name') return copy.sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)))
  if (sort === 'lane') {
    return copy.sort((a, b) => (LANE_ORDER[a.lane] ?? 9) - (LANE_ORDER[b.lane] ?? 9)
      || String(a.name || a.id).localeCompare(String(b.name || b.id)))
  }
  if (sort === 'availability') {
    return copy.sort((a, b) => {
      const left = STATE_ORDER[availability.get(a.id).state] ?? 9
      const right = STATE_ORDER[availability.get(b.id).state] ?? 9
      return left - right || String(a.name || a.id).localeCompare(String(b.name || b.id))
    })
  }
  if (sort === 'recommended') {
    // 默认视图：可用的先出、拒绝的沉底；同状态内先按实测延迟，再按质量粗排。
    const latency = shortlistLatency()
    return copy.sort((a, b) => {
      const left = STATE_ORDER[availability.get(a.id).state] ?? STATE_ORDER.unknown
      const right = STATE_ORDER[availability.get(b.id).state] ?? STATE_ORDER.unknown
      if (left !== right) return left - right
      const leftMs = latency.get(a.id) ?? Number.POSITIVE_INFINITY
      const rightMs = latency.get(b.id) ?? Number.POSITIVE_INFINITY
      if (leftMs !== rightMs) return leftMs - rightMs
      return qualityScore(a) - qualityScore(b)
    })
  }
  return copy
}

/** 短名单里记录的实测延迟，供降级排序同状态内提速。 */
function shortlistLatency() {
  const latency = new Map()
  for (const row of loadShortlist().models) {
    const id = typeof row === 'string' ? row : row?.id
    const ms = typeof row === 'object' && Number.isFinite(Number(row?.ms)) ? Number(row.ms) : null
    if (id && ms !== null) latency.set(id, ms)
  }
  return latency
}

/**
 * 降级链排序：已知可用的排前面、未知次之、冷却中的沉后；不存在/额度耗尽/车道锁直接剔除。
 * 同状态内依次比较 `prefer`（显式优先）、实测延迟、模型参数（上下文/输出/能力，与列表质量分同源），
 * 最后才回落到 combo 配置顺序。延迟优先，模型参数只作同延迟时的次序。
 */
function orderChainByLiveness(members, { manual = false, prefer, latency, keepOrder = false } = {}) {
  const rank = { available: 0, unknown: 1, throttled: 2, 'region-blocked': 3, unavailable: 4, 'quota-exhausted': 5, 'lane-locked': 6 }
  const refused = new Set(['unavailable', 'lane-locked', 'quota-exhausted'])
  const live = members
    .map((member, index) => ({ member, index, state: availability.get(member.id).state }))
    .filter(row => manual || !refused.has(row.state))
  if (manual) return live.map(row => row.member)
  // smart/usage/pace 由 comboChain 依据配额/用量读数排好序，存活过滤后保持该顺序。
  if (keepOrder) return live.map(row => row.member)
  live.sort((left, right) => {
    const byState = (rank[left.state] ?? 1) - (rank[right.state] ?? 1)
    if (byState !== 0) return byState
    const leftPreferred = prefer && prefer.has(left.member.id) ? 0 : 1
    const rightPreferred = prefer && prefer.has(right.member.id) ? 0 : 1
    if (leftPreferred !== rightPreferred) return leftPreferred - rightPreferred
    // 先比实测延迟：快的先出，没测过的排在后面。
    const leftMs = latency?.get(left.member.id) ?? Number.POSITIVE_INFINITY
    const rightMs = latency?.get(right.member.id) ?? Number.POSITIVE_INFINITY
    if (leftMs !== rightMs) return leftMs - rightMs
    // 延迟相同再比模型参数：上下文、最大输出与能力更强（qualityScore 更小）的成员先出。
    const byParameter = qualityScore(left.member) - qualityScore(right.member)
    if (byParameter !== 0) return byParameter
    return left.index - right.index
  })
  return live.map(row => row.member)
}

/**
 * 组合链里的叶子成员 id（按配置顺序展开后去重）。供 smart/usage/pace 的读数查表。
 * 只读 catalog，不触碰游标。
 */
function comboMembers(entry, catalog) {
  const byId = new Map(catalog.map(row => [row.id, row]))
  const out = []
  const seen = new Set()
  for (const id of Array.isArray(entry?.combo) ? entry.combo : []) {
    const row = byId.get(id)
    if (!row || isComboEntry(row) || seen.has(row.id)) continue
    seen.add(row.id)
    out.push(row.id)
  }
  return out
}

// 每个模型的用量计数（成功交付的次数），只保存在进程内，不写盘。
const usageCounts = new Map()
function usageFor(ids) {
  const out = {}
  for (const id of ids) if (usageCounts.has(id)) out[id] = usageCounts.get(id)
  return out
}

function combosFilePath() {
  if (typeof process.env.OPEN_TOKEN_COMBOS_FILE === 'string' && process.env.OPEN_TOKEN_COMBOS_FILE.trim() !== '') {
    return process.env.OPEN_TOKEN_COMBOS_FILE
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
  return path.join(base, 'open-token', 'combos.json')
}

function loadComboDefinitions() {
  try {
    const inline = process.env.OPEN_TOKEN_COMBOS
    if (typeof inline === 'string' && inline.trim() !== '') {
      return normalizeCombos(JSON.parse(inline))
    }
    const file = combosFilePath()
    if (!file) return []
    if (!fs.existsSync(file)) return []
    return normalizeCombos(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch (err) {
    seam.log(`combo config ignored: ${err?.message || err}`)
    return []
  }
}

/** 当前真实目录 id；恢复探测只处理仍然存在的模型，避免旧测试条目反复打空。 */
let lastCatalogIds = new Set()

/** 目录 + 当前配置生成的组合虚拟模型。 */
async function catalogWithCombos() {
  const base = await fetchCatalog()
  lastCatalogIds = new Set(base.map(model => model.id))
  const definitions = loadComboDefinitions()
  pruneRotation(definitions)
  const combos = buildComboCatalog(definitions, base)
  const auto = buildAutoCombo(loadShortlist(), base)
  if (auto && !combos.some(combo => combo.id === auto.id)) combos.unshift(auto)
  return { items: [...base, ...combos], combos }
}

function syntheticOpenRouter(id) {
  return {
    id,
    upstreamId: id,
    lane: 'openrouter',
    name: id,
    context: null,
    maxOutput: null,
    price: { input: null, output: null },
    free: false,
    vision: false,
    reasoning: false,
    tools: false,
    mayTrainOnYourPrompts: false,
  }
}

function upstreamRequest(entry, wantedStream) {
  const def = LANE_DEFINITIONS[entry.lane]
  const headers = {
    'content-type': 'application/json',
    accept: wantedStream ? 'text/event-stream' : 'application/json',
    'user-agent': seam.userAgent(),
  }
  if (entry.lane === 'openrouter') {
    if (!KEY) return { error: 'OPENROUTER_API_KEY 未配置' }
    headers.authorization = ['Bea', 'rer ', KEY].join('')
  } else if (entry.lane === 'opencode') {
    headers.authorization = ['Bea', 'rer ', 'public'].join('')
  } else if (entry.lane === 'kilo') {
    headers['http-referer'] = 'https://kilo.ai/'
    headers['x-title'] = 'Open Token'
  }
  const wire = entry.lane === 'opencode' && ['responses', 'messages'].includes(entry.wire)
    ? entry.wire : 'chat'
  const path = wire === 'responses'
    ? '/inference/openai/v1/responses'
    : wire === 'messages' ? '/inference/anthropic/v1/messages?beta=true' : def.chatPath
  return { url: `${def.base}${path}`, headers, wire, systemone: entry.lane === 'opencode' && entry.wire === 'systemone' }
}

function encodeUpstreamPayload(entry, payload, wire) {
  const base = { ...payload, model: entry.upstreamId }
  if (wire === 'responses') return chatRequestToResponses({ ...base, stream: false })
  if (wire === 'messages') return chatRequestToAnthropic({ ...base, stream: false })
  return base
}

/**
 * 发上游请求。OpenCode `systemone` 走独立的 /inference/systemone/v1/systemone 端点，
 * 请求体与响应形状都与 Chat 不同（见 systemoneQuestionFromChat / systemoneToChatCompletion）。
 */
async function sendUpstream(entry, upstream, payload, signal) {
  if (upstream.systemone) {
    const def = LANE_DEFINITIONS[entry.lane]
    const body = systemoneQuestionFromChat({ ...payload, model: entry.upstreamId })
    return fetch(`${def.base}${SYSTEMONE_DECISION_URL}`, {
      method: 'POST',
      headers: { ...upstream.headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
    })
  }
  return fetch(upstream.url, {
    method: 'POST',
    headers: upstream.headers,
    body: JSON.stringify(encodeUpstreamPayload(entry, payload, upstream.wire)),
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
  })
}

/**
 * TypeSafe System One（OpenCode `systemone` 出站）不是聊天补全，而是“对文本/状态做的
 * 概率决策”。Chat 请求里没有决策题结构，这里用固定问题把模型内容转成结构化选择/真值，
 * 响应再包装回普通 Chat Completion（JSON 或 SSE），调用方仍然看到一条 assistant 文本。
 *
 * 依据：@ai-sdk/typesafe-ai 3.0.52（typesafe-ai-decision-model.ts / decision-api.ts）
 * 的请求体 `{model,state,questions}` 与响应 `{model,answers,usage}`。
 */
const SYSTEMONE_DECISION_URL = '/inference/systemone/v1/systemone'
const SYSTEMONE_CHAT_PROMPT = 'Classify what the user wants. If the message is a greeting or small talk, choose chat; if it asks for information or an answer, choose answer; if it asks you to do something, choose action; otherwise choose other.'

function systemoneQuestionFromChat(payload) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : []
  const lines = messages.map((m) => {
    const role = typeof m?.role === 'string' ? m.role : 'user'
    const text = textFromChatContent(m?.content)
    return `${role}: ${text}`
  }).filter(line => line.trim() !== '')
  return {
    model: payload?.model,
    state: lines.join('\n').slice(0, 16_000),
    questions: {
      intent: {
        type: 'choice',
        instructions: SYSTEMONE_CHAT_PROMPT,
        criteria: {
          chat: 'Greetings, thanks, small talk',
          answer: 'A question asking for information or an explanation',
          action: 'A request to perform a task or change something',
          other: 'Anything else',
        },
      },
    },
  }
}

function textFromChatContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => {
    if (typeof part === 'string') return part
    if (typeof part?.text === 'string') return part.text
    if (typeof part?.content === 'string') return part.content
    return ''
  }).filter(Boolean).join('\n')
}

/** 把 System One 响应包装成 Chat Completions。 */
function systemoneToChatCompletion(response, { model, decision } = {}) {
  const answers = response?.answers ?? {}
  const intent = answers.intent ?? Object.values(answers).find(a => a?.type === 'choice')
  const choice = typeof intent?.choice === 'string' ? intent.choice : ''
  const confidence = typeof intent?.confidence === 'number' ? intent.confidence : null
  const reply = choice
    ? `${choice}${confidence === null ? '' : ` (${Math.round(confidence * 100)}%)`}`
    : 'other'
  const usage = response?.usage ?? {}
  return {
    id: `chatcmpl-systemone-${Date.now().toString(36)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model || response?.model || '',
    choices: [{
      index: 0,
      message: { role: 'assistant', content: reply },
      finish_reason: 'stop',
    }],
    usage: {
      prompt_tokens: Number(usage.input_tokens) || 0,
      completion_tokens: Number(usage.output_tokens) || 0,
      total_tokens: (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0),
    },
    systemone: { decision, choice, confidence, answers },
  }
}

function decodeUpstreamBody(wire, text, model) {
  let parsed
  try { parsed = JSON.parse(text) } catch {
    return { error: '上游响应不是合法 JSON' }
  }
  if (wire === 'responses') return { chat: responsesToChatCompletion(parsed, { model }) }
  if (wire === 'messages') return { chat: anthropicToChatCompletion(parsed, { model }) }
  if (wire === 'systemone') return { chat: systemoneToChatCompletion(parsed, { model, decision: true }) }
  return { chat: parsed }
}

function noteOutcome(entry, model, state, startedAt, retryAfter, payload) {
  availability.record(model, state, startedAt, retryAfter)
  if (state === 'available') usageCounts.set(model, (usageCounts.get(model) ?? 0) + 1)
  const message = payload?.error?.message ?? payload?.message ?? ''
  if (state === 'available') {
    breakers.clear(entry.lane)
    return
  }
  // 只有按出口共享额度的车道才需要车道级断路器；OpenRouter 的 429 只让单个模型冷却。
  if (state === 'lane-locked' && entry.lane === 'opencode') breakers.lock(entry.lane, { message })
  else if (entry.lane === 'opencode') {
    if (state === 'throttled') breakers.trip(entry.lane, { retryAfter, message })
  } else if (entry.lane === 'kilo' && state === 'quota-exhausted') {
    breakers.trip(entry.lane, { retryAfter, message })
  }
}

let lastMemberRefreshAt = 0
/**
 * 组合全部失败时的按需短名单刷新。
 * 只在持久状态开启且 10 分钟防抖窗口外触发，避免一次故障风暴反复打上游。
 */
function scheduleMemberRefresh(reason) {
  if (!stateFile || process.env.OPEN_TOKEN_REFRESH_ON_FAILURE === '0') return
  const now = Date.now()
  if (now - lastMemberRefreshAt < 10 * 60_000) return
  lastMemberRefreshAt = now
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
  try {
    const child = spawn(process.execPath, ['scripts/refresh-members.mjs'], {
      cwd: root,
      env: process.env,
      detached: true,
      stdio: 'ignore',
    })
    child.unref()
    seam.log(`shortlist refresh scheduled after ${reason}`)
  } catch (err) {
    seam.log(`shortlist refresh spawn failed: ${err?.message || err}`)
  }
}

function laneGate(entry, manual) {
  if (manual) return null
  // 只有按出口共享额度的车道才需要车道级断路器；OpenRouter 的 429 只让单个模型冷却。
  if (entry.lane !== 'opencode' && entry.lane !== 'kilo') return null
  const state = breakers.get(entry.lane)
  if (state.state === 'quota') {
    const seconds = Math.max(1, Math.ceil((state.retryAt - Date.now()) / 1000))
    return {
      status: 429,
      headers: { 'retry-after': String(seconds) },
      body: JSON.stringify({
        error: { message: 'Free-tier lane is cooling down after an upstream rate limit', type: 'rate_limit_error', code: 'lane_cooldown' },
      }),
    }
  }
  if (state.state === 'locked') {
    return {
      status: 403,
      headers: {},
      body: JSON.stringify({
        error: { message: 'Free-tier lane refused this client', type: 'permission_error', code: 'lane_locked' },
      }),
    }
  }
  return null
}

function modelGate(model, manual) {
  if (manual) return null
  const verdict = availability.get(model)
  if (verdict.state === 'throttled' || verdict.state === 'quota-exhausted') {
    const quota = verdict.state === 'quota-exhausted'
    const seconds = Math.max(1, Math.ceil((verdict.retryAt - Date.now()) / 1000))
    return {
      status: 429,
      headers: { 'retry-after': String(seconds) },
      body: JSON.stringify({
        error: {
          message: quota
            ? 'Model free quota is exhausted upstream'
            : 'Model is cooling down after an upstream rate limit',
          type: 'rate_limit_error',
          code: quota ? 'model_quota_exhausted' : 'model_cooldown',
        },
      }),
    }
  }
  return null
}

function sendAttemptError(res, last) {
  if (res.headersSent) {
    res.end()
    return
  }
  const body = last?.body ?? JSON.stringify({
    error: { message: 'All combo candidates failed', type: 'upstream_error', code: 'combo_exhausted' },
  })
  res.writeHead(last?.status ?? 502, {
    'content-type': last?.contentType || 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(last?.headers || {}),
  })
  res.end(body)
}

/**
 * 组合链的最终降级顺序：smart/usage/pace 先按配额/用量读数排，再做存活过滤并保持该顺序；
 * 其他策略（fallback/round-robin）在存活过滤后按状态、参数、延迟重排。
 * peek 不推进轮换游标，可用于 trajectory 预览。
 */
function comboChainOrdered(entry, catalog, { manual = false, peek = true } = {}) {
  const ranked = ['smart', 'usage', 'pace'].includes(entry.strategy)
  const members = comboMembers(entry, catalog)
  return orderChainByLiveness(
    comboChain(entry, catalog, {
      peek,
      ...(ranked ? { health: availability.healthMap(members), usage: usageFor(members) } : {}),
    }),
    { manual, latency: shortlistLatency(), keepOrder: ranked },
  )
}

/**
 * 运行一个组合链。任何候选在产生正文/工具调用增量之前失败，都整段丢弃并尝试下一环。
 * 一旦已向客户端提交输出，后续失败只能按普通流错误结束，绝不重放已输出正文。
 */
async function runCombo(entry, payload, req, res, { manual, signal, catalog }) {
  const chain = comboChainOrdered(entry, catalog, { manual })
  if (chain.length === 0) {
    scheduleMemberRefresh(`empty ${entry.id}`)
    return json(res, 503, {
      error: { message: `组合 ${entry.id} 当前没有可用成员`, type: 'configuration_error', code: 'combo_empty' },
    })
  }
  const wantedStream = payload.stream === true
  const startedCombo = Date.now()
  let last = null

  for (const candidate of chain) {
    if (res.destroyed) return
    const local = laneGate(candidate, manual) || modelGate(candidate.id, manual)
    if (local) {
      last = { status: local.status, headers: local.headers, body: local.body }
      continue
    }
    if (!manual) {
      const verdict = availability.get(candidate.id).state
      if (verdict === 'unavailable' || verdict === 'lane-locked' || verdict === 'region-blocked') continue
    }

    const upstream = upstreamRequest(candidate, wantedStream)
    if (upstream.error) {
      last = { status: 401, body: JSON.stringify({ error: { message: upstream.error, type: 'auth_error' } }) }
      continue
    }

    const startedAt = Date.now()
    seam.log(`combo=${entry.id} try lane=${candidate.lane} model=${candidate.upstreamId}`)
    let response
    try {
      response = await sendUpstream(candidate, upstream, payload, signal)
    } catch (err) {
      last = {
        status: 502,
        body: JSON.stringify({ error: { message: `候选 ${candidate.id} 请求失败: ${err?.message || err}`, type: 'upstream_error' } }),
      }
      continue
    }

    const retryAfter = response.headers.get('retry-after')
    const contentType = response.headers.get('content-type') || ''
    const isStream = contentType.includes('text/event-stream')

    if (!response.ok) {
      const text = await response.text()
      let parsed
      try { parsed = JSON.parse(text) } catch {}
      const state = classify(response.status, parsed)
      noteOutcome(candidate, candidate.id, state, startedAt, retryAfter, parsed)
      last = {
        status: response.status,
        headers: retryAfter ? { 'retry-after': retryAfter } : {},
        contentType: 'application/json; charset=utf-8',
        body: text,
      }
      continue
    }

    if (upstream.wire !== 'chat' || upstream.systemone) {
      const text = await response.text()
      const decoded = decodeUpstreamBody(upstream.systemone ? 'systemone' : upstream.wire, text, payload.model)
      if (decoded.error) {
        last = {
          status: 502,
          body: JSON.stringify({ error: { message: decoded.error, type: 'upstream_error' } }),
        }
        continue
      }
      const chat = decoded.chat
      const state = classify(200, chat)
      noteOutcome(candidate, candidate.id, state, startedAt, retryAfter, chat)
      if (state === 'available') {
        if (wantedStream) writeChatAsSSE(res, chat, retryAfter ? { 'retry-after': retryAfter } : {})
        else {
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            ...(retryAfter ? { 'retry-after': retryAfter } : {}),
          })
          res.end(JSON.stringify(chat))
        }
        availability.record(entry.id, 'available', startedAt)
        return
      }
      last = {
        status: 502,
        body: JSON.stringify({
          error: { message: `候选 ${candidate.id} 未产出可用响应`, type: 'upstream_error', code: 'combo_candidate_empty' },
        }),
      }
      continue
    }

    if (isStream && response.body) {
      const verdict = createStreamVerdict()
      const reader = response.body.getReader()
      const buffered = []
      let committed = false
      let streamError = false
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value) continue
          verdict.write(value)
          if (!committed) {
            buffered.push(value)
            if (verdict.outputStarted()) {
              res.writeHead(response.status, {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-store',
                connection: 'keep-alive',
                ...(retryAfter ? { 'retry-after': retryAfter } : {}),
              })
              for (const chunk of buffered.splice(0)) res.write(chunk)
              committed = true
            } else if (verdict.errored()) {
              streamError = true
              await reader.cancel().catch(() => {})
              break
            }
          } else {
            // 正文已开始后仍要留意错误帧，供出站校验使用。
            if (verdict.errored()) streamError = true
            if (!res.write(value)) await once(res, 'drain')
          }
        }
      } catch (err) {
        if (!committed) {
          await reader.cancel().catch(() => {})
          last = {
            status: 502,
            body: JSON.stringify({ error: { message: `候选 ${candidate.id} 流读取失败: ${err?.message || err}`, type: 'upstream_error' } }),
          }
          continue
        }
        res.end()
        noteOutcome(candidate, candidate.id, 'unknown', startedAt, retryAfter)
        availability.record(entry.id, 'unknown', startedAt)
        return
      }

      if (committed) {
        res.end()
        const state = verdict.finish()
        noteOutcome(candidate, candidate.id, state, startedAt, retryAfter)
        availability.record(entry.id, state === 'available' ? 'available' : 'unknown', startedAt)
        return
      }

      const state = verdict.finish()
      noteOutcome(candidate, candidate.id, state, startedAt, retryAfter)
      // 纯推理型上游只发 reasoning_content，没有正文增量时按判定结果整体转发，而不是误判为空。
      if (state === 'available') {
        res.writeHead(response.status, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          ...(retryAfter ? { 'retry-after': retryAfter } : {}),
        })
        for (const chunk of buffered.splice(0)) res.write(chunk)
        res.end()
        availability.record(entry.id, 'available', startedAt)
        return
      }
      last = {
        status: 502,
        body: JSON.stringify({
          error: {
            message: streamError ? `候选 ${candidate.id} 在输出前返回流内错误` : `候选 ${candidate.id} 未产出正文`,
            type: 'upstream_error',
            code: 'combo_candidate_empty',
          },
        }),
      }
      continue
    }

    const text = await response.text()
    let parsed
    try { parsed = JSON.parse(text) } catch {}
    const state = classify(response.status, parsed)
    noteOutcome(candidate, candidate.id, state, startedAt, retryAfter, parsed)
    if (state === 'available') {
      res.writeHead(response.status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...(retryAfter ? { 'retry-after': retryAfter } : {}),
      })
      res.end(text)
      availability.record(entry.id, 'available', startedAt)
      return
    }
    last = {
      status: 502,
      body: JSON.stringify({
        error: { message: `候选 ${candidate.id} 未产出可用响应`, type: 'upstream_error', code: 'combo_candidate_empty' },
      }),
    }
  }

  availability.record(entry.id, 'unknown', startedCombo)
  scheduleMemberRefresh(`exhausted ${entry.id}`)
  return sendAttemptError(res, last)
}

const collectText = async (stream) => {
  const chunks = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

function localChat(payload, clientRes) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payload))
    const abort = () => { if (!clientRes.writableEnded) localReq.destroy() }
    const localReq = http.request({
      host: '127.0.0.1',
      port: server.address()?.port || PORT,
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': body.length },
    }, (response) => {
      response.once('close', () => clientRes.off('close', abort))
      resolve(response)
    })
    clientRes.once('close', abort)
    localReq.on('error', reject)
    localReq.end(body)
  })
}

function errorEnvelope(protocol, status, text) {
  let parsed
  try { parsed = JSON.parse(text) } catch {}
  const message = parsed?.error?.message || text.slice(0, 500) || `HTTP ${status}`
  const type = parsed?.error?.type || parsed?.error?.code || 'upstream_error'
  const code = parsed?.error?.code || parsed?.error?.type || 'upstream_error'
  if (protocol === 'anthropic') {
    const type = status === 429 ? 'rate_limit_error'
      : status === 401 ? 'authentication_error'
        : status === 403 ? 'permission_error'
          : status === 400 ? 'invalid_request_error' : 'api_error'
    return { type: 'error', error: { type, message } }
  }
  return { error: { message, type, code } }
}

function protocolErrorStatus(status, text, protocol, headers = {}) {
  const envelope = errorEnvelope(protocol, status, text)
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
    body: JSON.stringify(envelope),
  }
}

function sendProtocolError(res, error) {
  res.writeHead(error.status, error.headers)
  res.end(error.body)
}

function feedChatCompletion(writer, chat) {
  const choice = chat?.choices?.[0] ?? {}
  const message = choice.message ?? {}
  const delta = {}
  if (typeof message.content === 'string' && message.content !== '') delta.content = message.content
  if (typeof message.reasoning_content === 'string' && message.reasoning_content !== '') {
    delta.reasoning_content = message.reasoning_content
  }
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    delta.tool_calls = message.tool_calls.map((call, index) => ({
      index,
      id: call.id,
      type: 'function',
      function: { name: call.function?.name, arguments: call.function?.arguments || '' },
    }))
  }
  writer.onData({
    choices: [{ delta, finish_reason: choice.finish_reason ?? null }],
    ...(chat?.usage ? { usage: chat.usage } : {}),
  })
}

async function handleResponses(req, res) {
  const raw = await readBody(req)
  let body
  try { body = JSON.parse(raw.toString('utf8')) } catch {
    return json(res, 400, { error: { message: '请求体不是合法 JSON', type: 'invalid_request_error' } })
  }
  if (typeof body?.model !== 'string' || body.model === '') {
    return json(res, 400, { error: { message: '缺少 model 字段', type: 'invalid_request_error' } })
  }
  let localRes
  try {
    localRes = await localChat(responsesRequestToChat(body), res)
  } catch (err) {
    return json(res, 502, { error: { message: String(err?.message || err), type: 'upstream_error' } })
  }
  const headers = {}
  if (localRes.headers['retry-after']) headers['retry-after'] = localRes.headers['retry-after']
  const contentType = String(localRes.headers['content-type'] || '')
  if (localRes.statusCode >= 400) {
    const text = await collectText(localRes)
    return sendProtocolError(res, protocolErrorStatus(localRes.statusCode, text, 'responses', headers))
  }
  const wantsStream = body.stream === true
  if (wantsStream && contentType.includes('text/event-stream')) {
    const writer = createResponsesStream(res, { model: body.model })
    const reader = createChatSSEReader(writer.onData)
    writer.start()
    try {
      for await (const chunk of localRes) reader.write(chunk)
      reader.end()
      writer.finish()
    } catch (err) {
      writer.onData({ error: { message: String(err?.message || err) } })
      writer.finish()
    }
    return
  }
  const text = await collectText(localRes)
  let chat
  try { chat = JSON.parse(text) } catch {
    return sendProtocolError(res, protocolErrorStatus(502, 'Chat response was not JSON', 'responses'))
  }
  if (wantsStream) {
    const writer = createResponsesStream(res, { model: body.model })
    writer.start()
    feedChatCompletion(writer, chat)
    writer.finish()
    return
  }
  return json(res, 200, chatToResponses(chat, { model: body.model }))
}

async function handleMessages(req, res) {
  const raw = await readBody(req)
  let body
  try { body = JSON.parse(raw.toString('utf8')) } catch {
    return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: '请求体不是合法 JSON' } })
  }
  if (typeof body?.model !== 'string' || body.model === '') {
    return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: '缺少 model 字段' } })
  }
  let localRes
  try {
    localRes = await localChat(anthropicRequestToChat(body), res)
  } catch (err) {
    return json(res, 502, { type: 'error', error: { type: 'api_error', message: String(err?.message || err) } })
  }
  const headers = {}
  if (localRes.headers['retry-after']) headers['retry-after'] = localRes.headers['retry-after']
  const contentType = String(localRes.headers['content-type'] || '')
  if (localRes.statusCode >= 400) {
    const text = await collectText(localRes)
    return sendProtocolError(res, protocolErrorStatus(localRes.statusCode, text, 'anthropic', headers))
  }
  const wantsStream = body.stream === true
  if (wantsStream && contentType.includes('text/event-stream')) {
    const writer = createAnthropicStream(res, { model: body.model })
    const reader = createChatSSEReader(writer.onData)
    writer.start()
    try {
      for await (const chunk of localRes) reader.write(chunk)
      reader.end()
      writer.finish()
    } catch (err) {
      writer.onData({ error: { message: String(err?.message || err) } })
      writer.finish()
    }
    return
  }
  const text = await collectText(localRes)
  let chat
  try { chat = JSON.parse(text) } catch {
    return sendProtocolError(res, protocolErrorStatus(502, 'Chat response was not JSON', 'anthropic'))
  }
  if (wantsStream) {
    const writer = createAnthropicStream(res, { model: body.model })
    writer.start()
    feedChatCompletion(writer, chat)
    writer.finish()
    return
  }
  return json(res, 200, chatToAnthropic(chat, { model: body.model }))
}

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
        lanes: enabledLanes(),
        lane_breakers: Object.fromEntries(enabledLanes().map(lane => [lane, breakers.get(lane)])),
        state_file: stateFile ? 'enabled' : 'disabled',
        recovery: recovery.stats(),
      })
    }

    if (route === 'GET /v1/models') {
      const all = url.searchParams.get('all') === '1'
      const sort = url.searchParams.get('sort') || 'recommended'
      const exposeRegion = url.searchParams.get('region') === '1'
      const { items: full } = await catalogWithCombos()
      const items = (all ? full : full.filter(m => m.free || m.lane === 'combo'))
        .filter(m => !ALLOW.length || ALLOW.includes(m.id))
      const visible = sortModels(all ? items : availability.picker(items, { exposeRegion }), sort)
      // trajectory 暴露每个组合当前会按什么顺序降级，便于排查“为什么先打这个模型”。
      const trajectory = Object.fromEntries(
        items.filter(m => m.lane === 'combo' && Array.isArray(m.combo))
          .map(combo => [combo.id, comboChainOrdered(combo, full).map(m => m.id)]),
      )
      return json(res, 200, { object: 'list', data: visible.map(toModelObject), trajectory })
    }

    if (route === 'POST /v1/responses') {
      return await handleResponses(req, res)
    }

    if (route === 'POST /v1/messages/count_tokens') {
      const raw = await readBody(req)
      let body
      try { body = JSON.parse(raw.toString('utf8')) } catch {
        return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: '请求体不是合法 JSON' } })
      }
      return json(res, 200, countTokens(body))
    }

    if (route === 'POST /v1/messages') {
      return await handleMessages(req, res)
    }

    if (route === 'POST /v1/chat/completions') {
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

      const { items: catalogItems } = await catalogWithCombos()
      const entry = catalogItems.find(m => m.id === model)
        ?? (model === 'combo:auto' ? catalogItems.find(m => m.id === 'open-token:auto') : null)
        ?? (model.startsWith('opencode/') || model.startsWith('kilo/') || model.startsWith('combo:') || model.startsWith('open-token:')
          ? null : syntheticOpenRouter(model))
      if (!entry) {
        return json(res, 404, { error: { message: `未知模型 ${model}`, type: 'invalid_request_error' } })
      }
      if (entry.lane === 'openrouter' && !KEY) {
        return json(res, 401, { error: { message: 'OPENROUTER_API_KEY 未配置', type: 'auth_error' } })
      }

      const manual = isManualProbe(req)
      const outboundPayload = compressToolMessages(payload)
      const controller = new AbortController()
      const abortOnClientClose = () => { if (!res.writableEnded) controller.abort() }
      res.once('close', abortOnClientClose)

      if (entry.lane === 'combo') {
        return await runCombo(entry, outboundPayload, req, res, {
          manual,
          signal: controller.signal,
          catalog: catalogItems,
        })
      }

      const gate = laneGate(entry, manual) || modelGate(model, manual)
      if (gate) {
        return json(res, gate.status, JSON.parse(gate.body), gate.headers)
      }

      const wantedStream = payload.stream === true
      seam.log(`proxy lane=${entry.lane} model=${entry.upstreamId} stream=${wantedStream}${manual ? ' manual=1' : ''}`)

      const upstream = upstreamRequest(entry, wantedStream)
      if (upstream.error) return json(res, 401, { error: { message: upstream.error, type: 'auth_error' } })

      const startedAt = Date.now()
      const response = await sendUpstream(entry, upstream, outboundPayload, controller.signal)

      const retryAfter = response.headers.get('retry-after')
      const isStream = (response.headers.get('content-type') || '').includes('text/event-stream')

      if (upstream.wire !== 'chat' || upstream.systemone) {
        const text = await response.text()
        let parsed
        try { parsed = JSON.parse(text) } catch {}
        if (!response.ok) {
          noteOutcome(entry, model, classify(response.status, parsed), startedAt, retryAfter, parsed)
          // 透传上游错误码，客户端才能区分“车道额度墙”和“单模型冷却”。
          return json(res, response.status, {
            error: {
              message: parsed?.error?.message || parsed?.message || text.slice(0, 500) || `upstream HTTP ${response.status}`,
              type: 'upstream_error',
              code: parsed?.error?.code || parsed?.error?.type,
            },
          }, retryAfter ? { 'retry-after': retryAfter } : {})
        }
        const decoded = decodeUpstreamBody(upstream.systemone ? 'systemone' : upstream.wire, text, model)
        if (decoded.error) {
          noteOutcome(entry, model, 'unknown', startedAt, retryAfter)
          return json(res, 502, { error: { message: decoded.error, type: 'upstream_error' } })
        }
        const chat = decoded.chat
        const state = classify(200, chat)
        noteOutcome(entry, model, state, startedAt, retryAfter, chat)
        if (wantedStream) return writeChatAsSSE(res, chat, retryAfter ? { 'retry-after': retryAfter } : {})
        return json(res, 200, chat, retryAfter ? { 'retry-after': retryAfter } : {})
      }

      if (isStream && response.body) {
        res.writeHead(response.status, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          ...(retryAfter ? { 'retry-after': retryAfter } : {}),
        })
        const streamVerdict = createStreamVerdict()
        const inspect = new Transform({
          transform(chunk, _encoding, done) { streamVerdict.write(chunk); done(null, chunk) },
        })
        pipeline(Readable.fromWeb(response.body), inspect, res, error => {
          if (!error) noteOutcome(entry, model, response.ok ? streamVerdict.finish() : classify(response.status), startedAt, retryAfter)
        })
        return
      }

      const text = await response.text()
      let result
      try { result = JSON.parse(text) } catch {}
      noteOutcome(entry, model, classify(response.status, result), startedAt, retryAfter, result)
      res.writeHead(response.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(retryAfter ? { 'retry-after': retryAfter } : {}) })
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
  const line = `listening http://${HOST}:${PORT} · key=${mask(KEY)} · lanes=${enabledLanes().join(',')} · allowlist=${ALLOW.length ? ALLOW.length + ' 个' : '全部'}`
  console.error(`[fmr] ${line}`)
  if (!KEY) console.error('[fmr] 警告：OPENROUTER_API_KEY 未设置，OpenRouter 车道聊天请求将返回 401；公共免费车道不需要它')
})

/**
 * 内部探测：绕开本地冷却拦截，向上游发一次极短请求，用真实结果刷新状态。
 * 与外部请求共用同一出口与日志，marked 为 manual 以免被 modelGate 拦回。
 */
async function probeModelInternally(id, { timeoutMs = 20_000 } = {}) {
  try {
    const { items } = await catalogWithCombos()
    const entry = items.find(row => row.id === id)
    if (!entry || entry.lane === 'combo') return 'missing'
    const upstream = upstreamRequest(entry, false)
    if (upstream.error) return 'failed'
    const startedAt = Date.now()
    const payload = { model: entry.upstreamId, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8, stream: false }
    const response = await sendUpstream(entry, upstream, payload, AbortSignal.timeout(timeoutMs))
    const retryAfter = response.headers.get('retry-after')
    const text = await response.text()
    let parsed
    try { parsed = JSON.parse(text) } catch {}
    // 非 Chat 出站（responses/messages/systemone）的响应体要先转成 Chat 形状再判定可用性。
    const decoded = response.ok && (upstream.wire !== 'chat' || upstream.systemone)
      ? decodeUpstreamBody(upstream.systemone ? 'systemone' : upstream.wire, text, id)
      : null
    const subject = decoded?.chat ?? parsed
    const state = classify(response.status, subject)
    noteOutcome(entry, id, state, startedAt, retryAfter, subject)
    if (state === 'available') breakers.clear(entry.lane)
    return state === 'available' ? 'available' : 'failed'
  } catch {
    return 'failed'
  }
}

const recovery = startRecoveryProber({
  enabled: stateFile !== null && process.env.OPEN_TOKEN_RECOVERY !== '0',
  intervalMs: Number(process.env.OPEN_TOKEN_RECOVERY_INTERVAL_MS) || undefined,
  probeWithinMs: Number(process.env.OPEN_TOKEN_RECOVERY_WITHIN_MS) || undefined,
  candidates: () => availability.snapshot()
    .filter(row => lastCatalogIds.has(row.id))
    .filter(row => row.state === 'throttled' || row.state === 'quota-exhausted')
    .map(row => ({ id: row.id, state: row.state, retryAt: row.retryAt })),
  probe: (id) => probeModelInternally(id),
  onResult: ({ id, outcome }) => {
    if (outcome === 'available') seam.log(`recovery probe ok model=${id}`)
  },
})

const shutdown = () => {
  try { recovery.stop() } catch {}
  try { persistState() } catch {}
  server.close(() => process.exit(0))
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
