import { execFile, spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

export const origin = 'http://127.0.0.1:1234'
const run = promisify(execFile)

export async function lms(...args) {
  const { stdout } = await run('lms', args, { timeout: 10_000 })
  return stdout.trim()
}

export async function releaseTrial(model, finished) {
  const items = JSON.parse(await lms('ps', '--json'))
  assert.equal(items.length, 1, 'Load list changed. Leaving it untouched.')
  const [instance] = items
  const lastUseOffsetMs = Date.parse(finished) - instance.lastUsedTime
  assert(!model.startsWith('-') && instance.identifier === model && instance.modelKey === model &&
    instance.status === 'idle' && instance.queued === 0 && instance.ttlMs > 0 && Math.abs(lastUseOffsetMs) < 1000,
  'Unable to attribute the idle load to this request. Leaving it untouched.')
  await lms('unload', model)
  assert.deepEqual(JSON.parse(await lms('ps', '--json')), [])
  return { model, lastUseOffsetMs }
}

export async function generating(key) {
  const loaded = JSON.parse(await lms('ps', '--json'))
  return loaded.some(item => item.modelKey === key && item.status === 'generating')
}

export async function waitForIdle(model) {
  const started = Date.now()
  let polls = 0
  let item
  await until(async () => {
    const loaded = JSON.parse(await lms('ps', '--json'))
    polls++
    item = loaded.find(m => m.identifier === model && m.modelKey === model)
    assert(item, 'The model disappeared after cancellation')
    return item.status === 'idle' && item.queued === 0
  }, 'LM Studio did not stop generation after cancellation', 120_000, 100)
  return { model, status: item.status, queued: item.queued, polls, elapsedMs: Date.now() - started }
}

export async function catalog() {
  const response = await fetch(origin + '/api/v1/models', { signal: AbortSignal.timeout(10_000), redirect: 'error' })
  if (!response.ok) throw new Error('LM Studio catalog HTTP ' + response.status)
  return (await response.json()).models.filter(entry => entry.type === 'llm')
}

export async function until(check, message, timeout = 10_000, interval = 50) {
  const deadline = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(message)
    await delay(interval)
  }
}

export async function observeServer({ fingerprint = false } = {}) {
  const child = spawn('lms', ['log', 'stream', '-s', 'server', '--json'], { stdio: ['ignore', 'pipe', 'ignore'] })
  let failure
  child.once('error', error => { failure = error })
  let ready = false
  let capture
  const requests = []
  const running = []
  const crashes = []
  createInterface({ input: child.stdout }).on('line', line => {
    let log
    try { log = JSON.parse(line).data.content } catch { return }
    if (typeof log !== 'string') return
    if (log.includes('Received request: GET to /api/v1/models')) ready = true
    if (!capture) return
    const crash = log.match(/\[ERROR\]\[(.+?)\] The model has crashed/)
    if (crash) crashes.push(crash[1])
    if (log.includes('Napi::Error: Cannot send on a terminated channel')) crashes.push('terminated channel')
    const model = log.match(/\[INFO\]\[(.+?)\] Running chat completion/)
    if (model) running.push(model[1])
    const body = log.split('Received request: POST to /v1/chat/completions with body ')[1]
    if (!body || !body.includes(capture.marker)) return
    let request
    try { request = JSON.parse(body) } catch { return }
    if (!request.messages?.some(m => m.role === 'user' && JSON.stringify(m.content).includes(capture.marker))) return
    const calls = request.messages.flatMap(m => m.tool_calls ?? [])
    const results = request.messages.filter(m => m.role === 'tool')
    const contains = (message, text) => JSON.stringify(message.content ?? '').includes(text)
    requests.push({
      model: request.model, stream: request.stream === true, tools: request.tools?.length ?? 0,
      ...(request.reasoning_effort !== undefined && { reasoningEffort: request.reasoning_effort }),
      ...(fingerprint && {
        loggedBodySHA256: createHash('sha256').update(body).digest('hex'),
        receivedAfterMs: Date.now() - capture.start,
      }),
      userContainsProof: request.messages.some(m => m.role === 'user' && contains(m, capture.proof)),
      calls: calls.map(t => t.id), results: results.map(t => t.tool_call_id),
      hasProof: results.some(t => contains(t, capture.proof)),
      previousAnswer: request.messages.some(m => m.role === 'assistant' && contains(m, capture.proof)),
      ...(capture.cancelled && {
        cancelledPromptInHistory: request.messages.some(m => m.role === 'user' && contains(m, capture.cancelled)),
      }),
    })
  })
  try {
    await until(async () => {
      if (failure) throw failure
      if (ready) return true
      await catalog()
      await delay(200)
      return ready
    }, 'No server diagnostics from lms log stream. Check the local server and CLI.')
  } catch (error) {
    child.kill()
    throw error
  }
  return {
    begin(marker, proof, cancelled) {
      capture = { marker, proof, cancelled, start: Date.now() }
      requests.length = running.length = crashes.length = 0
    },
    requests, running, crashes,
    stop() { child.kill() },
  }
}
