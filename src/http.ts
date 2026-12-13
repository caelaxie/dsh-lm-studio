import { request, type IncomingMessage } from 'node:http'

interface ServerOptions {
  port?: number | string | null
  token?: string
  headers?: Record<string, string>
  idleMs?: number
}

function failure(message: string, code: string, status?: number, providerRetryAfterMs?: number) {
  return Object.assign(new Error(message), { code, status, providerRetryAfterMs })
}

async function body(response: IncomingMessage, limit: number) {
  const chunks = []
  let size = 0
  for await (const chunk of response) {
    size += chunk.length
    if (size > limit) throw failure('LM Studio returned an oversized response.', 'INVALID_RESPONSE')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function statusError(response: IncomingMessage) {
  const status = response.statusCode ?? 0
  const retry = response.headers['retry-after'] ?? ''
  const wait = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now()
  const message = 'LM Studio HTTP ' + status + '. '
  const details = await body(response, 64 * 1024).catch(() => '')
  if (status === 401 || status === 403) {
    return failure(message + 'Check LM_API_TOKEN for this local server.', 'AUTH', status)
  }
  if (status === 429 || status >= 500) {
    return failure(message + 'The local server is busy or unavailable.', status === 429 ? 'RATE_LIMIT' : 'SERVER',
      status, Number.isFinite(wait) && wait > 0 ? wait : undefined)
  }
  if (status === 408) return failure(message + 'Request timed out.', 'TIMEOUT', status)
  if (status === 413 || /context.{0,50}(?:length|window|overflow|limit)|too many tokens/i.test(details)) {
    return failure(message + 'Shorten the conversation or increase the loaded context.', 'CONTEXT_WINDOW_EXCEEDED', status)
  }
  if (status === 404 || /model.{0,60}(?:not found|not loaded|unavailable)/i.test(details)) {
    return failure(message + 'Check the local model and server version.', 'UNKNOWN_MODEL', status)
  }
  if (status >= 300 && status < 400) return failure(message + 'Local redirects are disabled.', 'INVALID_RESPONSE', status)
  return failure(message + 'Check the selected model and LM Studio server logs.', 'HTTP_' + status, status)
}

export function localServer({ port = 1234, token, headers, idleMs = 600_000 }: ServerOptions = {}) {
  if (!/^\d+$/.test(String(port)) || Number(port) < 1 || Number(port) > 65535) {
    throw failure('LM_STUDIO_PORT must be a local TCP port.', 'INVALID_CONFIG')
  }
  const base = 'LM Studio on 127.0.0.1:' + port
  const common = { ...headers, ...(token && { authorization: 'Bearer ' + token }) }
  async function send(path: string, signal?: AbortSignal, payload?: object) {
    signal?.throwIfAborted()
    const data = payload && JSON.stringify(payload)
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({
        agent: false, hostname: '127.0.0.1', port: Number(port), path, signal,
        method: data ? 'POST' : 'GET',
        headers: data ? {
          ...common, accept: 'text/event-stream', 'content-type': 'application/json',
          'content-length': Buffer.byteLength(data),
        } : common,
      }, resolve)
      req.on('error', err => {
        if (signal?.aborted) reject(signal.reason)
        else if ('code' in err && err.code === 'TIMEOUT') reject(err)
        else reject(failure('Cannot reach ' + base + '. Start the local server and retry.', 'TRANSPORT'))
      })
      req.setTimeout(idleMs, () => req.destroy(failure(base + ' stopped responding.', 'TIMEOUT')))
      req.end(data)
    })
    if (response.statusCode !== 200) throw await statusError(response)
    return response
  }
  return {
    async catalog(signal?: AbortSignal): Promise<unknown> {
      const response = await send('/api/v1/models', signal)
      const raw = await body(response, 4 * 1024 * 1024)
      try {
        return JSON.parse(raw)
      } catch {
        throw failure(base + ' returned invalid catalog JSON.', 'INVALID_CATALOG')
      }
    },
    async complete(payload: object, signal?: AbortSignal) {
      const response = await send('/v1/chat/completions', signal, payload)
      if (!/^text\/event-stream\b/i.test(response.headers['content-type'] ?? '')) {
        response.destroy()
        throw failure(base + ' did not return an event stream.', 'INVALID_RESPONSE')
      }
      return response
    },
  }
}
