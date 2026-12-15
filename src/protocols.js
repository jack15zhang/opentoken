/**
 * Chat Completions <-> OpenAI Responses / Anthropic Messages 桥接。
 *
 * 上游各车道目前都以 Chat Completions 为主；本地网关对外补齐另两种线协议：
 *   - /v1/responses
 *   - /v1/messages (+ /v1/messages/count_tokens)
 *
 * 这里只做协议转换，不直接发上游请求。未知字段不强行透传，避免把只在某一
 * 协议上有意义的参数误送给另一协议。
 *
 * @module src/protocols.js
 */

import { randomUUID } from 'node:crypto'

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const asString = (v) => typeof v === 'string' ? v : ''

function textFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => {
    if (typeof part === 'string') return part
    if (typeof part?.text === 'string') return part.text
    if (typeof part?.content === 'string') return part.content
    return ''
  }).join('')
}

function chatContentFromParts(parts) {
  const out = []
  for (const part of parts) {
    if (typeof part === 'string') { out.push({ type: 'text', text: part }); continue }
    if (!isObject(part)) continue
    const type = part.type
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      out.push({ type: 'text', text: asString(part.text) })
    } else if (type === 'input_image') {
      const url = typeof part.image_url === 'string' ? part.image_url : asString(part.image_url?.url)
      if (url) out.push({ type: 'image_url', image_url: { url } })
    } else if (type === 'image_url' && part.image_url) {
      out.push({ type: 'image_url', image_url: typeof part.image_url === 'string' ? { url: part.image_url } : part.image_url })
    } else if (type === 'image' && part.source) {
      const src = part.source
      if (src.type === 'base64' && src.data) {
        out.push({ type: 'image_url', image_url: { url: `data:${src.media_type || 'image/png'};base64,${src.data}` } })
      } else if (src.type === 'url' && src.url) {
        out.push({ type: 'image_url', image_url: { url: src.url } })
      }
    }
  }
  return out
}

function compactMessage(message) {
  // A text-only array is accepted by most Chat servers, but a string is safer.
  if (Array.isArray(message.content) && message.content.every(p => p.type === 'text')) {
    message.content = message.content.map(p => p.text).join('')
  }
  if (Array.isArray(message.content) && message.content.length === 0) message.content = ''
  return message
}

function chatToolsFromResponses(tools) {
  const out = []
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (!isObject(tool)) continue
    if (tool.type === 'function' && typeof tool.name === 'string') {
      out.push({
        type: 'function',
        function: {
          name: tool.name,
          ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
          ...(isObject(tool.parameters) ? { parameters: tool.parameters } : {}),
        },
      })
    } else if (tool.type === 'function' && isObject(tool.function)) {
      out.push(tool)
    }
  }
  return out
}

function chatToolChoiceFromResponses(choice) {
  if (typeof choice === 'string') return ['auto', 'none', 'required'].includes(choice) ? choice : undefined
  if (isObject(choice) && choice.type === 'function') {
    const name = choice.name ?? choice.function?.name
    if (typeof name === 'string') return { type: 'function', function: { name } }
  }
  return undefined
}

/** OpenAI Responses 请求 -> Chat Completions 请求。 */
export function responsesRequestToChat(body) {
  const input = body?.input
  const messages = []
  if (typeof body?.instructions === 'string' && body.instructions !== '') {
    messages.push({ role: 'system', content: body.instructions })
  }
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input })
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === 'string') {
        messages.push({ role: 'user', content: item })
        continue
      }
      if (!isObject(item)) continue
      if (item.type === 'function_call') {
        const call = {
          id: asString(item.call_id) || asString(item.id) || `call_${randomUUID().slice(0, 8)}`,
          type: 'function',
          function: { name: asString(item.name), arguments: asString(item.arguments) || '{}' },
        }
        const last = messages[messages.length - 1]
        if (last?.role === 'assistant' && Array.isArray(last.tool_calls) && (typeof last.content === 'string' ? last.content === '' : true)) {
          last.tool_calls.push(call)
        } else {
          messages.push({ role: 'assistant', content: null, tool_calls: [call] })
        }
        continue
      }
      if (item.type === 'function_call_output') {
        messages.push({
          role: 'tool',
          tool_call_id: asString(item.call_id) || asString(item.id),
          content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? ''),
        })
        continue
      }
      if (item.type === 'message' || typeof item.role === 'string') {
        const role = item.role === 'developer' ? 'system' : item.role
        if (!['system', 'user', 'assistant', 'tool'].includes(role)) continue
        let content
        if (typeof item.content === 'string') content = item.content
        else if (Array.isArray(item.content)) content = chatContentFromParts(item.content)
        else content = ''
        messages.push(compactMessage({ role, content }))
      }
    }
  }

  const chat = {
    model: body?.model,
    messages,
    stream: body?.stream === true,
  }
  if (Number.isFinite(Number(body?.max_output_tokens))) chat.max_tokens = Number(body.max_output_tokens)
  if (Number.isFinite(Number(body?.temperature))) chat.temperature = Number(body.temperature)
  if (Number.isFinite(Number(body?.top_p))) chat.top_p = Number(body.top_p)
  if (typeof body?.reasoning?.effort === 'string') chat.reasoning_effort = body.reasoning.effort
  const tools = chatToolsFromResponses(body?.tools)
  if (tools.length > 0) chat.tools = tools
  const choice = chatToolChoiceFromResponses(body?.tool_choice)
  if (choice !== undefined) chat.tool_choice = choice
  return chat
}

