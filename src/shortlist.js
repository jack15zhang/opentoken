/**
 * 自动短名单：从已测试可用的模型中生成 `open-token:auto` 的成员顺序。
 *
 * 短名单文件（默认 ~/.config/open-token/shortlist.json）只保存模型 id，
 * 不保存凭据或对话。网关把短名单展开成普通 combo，复用已有的正文前降级、
 * 429/404 跳过和顺序轮换逻辑。
 *
 * @module src/shortlist.js
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildComboCatalog, normalizeCombos } from './combos.js'

export const AUTO_COMBO_ID = 'open-token:auto'
export const DEFAULT_SHORTLIST = [
  'kilo/nvidia/nemotron-3-ultra-550b-a55b:free',
  'openrouter/meta/muse-ember-1.1:free',
  'kilo/nvidia/nemotron-3.5-super-vl:free',
]

/** 质量粗排：先按人工优先级，再按上下文/输出/能力。 */
export const QUALITY_ORDER = [
  'kilo/nvidia/nemotron-3-ultra-550b-a55b:free',
  'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
  'kilo/meta/muse-ember-1.1:free',
  'openrouter/meta/muse-ember-1.1:free',
  'kilo/nvidia/nemotron-3.5-super-vl:free',
  'openrouter/nvidia/nemotron-3.5-super-vl:free',
  'kilo/recursive/flint-v1.1:free',
  'openrouter/recursive/flint-v1.1:free',
  'kilo/nvidia/nemotron-3.5-lightning:free',
  'openrouter/nvidia/nemotron-3.5-lightning:free',
  'kilo/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'openrouter/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'kilo/upstage/solar-mini-4-5-free',
  'kilo/stealth/glyph-cluster',
  'kilo/openrouter/free',
  'openrouter/openrouter/free',
]

export function shortlistPath() {
  if (typeof process.env.OPEN_TOKEN_SHORTLIST_FILE === 'string') {
    if (process.env.OPEN_TOKEN_SHORTLIST_FILE === '') return null
    return process.env.OPEN_TOKEN_SHORTLIST_FILE || null
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
  return path.join(base, 'open-token', 'shortlist.json')
}

export function loadShortlist() {
  const file = shortlistPath()
  if (!file) return { models: [], source: 'disabled' }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    const models = (Array.isArray(parsed?.models) ? parsed.models : [])
      .map(value => {
        const row = typeof value === 'string' ? { id: value } : value
        const id = String(row?.id ?? '').trim()
        if (!id) return null
        const entry = Number.isFinite(Number(row?.ms)) && Number(row.ms) >= 0 ? { id, ms: Math.round(Number(row.ms)) } : { id }
        if (Number.isFinite(Number(row?.fails)) && Number(row.fails) > 0) entry.fails = Math.trunc(Number(row.fails))
        return entry
      })
      .filter(Boolean)
    return { models: models.length ? models : DEFAULT_SHORTLIST, source: file }
  } catch {
    return { models: DEFAULT_SHORTLIST, source: 'default' }
  }
}

export function saveShortlist(models, { testedAt = Date.now() } = {}) {
  const file = shortlistPath()
  if (!file) throw new Error('shortlist file is disabled')
  // 条目可为 id 字符串或 { id, ms }；保留实测延迟供降级顺序参考，不保存任何凭据。
  const seen = new Set()
  const unique = []
  for (const item of Array.isArray(models) ? models : []) {
    const row = typeof item === 'string' ? { id: item } : item
    const id = String(row?.id ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const entry = Number.isFinite(Number(row?.ms)) && Number(row.ms) >= 0 ? { id, ms: Math.round(Number(row.ms)) } : { id }
    if (Number.isFinite(Number(row?.fails)) && Number(row.fails) > 0) entry.fails = Math.trunc(Number(row.fails))
    unique.push(entry)
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, testedAt, models: unique }, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
  return file
}

export function qualityScore(entry) {
  const priority = QUALITY_ORDER.indexOf(entry.id)
  const rank = priority >= 0 ? priority : 1000
  const context = Math.min(Number(entry.context) || 0, 1_000_000) / 10_000
  const output = Math.min(Number(entry.maxOutput) || 0, 500_000) / 10_000
  const capabilities = (entry.reasoning ? 30 : 0) + (entry.vision ? 15 : 0) + (entry.tools ? 5 : 0)
  return rank * 1000 - context - output - capabilities
}

export function buildAutoCombo(shortlist, catalog) {
  const ids = (Array.isArray(shortlist?.models) ? shortlist.models : DEFAULT_SHORTLIST)
    .map(value => (typeof value === 'string' ? value : value?.id))
    .filter(Boolean)
  if (ids.length === 0) return null
  // auto 用 smart：优先健康、冷却中的成员让位；实测延迟仍由网关的存活排序在同状态内提速。
  const definitions = normalizeCombos([{
    id: AUTO_COMBO_ID,
    name: 'Auto (tested)',
    models: ids,
    strategy: 'smart',
  }])
  return buildComboCatalog(definitions, catalog)[0] ?? null
}
