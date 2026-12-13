import type { TestContext } from 'node:test'
import type { IncomingMessage, RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import assert from 'node:assert/strict'
import { localServer } from '../src/http.ts'

async function listen(t: TestContext, handler: RequestListener) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  return (server.address() as AddressInfo).port
}

test('the endpoint accepts a TCP port only', () => {
  for (const port of [0, -1, '23.5', 65536, 'https://example.test', '1/path', '', null]) {
    assert.throws(() => localServer({ port }), { code: 'INVALID_CONFIG' })
  }
  for (const port of [undefined, 1, '1234', 65535]) localServer({ port })
})

test('both routes stay on loopback and use the local token only when supplied', async t => {
  const seen: unknown[][] = []
  const port = await listen(t, async (req, res) => {
    const data = []
    for await (const chunk of req) data.push(chunk)
    seen.push([req.method, req.url, req.headers.host, req.headers.authorization, Buffer.concat(data).toString()])
    if (req.method === 'GET') res.end('{"models":[]}')
    else res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' }).end('data: [DONE]\n\n')
  })
  const server = localServer({ port, token: 'local-only' })
  assert.deepEqual(await server.catalog(), { models: [] })
  const stream = await server.complete({ model: '你好' })
  assert.equal(Buffer.concat(await Array.fromAsync(stream)).toString(), 'data: [DONE]\n\n')
  await localServer({ port }).catalog()
  const host = '127.0.0.1:' + port
  assert.deepEqual(seen, [
    ['GET', '/api/v1/models', host, 'Bearer local-only', ''],
    ['POST', '/v1/chat/completions', host, 'Bearer local-only', '{"model":"你好"}'],
    ['GET', '/api/v1/models', host, undefined, ''],
  ])
})

test('local redirects cannot forward a token, catalog query or prompt', async t => {
  let forwarded = 0
  const target = await listen(t, (_, res) => { forwarded++; res.end() })
  const port = await listen(t, (_, res) => res.writeHead(307, { location: 'http://127.0.0.1:' + target }).end())
  const server = localServer({ port, token: 'private' })
  await assert.rejects(server.catalog(), /redirects are disabled/)
  await assert.rejects(server.complete({ model: 'private' }), /redirects are disabled/)
  assert.equal(forwarded, 0)
})

test('status codes preserve retry hints and never echo a response body', async t => {
  let status: number, body: string | undefined
  const port = await listen(t, (_, res) => res.writeHead(status, { 'retry-after': '3' }).end(body + ' private'))
  const server = localServer({ port })
  for (const [http, code, details] of [
    [400, 'HTTP_400'], [401, 'AUTH'], [403, 'AUTH'], [404, 'UNKNOWN_MODEL'], [408, 'TIMEOUT'],
    [413, 'CONTEXT_WINDOW_EXCEEDED'], [400, 'CONTEXT_WINDOW_EXCEEDED', 'max context length'],
    [400, 'UNKNOWN_MODEL', 'model not loaded'], [429, 'RATE_LIMIT'], [500, 'SERVER'], [503, 'SERVER'],
  ] as const) {
    status = http
    body = details
    await assert.rejects(server.complete({}), error => {
      assert(error instanceof Error && 'status' in error && 'code' in error && 'providerRetryAfterMs' in error)
      assert.equal(error.status, http)
      assert.equal(error.code, code)
      assert(!error.message.includes('private'))
      if (code === 'SERVER' || code === 'RATE_LIMIT') assert.equal(error.providerRetryAfterMs, 3000)
      return true
    })
  }
})

test('invalid JSON, oversized catalogs and non-streaming success responses fail explicitly', async t => {
  let body = '<html>error</html>'
  const port = await listen(t, (_, res) => res.end(body))
  const server = localServer({ port })
  await assert.rejects(server.catalog(), { code: 'INVALID_CATALOG' })
  await assert.rejects(server.complete({}), /event stream/)
  body = ' '.repeat(4 * 1024 * 1024 + 1)
  await assert.rejects(server.catalog(), /oversized/)
})

test('abort and idle timeout both close pending HTTP requests', async t => {
  const started = Promise.withResolvers<IncomingMessage>()
  const port = await listen(t, req => started.resolve(req))
  const server = localServer({ port })
  const controller = new AbortController()
  const waiting = server.complete({}, controller.signal)
  const request = await started.promise
  const closed = once(request.socket, 'close')
  controller.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  await closed
  await assert.rejects(server.catalog(controller.signal), { name: 'AbortError' })
  await assert.rejects(localServer({ port, idleMs: 50 }).catalog(), { code: 'TIMEOUT' })
})