function usageToResponses(usage) {
  return {
    input_tokens: Number(usage?.prompt_tokens || 0),
    input_tokens_details: { cached_tokens: Number(usage?.prompt_tokens_details?.cached_tokens || 0) },
    output_tokens: Number(usage?.completion_tokens || 0),
    output_tokens_details: { reasoning_tokens: Number(usage?.completion_tokens_details?.reasoning_tokens || 0) },
    total_tokens: Number(usage?.total_tokens || 0),
  }
}

function parseArguments(value) {
  if (isObject(value)) return value
  if (typeof value !== 'string' || value.trim() === '') return {}
  try {
    const parsed = JSON.parse(value)
    return isObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** Chat Completions 完整响应 -> Responses 完整响应。 */
export function chatToResponses(chat, { model } = {}) {
  const choice = chat?.choices?.[0] ?? {}
  const message = choice.message ?? {}
  const text = textFromContent(message.content)
  const output = []
  if (typeof message.reasoning_content === 'string' && message.reasoning_content !== '') {
    output.push({
      type: 'reasoning',
      id: `rs_${randomUUID().slice(0, 12)}`,
      status: 'completed',
      summary: [{ type: 'summary_text', text: message.reasoning_content }],
    })
  }
  if (text !== '') {
    output.push({
      type: 'message',
      id: `msg_${randomUUID().slice(0, 12)}`,
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    })
  }
  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    output.push({
      type: 'function_call',
      id: asString(call.id) || `fc_${randomUUID().slice(0, 12)}`,
      call_id: asString(call.id) || `call_${randomUUID().slice(0, 12)}`,
      name: asString(call.function?.name),
      arguments: asString(call.function?.arguments) || '{}',
      status: 'completed',
    })
  }
  const incomplete = choice.finish_reason === 'length'
  return {
    id: `resp_${randomUUID().slice(0, 16)}`,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: incomplete ? 'incomplete' : 'completed',
    ...(incomplete ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
    model: model || chat?.model || '',
    output,
    output_text: text,
    usage: usageToResponses(chat?.usage),
  }
}

/** Chat Completions 请求 -> OpenAI Responses 请求（用于 OpenCode responses 出站）。 */
export function chatRequestToResponses(chat) {
  const instructions = []
  const input = []
  for (const message of Array.isArray(chat?.messages) ? chat.messages : []) {
    if (!isObject(message)) continue
    if (message.role === 'system') {
      instructions.push(textFromContent(message.content))
      continue
    }
    if (message.role === 'user') {
      const content = Array.isArray(message.content)
        ? message.content.map(part => {
          if (typeof part === 'string') return { type: 'input_text', text: part }
          if (part?.type === 'text') return { type: 'input_text', text: asString(part.text) }
          if (part?.type === 'image_url') {
            const url = typeof part.image_url === 'string' ? part.image_url : asString(part.image_url?.url)
            return url ? { type: 'input_image', image_url: url } : null
          }
          return null
        }).filter(Boolean)
        : [{ type: 'input_text', text: textFromContent(message.content) }]
      input.push({ role: 'user', content })
      continue
    }
    if (message.role === 'assistant') {
      const text = textFromContent(message.content)
      if (text !== '') input.push({ role: 'assistant', content: [{ type: 'output_text', text }] })
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        input.push({
          type: 'function_call',
          call_id: asString(call.id),
          name: asString(call.function?.name),
          arguments: asString(call.function?.arguments) || '{}',
        })
      }
      continue
    }
    if (message.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: asString(message.tool_call_id),
        output: typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? ''),
      })
    }
  }
  const out = { model: chat?.model, input, stream: chat?.stream === true }
  if (instructions.filter(Boolean).length > 0) out.instructions = instructions.filter(Boolean).join('\n')
  if (Number.isFinite(Number(chat?.max_tokens))) out.max_output_tokens = Number(chat.max_tokens)
  if (Number.isFinite(Number(chat?.temperature))) out.temperature = Number(chat.temperature)
  if (Number.isFinite(Number(chat?.top_p))) out.top_p = Number(chat.top_p)
  if (typeof chat?.reasoning_effort === 'string') out.reasoning = { effort: chat.reasoning_effort }
  const tools = chatToolsFromResponses(chat?.tools)
  if (tools.length > 0) {
    out.tools = tools.map(tool => ({
      type: 'function',
      name: tool.function.name,
      ...(tool.function.description ? { description: tool.function.description } : {}),
      ...(tool.function.parameters ? { parameters: tool.function.parameters } : {}),
    }))
  }
  if (chat?.tool_choice !== undefined) {
    if (typeof chat.tool_choice === 'string') out.tool_choice = chat.tool_choice
    else if (isObject(chat.tool_choice?.function) && typeof chat.tool_choice.function.name === 'string') {
      out.tool_choice = { type: 'function', name: chat.tool_choice.function.name }
    }
  }
  return out
}

