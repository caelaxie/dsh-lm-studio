import type { AnyMessage, JsonRpcId } from '@agentclientprotocol/sdk'
import type { Studio } from './index.js'
import type { Host } from './harness.js'
import { createRequire } from 'node:module'
import { Readable, Writable } from 'node:stream'
import { randomUUID } from 'node:crypto'

type Blocks = Map<number, { sessionUpdate: string, text: string }>
type Prompt = { id: JsonRpcId, committed: Map<string, Blocks>, blocks?: Blocks, messageId?: string }
type Update = { sessionId: string, update: { messageId: string, sessionUpdate: string, content?: { text?: string } } }

// Bind stdio before discovery yields to the ACP plugin. Its initialize request
// must see the final provider ID and the selected model's vision capabilities.
export function configureAcp(ctx: Host, studio: Studio, ready: Promise<void>) {
  let stream: ReturnType<typeof liveAcp> | undefined
  ctx.on('internal/config', (fiber, next) => {
    const config = next()
    if (fiber.entry?.options.name !== '@deepseek-ai/dsh-acp') return config
    const initial = config?.provider === 'deepseek-official' && config.model === 'deepseek-v4-flash'
    return {
      ...config,
      get provider() { return initial ? studio.provider : config?.provider },
      get model() { return initial ? studio.defaultModel : config?.model },
      stream: config?.stream ?? (stream ??= liveAcp(ctx, studio, ready)),
    }
  }, { prepend: true })
}

function liveAcp(ctx: Host, studio: Studio, ready: Promise<void>) {
  const { ndJsonStream }: typeof import('@agentclientprotocol/sdk') = createRequire(import.meta.url)('@agentclientprotocol/sdk')
  const transport = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)
  const output = transport.writable.getWriter()
  const prompts = new Map<string, Prompt>()
  const readable = transport.readable.pipeThrough(new TransformStream<AnyMessage, AnyMessage>({
    start: () => ready,
    transform(request, controller) {
      if ('method' in request && request.method === 'session/prompt' && 'id' in request && request.id != null) {
        const id = (request.params as { sessionId?: string })?.sessionId
        if (id && !prompts.has(id)) prompts.set(id, { id: request.id, committed: new Map() })
      }
      controller.enqueue(request)
    },
  }))

  ctx.on('agent/assistant-stream', ({ agent: { session }, frame }) => {
    const prompt = prompts.get(session.id)
    if (!prompt || session.header.origin === 'subagent' || session.requestContext()?.provider !== studio.provider) return
    if (frame.type === 'start') {
      prompt.blocks = new Map()
      prompt.messageId = randomUUID()
    }
    if (frame.type !== 'chunk' || !prompt.blocks) return
    if (frame.chunk.type !== 'text-delta' && frame.chunk.type !== 'reasoning-delta') return
    const { type, index, text } = frame.chunk
    if (!text) return
    const sessionUpdate = type === 'text-delta' ? 'agent_message_chunk' : 'agent_thought_chunk'
    const block = prompt.blocks.get(index) ?? { sessionUpdate, text: '' }
    block.text += text
    prompt.blocks.set(index, block)
    const update = { sessionUpdate, messageId: prompt.messageId, content: { type: 'text', text } }
    const params = { sessionId: session.id, update }
    void output.write({ jsonrpc: '2.0', method: 'session/update', params }).catch(() => prompts.delete(session.id))
  })

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'assistant/message') return
    const prompt = prompts.get(session.id)
    const { message } = event.data
    if (prompt?.blocks?.size && message.source.provider === studio.provider) {
      prompt.committed.set(message.id, prompt.blocks)
    }
  })

  const writable = new WritableStream<AnyMessage>({
    write(message) {
      if ('method' in message && message.method === 'session/update') {
        const { sessionId, update } = message.params as Update
        const sent = prompts.get(sessionId)?.committed.get(update.messageId)
        if (sent) {
          for (const [i, block] of sent) {
            if (block.sessionUpdate === update.sessionUpdate && block.text === update.content?.text) {
              sent.delete(i)
              return
            }
          }
        }
      } else if (!('method' in message) && message.id != null) {
        for (const [session, prompt] of prompts) if (prompt.id === message.id) prompts.delete(session)
      }
      return output.write(message)
    },
    close: () => output.close(),
    abort: reason => output.abort(reason),
  })
  return { readable, writable }
}

