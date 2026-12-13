import type { AssistantMessage, GenerateOptions, ImageBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { Route } from './catalog.js'

type MessageRoute = Pick<Route, 'id' | 'wireId' | 'tools' | 'vision' | 'reasoningDefault'>
type ReadImage = (ref: ImageBlock['attachment'], signal?: AbortSignal) => Promise<{ data: Uint8Array, mediaType: string }>
type Part = { type: 'text', text: string } | { type: 'image_url', image_url: { url: string } }
type ToolCall = { id: string, type: 'function', function: { name: string, arguments: string } }
type ChatMessage =
  | { role: 'system', content: string }
  | { role: 'user', content: string | Part[] }
  | { role: 'tool', content: string, tool_call_id: string }
  | { role: 'assistant', content: string | null, tool_calls?: ToolCall[], reasoning_content?: string }

export interface ChatRequest {
  model: string
  messages: ChatMessage[]
  stream: true
  stream_options: { include_usage: true }
  tools?: { type: 'function', function: Pick<ToolSchema, 'name' | 'description' | 'parameters'> }[]
  reasoning_effort?: string
  max_tokens?: number
  temperature?: number
  stop?: string[]
}

function reject(message: string, code = 'UNSUPPORTED_CONTENT'): never {
  throw Object.assign(new Error(message), { code })
}

function wireEffort(effort?: string, fallback?: string) {
  if (effort === undefined) return
  if (effort === 'off') return 'none'
  if (effort === 'on') return fallback === 'off' ? 'high' : undefined
  if (['minimal', 'low', 'medium', 'high', 'xhigh'].includes(effort)) return effort
  reject('Unknown LM Studio reasoning effort', 'UNSUPPORTED_REASONING_EFFORT')
}

async function imagePart(block: ImageBlock, route: MessageRoute, readImage?: ReadImage, signal?: AbortSignal): Promise<Part> {
  if (block.offloaded) return { type: 'text', text: '[image omitted to fit request limits]' }
  if (!route.vision || !readImage) reject('This LM Studio route cannot send images')
  const { data, mediaType } = await readImage(block.attachment, signal)
  signal?.throwIfAborted()
  const url = 'data:' + mediaType + ';base64,' + Buffer.from(data).toString('base64')
  return { type: 'image_url', image_url: { url } }
}

function assistant(message: AssistantMessage, provider: string, route: MessageRoute) {
  let content = ''
  let reasoning = ''
  const calls: ToolCall[] = []
  for (const block of message.content) {
    if (block.type === 'text') content += block.text
    else if (block.type === 'reasoning') reasoning += block.text
    else if (block.type === 'tool-call') {
      const { id, name, arguments: args } = block
      if (route.tools) calls.push({ id, type: 'function', function: { name, arguments: args } })
      else content += '\n[Tool call ' + id + '] ' + name + '(' + args + ')'
    } else reject('Unsupported assistant block ' + block.type)
  }
  const result: ChatMessage = { role: 'assistant', content: calls.length && !content ? null : content }
  if (calls.length) result.tool_calls = calls
  if (reasoning && message.source?.provider === provider && message.source?.model === route.id) {
    result.reasoning_content = reasoning
  }
  if (content || calls.length || result.reasoning_content) return result
}

export async function chatRequest(options: GenerateOptions, route: MessageRoute, readImage?: ReadImage) {
  const { signal, maxTokens, temperature, stop } = options
  signal?.throwIfAborted()
  const messages: ChatMessage[] = []
  if (options.system) messages.push({ role: 'system', content: options.system })
  let toolImages: Part[] = []
  for (const [index, message] of options.messages.entries()) {
    const { role } = message
    const toolCallId = message.role === 'tool' ? message.toolCallId : undefined
    if (role === 'assistant') {
      const reply = assistant(message, options.provider, route)
      if (reply) messages.push(reply)
      continue
    }
    const parts: Part[] = []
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
    const content = parts.map(part => part.type === 'text' ? part.text : '').join('')
    if (role === 'tool') {
      const output = message.isError ? '[Tool error] ' + content : content || '(no output)'
      if (route.tools) messages.push({ role, tool_call_id: message.toolCallId, content: output })
      else messages.push({ role: 'user', content: '[Tool result ' + toolCallId + '] ' + output })
      if (toolImages.length && options.messages[index + 1]?.role !== 'tool') {
        messages.push({ role: 'user', content: toolImages })
        toolImages = []
      }
    } else if (role === 'system' || role === 'developer') {
      if (!content) continue
      const last = messages.at(-1)
      if (last?.role === 'system') last.content += '\n\n' + content
      else messages.push({ role: 'system', content })
    } else if (role === 'user') {
      messages.push({ role, content: parts.some(part => part.type === 'image_url') ? parts : content })
    } else reject('Unsupported message role ' + role)
  }

  const request: ChatRequest = { model: route.wireId, messages, stream: true, stream_options: { include_usage: true } }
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
