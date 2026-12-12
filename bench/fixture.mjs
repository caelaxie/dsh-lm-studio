import { createServer } from 'node:http'
import { once } from 'node:events'

export const first = 'local/alpha'
export const second = 'local/beta'
export const value = model => JSON.stringify(['lmstudio', model])
export function model(key, loaded = false) {
  return {
    type: 'llm', key, display_name: key.toUpperCase(), max_context_length: 32768,
    loaded_instances: loaded ? [{ id: key, config: { context_length: 24576 } }] : [],
    capabilities: {
      trained_for_tool_use: true, vision: true,
      reasoning: { allowed_options: ['off', 'low', 'high'], default: 'low' },
    },
  }
}

export function sse(res, id) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  return {
    send(delta, finish_reason = null) {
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

export async function fixture() {
  const state = {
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
      const payload = JSON.parse(Buffer.concat(data))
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
    state.port = String(server.address().port)
  }
  state.stop = async () => {
    if (!server.listening) return
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
  state.restart = () => listen(Number(state.port))
  await listen()
  return state
}