/** OpenAI Responses 完整响应 -> Chat Completions 响应。 */
export function responsesToChatCompletion(response, { model } = {}) {
  const output = Array.isArray(response?.output) ? response.output : []
  let text = ''
  let reasoning = ''
  const toolCalls = []
  for (const item of output) {
    if (item?.type === 'message') {
      for (const part of Array.isArray(item.content) ? item.content : []) {
        if (part?.type === 'output_text') text += asString(part.text)
      }
    } else if (item?.type === 'reasoning') {
      for (const part of Array.isArray(item.summary) ? item.summary : []) {
        if (part?.type === 'summary_text') reasoning += asString(part.text)
      }
    } else if (item?.type === 'function_call') {
      toolCalls.push({
        id: asString(item.call_id) || asString(item.id),
        type: 'function',
        function: { name: asString(item.name), arguments: asString(item.arguments) || '{}' },
      })
    }
  }
  const finish = response?.status === 'incomplete' ? 'length' : toolCalls.length > 0 ? 'tool_calls' : 'stop'
  return {
    id: `chatcmpl-${randomUUID().slice(0, 12)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model || response?.model || '',
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: text === '' && toolCalls.length > 0 ? null : text,
        ...(reasoning !== '' ? { reasoning_content: reasoning } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: finish,
    }],
    usage: {
      prompt_tokens: Number(response?.usage?.input_tokens || 0),
      completion_tokens: Number(response?.usage?.output_tokens || 0),
      total_tokens: Number(response?.usage?.total_tokens || 0),
    },
  }
}

function anthropicSystemText(system) {
  if (typeof system === 'string') return system
  if (Array.isArray(system)) return system.map(b => typeof b?.text === 'string' ? b.text : '').join('\n')
  return ''
}

function anthropicToolResultContent(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(block => {
      if (typeof block === 'string') return block
      if (block?.type === 'text') return asString(block.text)
      if (block?.type === 'image') return '[image]'
      return ''
    }).filter(Boolean).join('\n')
  }
  if (content === undefined || content === null) return ''
  return JSON.stringify(content)
}

/** Anthropic Messages 请求 -> Chat Completions 请求。 */
export function anthropicRequestToChat(body) {
  const messages = []
  const system = anthropicSystemText(body?.system)
  if (system !== '') messages.push({ role: 'system', content: system })
  for (const row of Array.isArray(body?.messages) ? body.messages : []) {
    if (!isObject(row)) continue
    const role = row.role === 'assistant' ? 'assistant' : 'user'
    if (typeof row.content === 'string') {
      messages.push({ role, content: row.content })
      continue
    }
    const blocks = Array.isArray(row.content) ? row.content : []
    if (role === 'user') {
      for (const block of blocks) {
        if (block?.type !== 'tool_result') continue
        messages.push({
          role: 'tool',
          tool_call_id: asString(block.tool_use_id),
          content: anthropicToolResultContent(block.content),
        })
      }
      const parts = chatContentFromParts(blocks.filter(b => b?.type === 'text' || b?.type === 'image'))
      if (parts.length > 0) messages.push(compactMessage({ role: 'user', content: parts }))
    } else {
      const text = blocks.filter(b => b?.type === 'text').map(b => asString(b.text)).join('')
      const toolCalls = []
      for (const block of blocks) {
        if (block?.type !== 'tool_use') continue
        toolCalls.push({
          id: asString(block.id) || `call_${randomUUID().slice(0, 8)}`,
          type: 'function',
          function: { name: asString(block.name), arguments: JSON.stringify(block.input ?? {}) },
        })
      }
      const message = { role: 'assistant', content: text }
      if (toolCalls.length > 0) {
        message.tool_calls = toolCalls
        if (text === '') message.content = null
      }
      if (text !== '' || toolCalls.length > 0) messages.push(message)
    }
  }

  const chat = {
    model: body?.model,
    messages,
    stream: body?.stream === true,
  }
  if (Number.isFinite(Number(body?.max_tokens))) chat.max_tokens = Number(body.max_tokens)
  if (Number.isFinite(Number(body?.temperature))) chat.temperature = Number(body.temperature)
  if (Number.isFinite(Number(body?.top_p))) chat.top_p = Number(body.top_p)
  if (Array.isArray(body?.stop_sequences) && body.stop_sequences.length > 0) chat.stop = body.stop_sequences
  if (Array.isArray(body?.tools)) {
    const tools = body.tools.filter(t => isObject(t) && typeof t.name === 'string').map(t => ({
      type: 'function',
      function: {
        name: t.name,
        ...(typeof t.description === 'string' ? { description: t.description } : {}),
        ...(isObject(t.input_schema) ? { parameters: t.input_schema } : {}),
      },
    }))
    if (tools.length > 0) chat.tools = tools
  }
  if (isObject(body?.tool_choice)) {
    if (body.tool_choice.type === 'auto') chat.tool_choice = 'auto'
    else if (body.tool_choice.type === 'any') chat.tool_choice = 'required'
    else if (body.tool_choice.type === 'none') chat.tool_choice = 'none'
    else if (body.tool_choice.type === 'tool' && typeof body.tool_choice.name === 'string') {
      chat.tool_choice = { type: 'function', function: { name: body.tool_choice.name } }
    }
  }
  return chat
}

function usageToAnthropic(usage) {
  return {
    input_tokens: Number(usage?.prompt_tokens || 0),
    output_tokens: Number(usage?.completion_tokens || 0),
  }
}

/** Chat Completions 完整响应 -> Anthropic Message。 */
export function chatToAnthropic(chat, { model } = {}) {
  const choice = chat?.choices?.[0] ?? {}
  const message = choice.message ?? {}
  const content = []
  if (typeof message.reasoning_content === 'string' && message.reasoning_content !== '') {
    content.push({ type: 'thinking', thinking: message.reasoning_content })
  }
  const text = textFromContent(message.content)
  if (text !== '') content.push({ type: 'text', text })
  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    content.push({
      type: 'tool_use',
      id: asString(call.id) || `toolu_${randomUUID().slice(0, 12)}`,
      name: asString(call.function?.name),
      input: parseArguments(call.function?.arguments),
    })
  }
  const hasTools = content.some(b => b.type === 'tool_use')
  const stopReason = choice.finish_reason === 'length' ? 'max_tokens'
    : choice.finish_reason === 'tool_calls' || hasTools ? 'tool_use'
      : 'end_turn'
  return {
    id: `msg_${randomUUID().slice(0, 16)}`,
    type: 'message',
    role: 'assistant',
    model: model || chat?.model || '',
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: usageToAnthropic(chat?.usage),
  }
}

function chatImageToAnthropic(part) {
  const url = typeof part?.image_url === 'string' ? part.image_url : asString(part?.image_url?.url)
  if (!url) return null
  const data = /^data:([^;]+);base64,(.+)$/i.exec(url)
  if (data) return { type: 'image', source: { type: 'base64', media_type: data[1], data: data[2] } }
  return { type: 'image', source: { type: 'url', url } }
}

/** Chat Completions 请求 -> Anthropic Messages 请求（用于 OpenCode messages 出站）。 */
export function chatRequestToAnthropic(chat) {
  const system = []
  const messages = []
  for (const message of Array.isArray(chat?.messages) ? chat.messages : []) {
    if (!isObject(message)) continue
    if (message.role === 'system') {
      system.push(textFromContent(message.content))
      continue
    }
    if (message.role === 'tool') {
      const block = {
        type: 'tool_result',
        tool_use_id: asString(message.tool_call_id),
        content: typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? ''),
      }
      const last = messages[messages.length - 1]
      if (last?.role === 'user' && Array.isArray(last.content) && last.content.every(b => b.type === 'tool_result')) {
        last.content.push(block)
      } else {
        messages.push({ role: 'user', content: [block] })
      }
      continue
    }
    const blocks = []
    if (typeof message.content === 'string') {
      if (message.content !== '') blocks.push({ type: 'text', text: message.content })
    } else if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (typeof part === 'string') blocks.push({ type: 'text', text: part })
        else if (part?.type === 'text') blocks.push({ type: 'text', text: asString(part.text) })
        else if (part?.type === 'image_url') {
          const image = chatImageToAnthropic(part)
          if (image) blocks.push(image)
        }
      }
    }
    if (message.role === 'assistant') {
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        blocks.push({
          type: 'tool_use',
          id: asString(call.id),
          name: asString(call.function?.name),
          input: parseArguments(call.function?.arguments),
        })
      }
    }
    if (blocks.length > 0) messages.push({ role: message.role === 'assistant' ? 'assistant' : 'user', content: blocks })
  }
  const out = {
    model: chat?.model,
    max_tokens: Number(chat?.max_tokens) || 4096,
    messages,
    stream: chat?.stream === true,
  }
  if (system.filter(Boolean).length > 0) out.system = system.filter(Boolean).join('\n')
  if (Number.isFinite(Number(chat?.temperature))) out.temperature = Number(chat.temperature)
  if (Number.isFinite(Number(chat?.top_p))) out.top_p = Number(chat.top_p)
  if (Array.isArray(chat?.stop)) out.stop_sequences = chat.stop
  if (Array.isArray(chat?.tools)) {
    const tools = chat.tools.filter(t => isObject(t?.function) && typeof t.function.name === 'string').map(t => ({
      name: t.function.name,
      ...(typeof t.function.description === 'string' ? { description: t.function.description } : {}),
      ...(isObject(t.function.parameters) ? { input_schema: t.function.parameters } : {}),
    }))
    if (tools.length > 0) out.tools = tools
  }
  if (chat?.tool_choice !== undefined) {
    if (chat.tool_choice === 'auto' || chat.tool_choice === 'none') out.tool_choice = { type: chat.tool_choice }
    else if (chat.tool_choice === 'required') out.tool_choice = { type: 'any' }
    else if (isObject(chat.tool_choice?.function) && typeof chat.tool_choice.function.name === 'string') {
      out.tool_choice = { type: 'tool', name: chat.tool_choice.function.name }
    }
  }
  return out
}

/** Anthropic Messages 完整响应 -> Chat Completions 响应。 */
export function anthropicToChatCompletion(message, { model } = {}) {
  let text = ''
  let reasoning = ''
  const toolCalls = []
  for (const block of Array.isArray(message?.content) ? message.content : []) {
    if (block?.type === 'text') text += asString(block.text)
    else if (block?.type === 'thinking') reasoning += asString(block.thinking)
    else if (block?.type === 'tool_use') {
      toolCalls.push({
        id: asString(block.id),
        type: 'function',
        function: { name: asString(block.name), arguments: JSON.stringify(block.input ?? {}) },
      })
    }
  }
  const finish = message?.stop_reason === 'max_tokens' ? 'length'
    : message?.stop_reason === 'tool_use' || toolCalls.length > 0 ? 'tool_calls' : 'stop'
  return {
    id: `chatcmpl-${randomUUID().slice(0, 12)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model || message?.model || '',
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: text === '' && toolCalls.length > 0 ? null : text,
        ...(reasoning !== '' ? { reasoning_content: reasoning } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: finish,
    }],
    usage: {
      prompt_tokens: Number(message?.usage?.input_tokens || 0),
      completion_tokens: Number(message?.usage?.output_tokens || 0),
      total_tokens: Number(message?.usage?.input_tokens || 0) + Number(message?.usage?.output_tokens || 0),
    },
  }
}

