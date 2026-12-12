function reject(message, code = 'UNSUPPORTED_CONTENT') {
  throw Object.assign(new Error(message), { code })
}

function wireEffort(effort, fallback) {
  if (effort === undefined) return
  if (effort === 'off') return 'none'
  if (effort === 'on') return fallback === 'off' ? 'high' : undefined
  if (['minimal', 'low', 'medium', 'high', 'xhigh'].includes(effort)) return effort
  reject('Unknown LM Studio reasoning effort', 'UNSUPPORTED_REASONING_EFFORT')
}

async function imagePart(block, route, readImage, signal) {
  if (block.offloaded) return { type: 'text', text: '[image omitted to fit request limits]' }
  if (!route.vision || !readImage) reject('This LM Studio route cannot send images')
  const { data, mediaType } = await readImage(block.attachment, signal)
  signal?.throwIfAborted()
  const url = 'data:' + mediaType + ';base64,' + Buffer.from(data).toString('base64')
  return { type: 'image_url', image_url: { url } }
}

function assistant(message, provider, route) {
  let content = ''
  let reasoning = ''
  const calls = []
  for (const block of message.content) {
    if (block.type === 'text') content += block.text
    else if (block.type === 'reasoning') reasoning += block.text
    else if (block.type === 'tool-call') {
      const { id, name, arguments: args } = block
      if (route.tools) calls.push({ id, type: 'function', function: { name, arguments: args } })
      else content += '\n[Tool call ' + id + '] ' + name + '(' + args + ')'
    } else reject('Unsupported assistant block ' + block.type)
  }
  const result = { role: 'assistant', content: calls.length && !content ? null : content }
  if (calls.length) result.tool_calls = calls
  if (reasoning && message.source?.provider === provider && message.source?.model === route.id) {
    result.reasoning_content = reasoning
  }
  if (content || calls.length || result.reasoning_content) return result
}

export async function chatRequest(options, route, readImage) {
  const { signal, maxTokens, temperature, stop } = options
  signal?.throwIfAborted()
  const messages = []
  if (options.system) messages.push({ role: 'system', content: options.system })
  let toolImages = []
  for (const [index, message] of options.messages.entries()) {
    const { role, toolCallId } = message
    if (role === 'assistant') {
      const reply = assistant(message, options.provider, route)
      if (reply) messages.push(reply)
      continue
    }
    const parts = []
    for (const block of message.content) {
      if (block.type === 'text') parts.push({ type: 'text', text: block.text })
      else if (block.type === 'image' && (role === 'user' || role === 'tool')) {
        const part = await imagePart(block, route, readImage, signal)
        if (role === 'tool' && part.type === 'image_url') {
          toolImages.push({ type: 'text', text: 'Image from tool ' + toolCallId }, part)
          parts.push({ type: 'text', text: '[image follows tool results]' })
        } else parts.push(part)
      } else reject('Unsupported ' + role + ' block ' + block.type)
    }
    const content = parts.some(part => part.type === 'image_url') ? parts : parts.map(part => part.text).join('')
    if (role === 'tool') {
      const output = message.isError ? '[Tool error] ' + content : content || '(no output)'
      if (route.tools) messages.push({ role, tool_call_id: toolCallId, content: output })
      else messages.push({ role: 'user', content: '[Tool result ' + toolCallId + '] ' + output })
      if (toolImages.length && options.messages[index + 1]?.role !== 'tool') {
        messages.push({ role: 'user', content: toolImages })
        toolImages = []
      }
    } else if (role === 'system' || role === 'developer') {
      if (!content) continue
      if (messages.at(-1)?.role === 'system') messages.at(-1).content += '\n\n' + content
      else messages.push({ role: 'system', content })
    } else if (role === 'user') messages.push({ role, content })
    else reject('Unsupported message role ' + role)
  }

  const request = { model: route.wireId, messages, stream: true, stream_options: { include_usage: true } }
  if (route.tools && options.tools?.length) {
    const tools = options.tools.filter(tool => !tool.deferLoading)
    if (tools.length) request.tools = tools.map(({ name, description, parameters }) =>
      ({ type: 'function', function: { name, description, parameters } }))
  }
  const effort = wireEffort(options.reasoningEffort, route.reasoningDefault)
  if (effort !== undefined) request.reasoning_effort = effort
  if (maxTokens !== undefined) request.max_tokens = maxTokens
  if (temperature !== undefined) request.temperature = temperature
  if (stop?.length) request.stop = stop
  return request
}
