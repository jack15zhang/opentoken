/**
 * 工具输出压缩（默认开启，可设 OPEN_TOKEN_COMPRESS_TOOL_OUTPUT=0 关闭）。
 *
 * 只在请求发出前处理 role:"tool" 的字符串内容：
 *   - 报错类结果原样保留，避免把诊断信息压没。
 *   - 折叠连续重复行并截断超长行。
 *   - 过长输出保留头尾并标注省略行数。
 *   - 任何异常或结果不小于原文时原样返回；管线幂等。
 *
 * @module src/compress.js
 */

const MIN_BYTES = 4096
const MAX_LINE = 500
const MAX_LINES = 400
const HEAD_LINES = 300
const TAIL_LINES = 50
const ERROR_HINT = /(^|\n)\s*(traceback \(most recent call last\)|error:|fatal:|panic:|command not found|permission denied)/i

export function compressToolContent(content) {
  if (typeof content !== 'string' || Buffer.byteLength(content) < MIN_BYTES) return content
  if (ERROR_HINT.test(content)) return content

  const original = content
  const lines = original.split(/\r?\n/)
  const compacted = []
  let duplicates = 0
  let last = null
  const flush = () => {
    if (duplicates > 0 && last !== null) compacted.push(`${last}  … [${duplicates + 1} repeated lines]`)
    duplicates = 0
    last = null
  }
  for (const line of lines) {
    if (line === last) {
      duplicates += 1
      continue
    }
    flush()
    last = line
    compacted.push(line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)} … [${line.length - MAX_LINE} chars truncated]` : line)
  }
  flush()

  let output
  if (compacted.length > MAX_LINES) {
    output = [
      ...compacted.slice(0, HEAD_LINES),
      `… [${compacted.length - HEAD_LINES - TAIL_LINES} lines omitted]`,
      ...compacted.slice(-TAIL_LINES),
    ].join('\n')
  } else {
    output = compacted.join('\n')
  }
  return output.length > 0 && output.length < original.length ? output : original
}

/** 返回一份消息已压缩的请求副本；没有可压缩内容时返回原对象。 */
export function compressToolMessages(payload) {
  if (process.env.OPEN_TOKEN_COMPRESS_TOOL_OUTPUT === '0') return payload
  if (!payload || !Array.isArray(payload.messages)) return payload
  let changed = false
  const messages = payload.messages.map(message => {
    if (message?.role !== 'tool' || typeof message.content !== 'string') return message
    const compressed = compressToolContent(message.content)
    if (compressed === message.content) return message
    changed = true
    return { ...message, content: compressed }
  })
  return changed ? { ...payload, messages } : payload
}
