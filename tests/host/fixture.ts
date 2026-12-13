import type { IncomingMessage, ServerResponse, IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ChatRequest } from '../../src/messages.ts'
import { createServer } from 'node:http'
import { once } from 'node:events'

export const first = 'local/alpha'
export const second = 'local/beta'
export const value = (model: string) => JSON.stringify(['lmstudio', model])
interface Model {
  key: string
  type: string
  display_name: string
  max_context_length: number
  loaded_instances: { id: string, config: { context_length: number } }[]
  capabilities: {
    trained_for_tool_use: boolean
    vision?: boolean
    reasoning?: { allowed_options: string[], default: string }
  }
}

export function model(key: string, loaded = false): Model {
  return {
    type: 'llm', key, display_name: key.toUpperCase(), max_context_length: 32768,
    loaded_instances: loaded ? [{ id: key, config: { context_length: 24576 } }] : [],
    capabilities: {
      trained_for_tool_use: true, vision: true,
      reasoning: { allowed_options: ['off', 'low', 'high'], default: 'low' },
    },
  }
}

export function sse(res: ServerResponse, id: string) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  return {
    send(delta: object, finish_reason: string | null = null) {
      const frame = { model: id, choices: [{ index: 0, delta, finish_reason }] }
      res.write('data: ' + JSON.stringify(frame) + '\n\n')
    },
    end(reason = 'stop') {
      this.send({}, reason)
      const usage = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }
      res.write('data: ' + JSON.stringify({ model: id, choices: [], usage }) + '\n\n')
      res.end('data: [DONE]\n\n')
    },
  }
}

export interface Fixture {
  port: string
  models: (Model | { type: 'embedding', key: string })[]
  requests: { payload: ChatRequest, headers: IncomingHttpHeaders }[]
  gets: number
  status: number
  answer(payload: ChatRequest, res: ServerResponse): unknown
  beforeCatalog?(req: IncomingMessage): Promise<unknown>
  stop(): Promise<void>
  restart(): Promise<void>
}

export async function fixture() {
  const state: Fixture = {
    port: '',
    stop,
    restart: () => listen(Number(state.port)),
    models: [model(second), { type: 'embedding', key: 'embed' }, model(first, true)],
    requests: [], gets: 0, status: 200,
    answer(payload, res) {
      const stream = sse(res, payload.model)
      stream.send({ content: 'OK ' })
      stream.send({ content: payload.model })
      stream.end()
    },
  }
  const server = createServer(async (req, res) => {
    if (req.url === '/api/v1/models' && req.method === 'GET') {
      state.gets++
      if (state.beforeCatalog) await state.beforeCatalog(req)
      res.writeHead(state.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ models: state.models }))
    } else if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      const data = []
      for await (const chunk of req) data.push(chunk)
      const payload = JSON.parse(Buffer.concat(data).toString())
      state.requests.push({ payload, headers: req.headers })
      await state.answer(payload, res)
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  async function listen(port = 0) {
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
    state.port = String((server.address() as AddressInfo).port)
  }
  async function stop() {
    if (!server.listening) return
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
  await listen()
  return state
}

export async function until(check: () => unknown, message: string, timeout = 10_000, interval = 50) {
  const deadline = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(message)
    await new Promise(resolve => setTimeout(resolve, interval))
  }
}
