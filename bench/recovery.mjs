import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { writeFileSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { acp, interruptionTimeoutMs, selection, watchOutput } from './acp.mjs'
import { isolatedHome } from './host.mjs'
import { catalog, observeServer, origin, until } from './server.mjs'

const proof = randomBytes(4).toString('hex').toUpperCase()
const report = { origin, stages: [] }
const models = await catalog()
const route = models.find(m => m.capabilities.trained_for_tool_use && m.loaded_instances.some(i => i.id === m.key))
  ?? models.filter(m => m.capabilities.trained_for_tool_use).sort((a, b) => a.key < b.key ? -1 : 1)[0]
assert(route, 'Load a tool-capable LM Studio model')
const model = report.model = route.key
const observer = await observeServer()
const home = isolatedHome()
const file = join(home.cwd, 'proof.txt')
let client, sessionId, stage, disconnect, failure
let offline = true

async function relay(req, res) {
  const post = req.method === 'POST' && req.url === '/v1/chat/completions'
  if (!post && !(req.method === 'GET' && req.url === '/api/v1/models')) return res.writeHead(404).end()
  if (offline) {
    assert(!post, 'Tried to dispatch against a stale catalog')
    return res.writeHead(503).end()
  }
  let body
  if (post) {
    const data = []
    for await (const chunk of req) data.push(chunk)
    body = Buffer.concat(data)
    const payload = JSON.parse(body)
    assert.equal(payload.model, model)
    assert(payload.stream && payload.tools.length)
    const result = payload.messages.at(-1)
    stage.posts++
    if (stage.name === 'retry' && result.role === 'tool') {
      assert(result.content.includes(proof))
      stage.results.push(result.tool_call_id)
      if (stage.results.length === 1) {
        writeFileSync(file, 'changed-after-read')
        return res.writeHead(429).end()
      }
    }
    if (stage.name === 'recover') stage.reasoning = payload.reasoning_effort
  }
  const controller = new AbortController()
  res.once('close', () => controller.abort())
  const response = await fetch(origin + req.url, {
    method: req.method, redirect: 'error', signal: controller.signal,
    headers: post ? { 'content-type': 'application/json', accept: 'text/event-stream' } : {}, body,
  })
  assert.equal(response.status, 200)
  res.writeHead(response.status, { 'content-type': response.headers.get('content-type') })
  if (post && stage.name === 'unfinished') {
    const wire = await response.text()
    const end = wire.lastIndexOf('data: [DONE]')
    assert(end > 0 && /"finish_reason"\s*:\s*"tool_calls"/.test(wire))
    stage.withheldDone = true
    return res.end(wire.slice(0, end))
  }
  if (post && stage.name === 'disconnect') disconnect = () => res.destroy()
  try {
    for await (const chunk of response.body) res.write(chunk)
    res.end()
  } catch (error) {
    if (!controller.signal.aborted) throw error
  }
}

const link = createServer((req, res) => relay(req, res).catch(error => {
  failure ??= error
  res.destroy()
}))

function begin(name, instruction) {
  observer.begin(instruction.slice(0, 40), proof)
  stage = { name, posts: 0 }
  if (name === 'retry') stage.results = []
  report.stages.push(stage)
  return client.prompt(sessionId, instruction, name === 'disconnect' ? interruptionTimeoutMs : undefined)
}

async function verify(posts, forwarded) {
  if (failure) throw failure
  await until(() => observer.requests.length >= forwarded && observer.running.length >= forwarded,
    'Missing LM Studio evidence for ' + stage.name)
  assert.equal(stage.posts, posts)
  assert.equal(observer.requests.length, forwarded)
  assert(observer.requests.every(r => r.tools && r.stream && r.model === model))
  assert(observer.running.every(key => key === model))
  stage.requests = [...observer.requests]
  stage.executed = [...observer.running]
  console.error('Verified', stage.name)
}

try {
  await home.verify()
  link.listen(0, '127.0.0.1')
  await once(link, 'listening')
  home.env.LM_STUDIO_PORT = String(link.address().port)
  report.archiveSHA256 = await home.install('acp')
  writeFileSync(file, proof)
  client = acp(home, 'dsh', 'acp')
  await client.initialize()
  const opened = await client.open()
  sessionId = opened.sessionId
  assert.equal(selection(opened).current, JSON.stringify(['lmstudio', '@lmstudio/auto']))
  await assert.rejects(begin('offline', 'Say OK.'), /HTTP 503/)
  await verify(0, 0)
  offline = false
  const selected = JSON.stringify(['lmstudio', model])
  await until(() => client.updates.some(p => p.sessionId === sessionId &&
    p.update.sessionUpdate === 'config_option_update' && selection(p.update).current === selected),
  'No live selection after restoring the real catalog')
  const read = 'Use the file read tool once on proof.txt in the current directory. Return only its exact contents. No shell commands.'
  await assert.rejects(begin('unfinished', read), /DONE|closed|interrupted/i)
  await verify(1, 1)
  assert(stage.withheldDone)
  stage.toolCalls = client.updates.filter(p => p.update.sessionUpdate === 'tool_call').length
  assert.equal(stage.toolCalls, 0)

  const reply = await begin('retry', read)
  await verify(3, 2)
  stage.completed = reply.tools.filter(t => t.status === 'completed').length
  assert.equal(stage.completed, 1)
  assert.equal(reply.tools.filter(t => t.sessionUpdate === 'tool_call').length, 1)
  assert.deepEqual(stage.results, [stage.requests[1].results[0], stage.requests[1].results[0]])
  assert(stage.requests[1].hasProof)
  assert.equal(reply.text, proof)
  stage.answer = reply.text
  unlinkSync(file)

  const output = watchOutput(client.updates, sessionId)
  let settled
  const broken = begin('disconnect', 'Write numbers from 1 to 600 in order, separated by spaces. Use no tools.')
    .then(result => { settled = { result } }, error => { settled = { error } })
  await until(() => settled || output().visible, 'No text before disconnect', interruptionTimeoutMs - 15_000)
  if (!settled) {
    stage.chunksBeforeDisconnect = output().visible
    disconnect()
  }
  await broken
  assert.match(settled.error?.message ?? '', /closed|interrupted|aborted|reset/i)
  assert(stage.chunksBeforeDisconnect > 0)
  await verify(1, 1)

  offline = true
  await assert.rejects(begin('outage', 'Say OK.'), /HTTP 503/)
  await verify(0, 0)
  offline = false
  const off = route.capabilities.reasoning?.allowed_options.includes('off')
  if (off) await client.call('session/set_config_option', { sessionId, configId: 'reasoning_effort', value: 'off' })
  const next = await begin('recover', 'All previous tasks have ended. Repeat the eight-character code you read from proof.txt earlier. Use only your conversation history. Give just the code and do not call any tools.')
  await verify(1, 1)
  if (off) assert.equal(stage.reasoning, 'none')
  assert(stage.requests[0].previousAnswer && stage.requests[0].hasProof)
  assert.equal(next.tools.length, 0)
  assert.equal(next.stop, 'end_turn')
  stage.exactAnswer = next.text === proof
  assert.equal(next.text, proof)
  stage.answer = next.text
  report.passed = true
} finally {
  observer.stop()
  await client?.close()
  link.close()
  link.closeAllConnections()
  home.dispose()
  console.log(JSON.stringify(report, null, 2))
  if (failure) throw failure
}
