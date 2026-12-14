import assert from 'node:assert/strict'
import test from 'node:test'
import {
  anthropicRequestToChat,
  chatToAnthropic,
  chatToResponses,
  countTokens,
  createChatSSEReader,
  responsesRequestToChat,
} from '../src/protocols.js'

test('Responses request converts instructions, messages, function calls, tools and limits', () => {
  const chat = responsesRequestToChat({
    model: 'opencode/big-pickle',
    instructions: 'Be brief',
    max_output_tokens: 256,
    temperature: 0.2,
    input: [
      { type: 'message', role: 'user', content: [
        { type: 'input_text', text: 'weather?' },
        { type: 'input_image', image_url: 'https://example.com/a.png' },
      ] },
      { type: 'function_call', call_id: 'call_1', name: 'weather', arguments: '{"city":"Paris"}' },
      { type: 'function_call_output', call_id: 'call_1', output: '{"temp":20}' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '20C' }] },
    ],
    tools: [{ type: 'function', name: 'weather', description: 'Get weather', parameters: { type: 'object' } }],
    tool_choice: { type: 'function', name: 'weather' },
  })
  assert.equal(chat.model, 'opencode/big-pickle')
  assert.equal(chat.max_tokens, 256)
  assert.equal(chat.temperature, 0.2)
  assert.deepEqual(chat.messages[0], { role: 'system', content: 'Be brief' })
  assert.equal(chat.messages[1].role, 'user')
  assert.ok(Array.isArray(chat.messages[1].content))
  assert.equal(chat.messages[2].role, 'assistant')
  assert.equal(chat.messages[2].tool_calls[0].id, 'call_1')
  assert.equal(chat.messages[3].role, 'tool')
  assert.equal(chat.messages[3].tool_call_id, 'call_1')
  assert.equal(chat.messages[4].role, 'assistant')
  assert.equal(chat.tools[0].function.name, 'weather')
  assert.deepEqual(chat.tool_choice, { type: 'function', function: { name: 'weather' } })
})

test('Chat completion converts to Responses output items and usage', () => {
  const response = chatToResponses({
    model: 'm',
    choices: [{ message: {
      role: 'assistant', content: 'Hello', reasoning_content: 'think',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } }],
    }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }, { model: 'gateway-id' })
  assert.equal(response.object, 'response')
  assert.equal(response.model, 'gateway-id')
  assert.equal(response.output_text, 'Hello')
  assert.equal(response.output.find(x => x.type === 'message').content[0].text, 'Hello')
  assert.equal(response.output.find(x => x.type === 'reasoning').summary[0].text, 'think')
  assert.equal(response.output.find(x => x.type === 'function_call').name, 'weather')
  assert.equal(response.usage.total_tokens, 15)
})

test('Anthropic request converts system, multimodal blocks, tool_use/tool_result and limits', () => {
  const chat = anthropicRequestToChat({
    model: 'opencode/big-pickle',
    max_tokens: 512,
    system: [{ type: 'text', text: 'System A' }, { type: 'text', text: 'System B' }],
    stop_sequences: ['STOP'],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] },
      { role: 'assistant', content: [
        { type: 'thinking', thinking: 'hidden' },
        { type: 'text', text: 'calling' },
        { type: 'tool_use', id: 'toolu_1', name: 'weather', input: { city: 'Paris' } },
      ] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '20C' }, { type: 'text', text: 'again' }] },
    ],
    tools: [{ name: 'weather', description: 'Get weather', input_schema: { type: 'object' } }],
    tool_choice: { type: 'any' },
  })
  assert.equal(chat.max_tokens, 512)
  assert.deepEqual(chat.stop, ['STOP'])
  assert.equal(chat.messages[0].content, 'System A\nSystem B')
  assert.ok(chat.messages[1].content.some(p => p.type === 'image_url' && p.image_url.url.startsWith('data:image/png;base64,')))
  assert.equal(chat.messages[2].role, 'assistant')
  assert.equal(chat.messages[2].content, 'calling')
  assert.equal(chat.messages[2].tool_calls[0].function.name, 'weather')
  assert.equal(chat.messages[3].role, 'tool')
  assert.equal(chat.messages[3].tool_call_id, 'toolu_1')
  assert.equal(chat.messages[3].content, '20C')
  assert.equal(chat.messages[4].content, 'again')
  assert.equal(chat.tools[0].function.parameters.type, 'object')
  assert.equal(chat.tool_choice, 'required')
})

test('Chat completion converts to Anthropic content blocks and stop reason', () => {
  const message = chatToAnthropic({
    model: 'm',
    choices: [{ message: {
      role: 'assistant', content: 'Hello', reasoning_content: 'think',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } }],
    }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }, { model: 'gateway-id' })
  assert.equal(message.type, 'message')
  assert.equal(message.model, 'gateway-id')
  assert.equal(message.content[0].type, 'thinking')
  assert.equal(message.content[1].type, 'text')
  assert.equal(message.content[2].type, 'tool_use')
  assert.deepEqual(message.content[2].input, { city: 'Paris' })
  assert.equal(message.stop_reason, 'tool_use')
  assert.deepEqual(message.usage, { input_tokens: 10, output_tokens: 5 })
})

test('count_tokens uses the upstream character heuristic and SSE reader handles split frames', () => {
  const count = countTokens({
    system: 'abcd',
    messages: [{ role: 'user', content: '12345678' }, { role: 'user', content: [{ type: 'image', source: {} }] }],
    tools: [{ name: 't', description: 'd', input_schema: {} }],
  })
  assert.ok(count.input_tokens >= 1024 + 16)
  const out = []
  const reader = createChatSSEReader(v => out.push(v))
  reader.write(Buffer.from('data: {"choices":[{"delta":{"con'))
  reader.write(Buffer.from('tent":"hi"}}]}\n\ndata: [DO'))
  reader.write(Buffer.from('NE]\n\n'))
  reader.end()
  assert.equal(out[0].choices[0].delta.content, 'hi')
  assert.equal(out[1], '[DONE]')
})
