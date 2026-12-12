function fail(message, code = 'MALFORMED_RESPONSE') {
  throw Object.assign(new Error('LM Studio: ' + message), { code })
}

function parseObject(json, label) {
  let value
  try { value = JSON.parse(json) } catch { fail('Invalid JSON in ' + label) }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('Expected an object in ' + label)
  return value
}

async function* events(bytes) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let tail = ''
  let data = []
  let size = 0
  const maxEvent = 4 * 1024 * 1024
  let afterCR = false
  for await (const part of bytes) {
    let text
    try { text = decoder.decode(part, { stream: true }) } catch { fail('Invalid UTF-8 in stream') }
    if (!text) continue
    if (afterCR && text.startsWith('\n')) text = text.slice(1)
    afterCR = text.endsWith('\r')
    const lines = (tail + text).split(/\r\n?|\n/)
    tail = lines.pop()
    if (tail.length > maxEvent) fail('Event line exceeds the stream limit')
    for (const line of lines) {
      if (line.startsWith('data:')) {
        size += line.length
        if (size > maxEvent) fail('Event exceeds the stream limit')
        data.push(line.slice(5).replace(/^ /, ''))
      }
      if (!line && data.length) {
        yield data.join('\n').trim()
        data = []
        size = 0
      }
    }
  }
  fail('Stream ended before [DONE]', 'STREAM_CLOSED')
}

const count = value => Number.isSafeInteger(value) && value >= 0

function tokens(raw) {
  const { prompt_tokens: prompt, completion_tokens: output, total_tokens: total } = raw
  const cached = raw.prompt_tokens_details?.cached_tokens ?? 0
  const reasoning = raw.completion_tokens_details?.reasoning_tokens
  if (!count(prompt) || !count(output) || !count(cached) || cached > prompt) fail('Invalid token usage')
  const usage = { inputTokens: prompt - cached, outputTokens: output }
  if (total == null || total === prompt + output) usage.totalTokens = prompt + output
  if (cached) usage.cacheReadTokens = cached
  if (count(reasoning) && reasoning <= output) usage.reasoningTokens = reasoning
  return usage
}

function* appendCall(part, calls, blocks) {
  if (!count(part?.index) || (part.type != null && part.type !== 'function')) fail('Invalid tool call')
  let index = calls.get(part.index)
  if (index === undefined) {
    index = blocks.length
    calls.set(part.index, index)
    blocks.push({ type: 'tool-call', id: '', name: '', arguments: '' })
    yield { type: 'block-start', index, blockType: 'tool-call' }
  }
  const block = blocks[index]
  const name = part.function?.name ?? ''
  const args = part.function?.arguments ?? ''
  if (typeof name !== 'string' || typeof args !== 'string') fail('Invalid tool fragment')
  const hadId = !!block.id
  if (part.id != null) {
    if (typeof part.id !== 'string' || !part.id.trim() || (hadId && block.id !== part.id)) {
      fail('Missing or conflicting tool ID')
    }
    block.id = part.id
  }
  block.name += name
  block.arguments += args
  if (block.id) {
    yield {
      type: 'tool-call-delta', index, id: block.id,
      ...(block.name && { name: block.name }),
      argumentsDelta: hadId ? args : block.arguments,
    }
  }
}

function finishKind(reason, calls, blocks, allowedTools) {
  if (reason == null) fail('Stream ended without finish_reason', 'STREAM_CLOSED')
  if (reason === 'length') {
    if (calls.size) fail('Token limit reached during a tool call. No tool was executed.', 'STREAM_CLOSED')
    return 'max-tokens'
  }
  if (reason === 'stop' && !calls.size) {
    if (!blocks.length) fail('Empty completion', 'EMPTY_RESPONSE')
    return 'stop'
  }
  if (reason !== 'tool_calls' || !calls.size) fail('Unexpected finish_reason')
  const ids = new Set()
  for (const index of calls.values()) {
    const call = blocks[index]
    if (!call.id || !call.name.trim() || ids.has(call.id)) fail('Incomplete or duplicate tool call')
    if (!allowedTools?.has(call.name)) fail('The model requested an undeclared tool. No tool was executed.')
    ids.add(call.id)
    parseObject(call.arguments, 'tool arguments')
  }
  return 'tool-calls'
}

export async function* decodeStream(bytes, acceptsModel, allowedTools) {
  const blocks = []
  const calls = new Map()
  let reason
  let usage
  let model
  for await (const data of events(bytes)) {
    if (data === '[DONE]') break
    const frame = parseObject(data, 'stream event')
    if (frame.error) fail('Server reported a streaming error', 'SERVER')
    if (frame.model !== undefined) model = frame.model
    if (typeof model !== 'string' || !acceptsModel(model)) fail('Unexpected response model', 'INVALID_RESPONSE')
    if (frame.usage != null) usage = tokens(frame.usage)
    const choices = frame.choices
    if (!Array.isArray(choices)) fail('Missing choices')
    if (!choices.length && frame.usage) continue
    const choice = choices[0]
    if (reason != null || choices.length !== 1 || !choice || (choice.index ?? 0) !== 0) {
      fail('Unexpected completion choice')
    }
    const delta = choice.delta
    if (!delta || typeof delta !== 'object' || Array.isArray(delta)) fail('Missing completion delta')
    for (const [type, text] of [['reasoning', delta.reasoning_content ?? delta.reasoning], ['text', delta.content]]) {
      if (text == null || text === '') continue
      if (typeof text !== 'string') fail('Invalid text fragment')
      if (blocks.at(-1)?.type !== type) {
        blocks.push({ type, text: '' })
        yield { type: 'block-start', index: blocks.length - 1, blockType: type }
      }
      blocks.at(-1).text += text
      yield { type: type + '-delta', index: blocks.length - 1, text }
    }
    if (delta.tool_calls != null) {
      if (!Array.isArray(delta.tool_calls)) fail('Invalid tool list')
      for (const part of delta.tool_calls) yield* appendCall(part, calls, blocks)
    }
    reason = choice.finish_reason
  }
  const kind = finishKind(reason, calls, blocks, allowedTools)
  for (const [index, block] of blocks.entries()) {
    yield { type: 'block-end', index, block }
  }
  if (usage) yield { type: 'usage', usage }
  yield { type: 'finish', reason: { kind } }
}
