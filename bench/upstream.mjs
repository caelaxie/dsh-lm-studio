import { createServer } from 'node:http'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { acp } from './acp.mjs'
import { isolatedHome } from './host.mjs'
import { until } from './server.mjs'

const home = isolatedHome()
await home.verify()
home.env.BENCH_EVENTS = join(home.root, 'events')
home.env.DUMMY_KEY = 'unused'
writeFileSync(home.env.BENCH_EVENTS, '')
let gate = Promise.withResolvers()
const server = createServer(async (req, res) => {
  req.resume()
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  function send(content, finish_reason) {
    const choices = [{ index: 0, delta: { content }, finish_reason }]
    res.write('data: ' + JSON.stringify({ id: 'test', model: 'local', choices }) + '\n\n')
  }
  send('early', null)
  await gate.promise
  send(' late', 'stop')
  res.end('data: [DONE]\n\n')
}).listen(0, '127.0.0.1')
await once(server, 'listening')
const patch = join(home.root, 'test.yml')
const endpoint = 'http://127.0.0.1:' + server.address().port + '/v1'
writeFileSync(patch, JSON.stringify([
  { id: 'llm-pi-ai', config: { providers: { test: {
    api: 'openai-completions', baseURL: endpoint, apiKeyEnv: 'DUMMY_KEY',
    models: ['local', 'second'].map(id => ({
      id, name: id, contextWindow: 32768, maxTokens: 1024, input: id === 'local' ? ['text'] : ['text', 'image'],
    })),
  } } } },
  { id: 'agent-default-model', config: { provider: 'test', model: 'local' } },
  { insert: [{ id: 'observer', name: fileURLToPath(new URL('observe.mjs', import.meta.url)) }] },
]))
const acpPatch = join(home.root, 'acp.yml')
writeFileSync(acpPatch, JSON.stringify([{ id: 'acp', config: { provider: 'test', model: 'local' } }]))
const client = acp(home, 'dsh', 'acp', '--patch', patch, '--patch', acpPatch)
const report = {}
const waitForDelta = () => until(() => readFileSync(home.env.BENCH_EVENTS, 'utf8').includes('text-delta'), 'Missing live DSH delta')
let child
try {
  const hello = await client.initialize()
  const { sessionId } = await client.open()
  const reply = client.prompt(sessionId, 'Say early late')
  await Promise.race([
    waitForDelta(),
    reply.then(() => { throw new Error('Unexpected early completion') }),
  ])
  const before = client.updates.filter(p => p.update.sessionUpdate === 'agent_message_chunk').length
  gate.resolve()
  const after = await reply
  assert.equal(after.text, 'early late')
  report.acp = { liveDeltaBeforeRelease: true, before, chunks: after.chunks, text: after.text }
  assert.equal(before, 0)
  assert.equal(after.chunks, 1)
  await client.select(sessionId, JSON.stringify(['test', 'second']))
  const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }
  assert.equal(hello.agentCapabilities.promptCapabilities.image, false)
  await assert.rejects(client.call('session/prompt', { sessionId, prompt: [image] }), error => {
    report.imageAfterTextOnlyStartup = error.message
    return /image prompts were not advertised/.test(error.message)
  })
  await assert.rejects(client.prompt(sessionId, 'switch'), error => {
    report.switch = error.message
    return /65536 headroom tokens/.test(error.message)
  })
  gate = Promise.withResolvers()
  writeFileSync(home.env.BENCH_EVENTS, '')
  const chunks = []
  child = home.spawn('dsh', 'headless', '--patch', patch, '--json', 'Say early late')
  child.stderr.resume()
  const closed = once(child, 'close')
  createInterface({ input: child.stdout }).on('line', line => {
    const event = JSON.parse(line)
    if (event.type === 'text') chunks.push(event.text)
  })
  await waitForDelta()
  const buffered = chunks.length
  gate.resolve()
  assert.equal((await closed)[0], 0)
  report.headless = { liveDeltaBeforeRelease: true, before: buffered, chunks: chunks.length, text: chunks.join('') }
  assert.equal(buffered, 0)
  assert.deepEqual(chunks, ['early late'])
  console.log(JSON.stringify(report, null, 2))
} finally {
  gate.resolve()
  if (child?.exitCode === null) child.kill()
  await client.close()
  server.close()
  home.dispose()
}