/** 把完整 Chat 响应写成 Chat SSE（当上游只提供非流式协议时使用）。 */
export function writeChatAsSSE(res, chat, headers = {}) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    ...headers,
  })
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
  res.write(`data: ${JSON.stringify({
    id: chat?.id, object: 'chat.completion.chunk', created: chat?.created,
    model: chat?.model, choices: [{ index: 0, delta, finish_reason: null }],
  })}\n\n`)
  res.write(`data: ${JSON.stringify({
    id: chat?.id, object: 'chat.completion.chunk', created: chat?.created,
    model: chat?.model, choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason || 'stop' }],
    ...(chat?.usage ? { usage: chat.usage } : {}),
  })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

const CHARS_PER_TOKEN = 4
const IMAGE_TOKENS = 1024
const TOOL_FRAME_TOKENS = 8
const BASE_TOKENS = 16

/** 本地粗估（不是 tokenizer），口径对齐上游 Anthropic count_tokens。 */
export function countTokens(body) {
  let textChars = anthropicSystemText(body?.system).length
  let images = 0
  for (const row of Array.isArray(body?.messages) ? body.messages : []) {
    const blocks = Array.isArray(row?.content)
      ? row.content
      : typeof row?.content === 'string' ? [{ type: 'text', text: row.content }] : []
    for (const block of blocks) {
      if (block?.type === 'text') textChars += asString(block.text).length
      else if (block?.type === 'image') images += 1
      else if (block?.type === 'tool_use') textChars += asString(block.name).length + JSON.stringify(block.input ?? {}).length
      else if (block?.type === 'tool_result') {
        if (typeof block.content === 'string') textChars += block.content.length
        else if (Array.isArray(block.content)) {
          for (const inner of block.content) {
            if (inner?.type === 'text') textChars += asString(inner.text).length
            else if (inner?.type === 'image') images += 1
          }
        }
      } else if (block?.type === 'thinking') textChars += asString(block.thinking).length
      else if (block?.type === 'redacted_thinking') textChars += asString(block.data).length
    }
  }
  let toolChars = 0
  let toolCount = 0
  for (const tool of Array.isArray(body?.tools) ? body.tools : []) {
    if (!isObject(tool)) continue
    toolCount += 1
    toolChars += asString(tool.name).length + asString(tool.description).length + JSON.stringify(tool.input_schema ?? {}).length
  }
  const toolTokens = toolCount === 0 ? 0 : Math.ceil(toolChars / CHARS_PER_TOKEN) + toolCount * TOOL_FRAME_TOKENS
  return {
    input_tokens: BASE_TOKENS + Math.ceil(textChars / CHARS_PER_TOKEN) + images * IMAGE_TOKENS + toolTokens,
  }
}

/** 增量解析 Chat Completions 的 SSE data 帧。 */
export function createChatSSEReader(onData) {
  let buffer = ''
  const decoder = new TextDecoder()
  const processLine = (line) => {
    line = line.replace(/\r$/, '')
    if (!line.startsWith('data:')) return
    const raw = line.slice(5).trim()
    if (raw === '') return
    if (raw === '[DONE]') {
      onData('[DONE]')
      return
    }
    try { onData(JSON.parse(raw)) } catch {}
  }
  const feed = (text) => {
    buffer += text
    for (;;) {
      const nl = buffer.indexOf('\n')
      if (nl < 0) break
      const line = buffer.slice(0, nl)
      buffer = buffer.slice(nl + 1)
      processLine(line)
    }
  }
  return {
    write(chunk) { feed(decoder.decode(chunk, { stream: true })) },
    end() {
      feed(decoder.decode())
      if (buffer.trim() !== '') processLine(buffer)
      buffer = ''
    },
  }
}

function sseEvent(event, data, sequence) {
  const payload = { type: event, sequence_number: sequence(), ...data }
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
}

/**
 * Chat SSE -> OpenAI Responses SSE 写入器（文本 + 工具调用）。
 */
export function createResponsesStream(res, { model } = {}) {
  let seq = 0
  const nextSeq = () => seq++
  const id = `resp_${randomUUID().slice(0, 16)}`
  const createdAt = Math.floor(Date.now() / 1000)
  const send = (event, data) => {
    if (!res.writableEnded) res.write(sseEvent(event, data, nextSeq))
  }
  const items = []
  let textItem = null
  let text = ''
  const toolItems = new Map()
  let finishReason = null
  let usage = null
  let started = false
  let ended = false
  let errored = false

  const responseObject = (status) => ({
    id,
    object: 'response',
    created_at: createdAt,
    status,
    ...(status === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
    model: model || '',
    output: items.map(item => item.item),
    output_text: text,
    usage: usageToResponses(usage),
  })

  function start() {
    if (started) return
    started = true
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' })
    send('response.created', { response: responseObject('in_progress') })
    send('response.in_progress', { response: responseObject('in_progress') })
  }

  function ensureTextItem() {
    if (textItem) return textItem
    const item = {
      type: 'message', id: `msg_${randomUUID().slice(0, 12)}`, status: 'in_progress',
      role: 'assistant', content: [],
    }
    const entry = { kind: 'text', outputIndex: items.length, item, text: '' }
    items.push(entry)
    textItem = entry
    const addedItem = { type: 'message', id: item.id, status: 'in_progress', role: 'assistant', content: [] }
    send('response.output_item.added', { output_index: entry.outputIndex, item: addedItem })
    send('response.content_part.added', {
      item_id: item.id, output_index: entry.outputIndex, content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    })
    return entry
  }

  function ensureToolItem(tc) {
    const index = Number.isInteger(tc.index) ? tc.index : 0
    let entry = toolItems.get(index)
    if (!entry) {
      const callId = asString(tc.id) || `call_${randomUUID().slice(0, 12)}`
      const item = {
        type: 'function_call', id: callId, call_id: callId, status: 'in_progress',
        name: asString(tc.function?.name), arguments: '',
      }
      entry = { kind: 'tool', outputIndex: items.length, item, args: '', index }
      items.push(entry)
      toolItems.set(index, entry)
      send('response.output_item.added', { output_index: entry.outputIndex, item: { ...item } })
    } else if (!entry.item.name && tc.function?.name) {
      entry.item.name = asString(tc.function.name)
    }
    return entry
  }

  function onData(data) {
    if (ended) return
    start()
    if (data === '[DONE]') return
    if (data?.error || data?.type === 'error') {
      errored = true
      const message = data?.error?.message || data?.message || 'upstream stream error'
      send('error', { error: { type: 'api_error', message } })
      return
    }
    if (data?.usage) usage = data.usage
    const choice = data?.choices?.[0]
    if (!choice) return
    const delta = choice.delta || {}
    if (typeof delta.content === 'string' && delta.content !== '') {
      const entry = ensureTextItem()
      entry.text += delta.content
      text += delta.content
      send('response.output_text.delta', {
        item_id: entry.item.id, output_index: entry.outputIndex, content_index: 0, delta: delta.content,
      })
    }
    for (const tc of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const entry = ensureToolItem(tc)
      const fragment = asString(tc.function?.arguments)
      if (fragment !== '') {
        entry.args += fragment
        entry.item.arguments = entry.args
        send('response.function_call_arguments.delta', {
          item_id: entry.item.id, output_index: entry.outputIndex, delta: fragment,
        })
      }
    }
    if (choice.finish_reason) finishReason = choice.finish_reason
  }

  function finish() {
    if (ended) return
    ended = true
    if (!started) start()
    if (errored) { res.end(); return }
    for (const entry of items) {
      if (entry.kind === 'text') {
        const item = { ...entry.item, status: 'completed', content: [{ type: 'output_text', text: entry.text, annotations: [] }] }
        entry.item = item
        send('response.output_text.done', {
          item_id: item.id, output_index: entry.outputIndex, content_index: 0, text: entry.text,
        })
        send('response.content_part.done', {
          item_id: item.id, output_index: entry.outputIndex, content_index: 0,
          part: { type: 'output_text', text: entry.text, annotations: [] },
        })
        send('response.output_item.done', { output_index: entry.outputIndex, item })
      } else if (entry.kind === 'tool') {
        const item = { ...entry.item, status: 'completed', arguments: entry.args || '{}' }
        entry.item = item
        send('response.function_call_arguments.done', {
          item_id: item.id, output_index: entry.outputIndex, arguments: item.arguments,
        })
        send('response.output_item.done', { output_index: entry.outputIndex, item })
      }
    }
    const status = finishReason === 'length' ? 'incomplete' : 'completed'
    send(status === 'incomplete' ? 'response.incomplete' : 'response.completed', {
      response: responseObject(status),
    })
    res.end()
  }

  return { onData, start, finish }
}

/**
 * Chat SSE -> Anthropic Messages SSE 写入器（thinking/text/tool_use）。
 */
export function createAnthropicStream(res, { model } = {}) {
  const id = `msg_${randomUUID().slice(0, 16)}`
  let started = false
  let ended = false
  let errored = false
  let nextBlockIndex = 0
  let currentText = null
  let currentThinking = null
  const toolBlocks = new Map()
  let finishReason = null
  let usage = { input_tokens: 0, output_tokens: 0 }
  let hasTool = false

  const send = (event, data) => {
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`)
  }

  function start() {
    if (started) return
    started = true
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' })
    send('message_start', {
      message: {
        id, type: 'message', role: 'assistant', model: model || '',
        content: [], stop_reason: null, stop_sequence: null, usage: { ...usage },
      },
    })
  }

  function closeTextOrThinking() {
    if (currentText) {
      send('content_block_stop', { index: currentText.index })
      currentText = null
    }
    if (currentThinking) {
      send('content_block_stop', { index: currentThinking.index })
      currentThinking = null
    }
  }

  function ensureText() {
    if (currentText) return currentText
    closeTextOrThinking()
    const block = { index: nextBlockIndex++, text: '' }
    currentText = block
    send('content_block_start', { index: block.index, content_block: { type: 'text', text: '' } })
    return block
  }

  function ensureThinking() {
    if (currentThinking) return currentThinking
    closeTextOrThinking()
    const block = { index: nextBlockIndex++, text: '' }
    currentThinking = block
    send('content_block_start', { index: block.index, content_block: { type: 'thinking', thinking: '', signature: '' } })
    return block
  }

  function onData(data) {
    if (ended) return
    start()
    if (data === '[DONE]') return
    if (data?.error || data?.type === 'error') {
      errored = true
      send('error', { error: { type: 'api_error', message: data?.error?.message || data?.message || 'upstream stream error' } })
      return
    }
    if (data?.usage) usage = usageToAnthropic(data.usage)
    const choice = data?.choices?.[0]
    if (!choice) return
    const delta = choice.delta || {}
    const reasoning = delta.reasoning_content ?? delta.reasoning
    if (typeof reasoning === 'string' && reasoning !== '') {
      const block = ensureThinking()
      block.text += reasoning
      send('content_block_delta', { index: block.index, delta: { type: 'thinking_delta', thinking: reasoning } })
    }
    if (typeof delta.content === 'string' && delta.content !== '') {
      const block = ensureText()
      block.text += delta.content
      send('content_block_delta', { index: block.index, delta: { type: 'text_delta', text: delta.content } })
    }
    for (const tc of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const toolIndex = Number.isInteger(tc.index) ? tc.index : 0
      let block = toolBlocks.get(toolIndex)
      if (!block) {
        closeTextOrThinking()
        const callId = asString(tc.id) || `toolu_${randomUUID().slice(0, 12)}`
        block = { index: nextBlockIndex++, id: callId, name: asString(tc.function?.name), args: '' }
        toolBlocks.set(toolIndex, block)
        hasTool = true
        send('content_block_start', {
          index: block.index,
          content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
        })
      } else if (!block.name && tc.function?.name) {
        block.name = asString(tc.function.name)
      }
      const fragment = asString(tc.function?.arguments)
      if (fragment !== '') {
        block.args += fragment
        send('content_block_delta', {
          index: block.index, delta: { type: 'input_json_delta', partial_json: fragment },
        })
      }
    }
    if (choice.finish_reason) finishReason = choice.finish_reason
  }

  function finish() {
    if (ended) return
    ended = true
    if (!started) start()
    if (errored) { res.end(); return }
    closeTextOrThinking()
    for (const block of toolBlocks.values()) send('content_block_stop', { index: block.index })
    const stopReason = finishReason === 'length' ? 'max_tokens'
      : finishReason === 'tool_calls' || hasTool ? 'tool_use' : 'end_turn'
    send('message_delta', {
      delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: usage.output_tokens },
    })
    send('message_stop', {})
    res.end()
  }

  return { onData, start, finish }
}
