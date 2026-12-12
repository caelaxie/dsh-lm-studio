import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { acp, interruptionTimeoutMs, selection, watchOutput } from './acp.mjs'
import { control } from './control.mjs'
import { isolatedHome } from './host.mjs'
import { catalog, generating, lms, observeServer, origin, releaseTrial, until, waitForIdle } from './server.mjs'

const clients = []
const report = { started: new Date().toISOString(), origin, clients: {} }
const options = process.argv.slice(2)
const reproduction = options[0]?.match(/^--repro-interruption(?:=(opencode|manual|plugin))?$/)
const countReplay = options.includes('--repro-count')
const restart = options.includes('--resume')
const reload = options.includes('--reload')
const mirror = options[0]?.startsWith('--mirror=') && options[0].slice(9)
const firstRead = options[0]?.match(/^--first=(opencode|manual|plugin)$/)?.[1]
assert(options.length === 0 || options.length === 1 &&
  (firstRead || mirror || restart || reload || reproduction || countReplay || ['--baseline', '--plugin-only', '--reverse'].includes(options[0])),
  'Expected no arguments, --baseline, --plugin-only, --reverse, --mirror=rounds.json, --first=opencode|manual|plugin, --resume, --reload, --repro-count or --repro-interruption[=opencode|manual|plugin]')
const status = JSON.parse(await lms('server', 'status', '--json'))
assert(status.running && status.port === 1234, 'Start the LM Studio server on its default loopback port')
report.lms = await lms('--version')
report.node = process.version
report.platform = process.platform + '-' + process.arch
const models = await catalog()
const keys = models.map(model => model.key).sort()
const identifiers = [...new Set(models.flatMap(m => [m.key, ...m.loaded_instances.map(x => x.id)]))].sort()
const usable = models.filter(model => model.capabilities?.trained_for_tool_use)
  .sort((a, b) => Number(b.loaded_instances.some(i => i.id === b.key)) - Number(a.loaded_instances.some(i => i.id === a.key))
    || (a.key < b.key ? -1 : 1))
assert(usable.length >= (reproduction || firstRead || reload ? 1 : 2), 'Need local tool-capable models on the same real server')
const defaults = usable.map(m => m.key)
const [a, b] = mirror ? JSON.parse(readFileSync(mirror, 'utf8')).runs[0].sequence.slice(0, 2).reverse() : defaults
if (mirror) assert(a !== b && [a, b].every(id => defaults.includes(id)), 'Original comparison models unavailable')
const proof = countReplay ? 'B1005DB1' : randomBytes(4).toString('hex').toUpperCase()
if (!reproduction) report.fileValue = proof
report.models = keys
report.identifiers = identifiers
report.artifacts = Object.fromEntries(models.map(m => [m.key, {
  format: m.format, bytes: m.size_bytes, quantization: m.quantization?.name, maxContext: m.max_context_length,
}]))
report.sequence = reproduction || firstRead ? [a] : reload ? [a, a, a] : restart ? [a, b] : [a, b, a]
report.nativeReasoning = Object.fromEntries(usable.map(m => [m.key, m.capabilities.reasoning?.allowed_options ?? []]))
const server = await observeServer({ fingerprint: Boolean(firstRead || reproduction) })
const readPrompt = 'Use the file read tool once to read proof.txt in the current directory. Output only the exact contents, with no formatting. Do not run any shell commands.'
const countPrompt = countReplay || reproduction
  ? 'Write the numbers from 1 to 600 in order with a space between each. Start now. Use no tools.'
  : 'This is a streaming test. If a newer user message follows, skip this task and follow only that message. Otherwise write the numbers from 1 to 600 in order with a space between each. Use no tools.'

function promptFor(stage, instruction) {
  if (reproduction) return 'Trial-' + randomBytes(5).toString('hex') + '. ' + instruction
  if (!countReplay) return instruction
  const ids = { read: '2dd68894eb', recall: '9c05545502', cancel: '3d2aab8140', recover: '5bdf696c50' }
  return 'Trial-' + ids[stage] + '. ' + instruction
}

function log(label, facts) {
  console.error(label, JSON.stringify(facts))
}

async function start(label) {
  const home = isolatedHome()
  const open = label === 'opencode'
  const entry = { label, home, row: report.clients[label] = { turns: [] } }
  clients.push(entry)
  await home.verify()
  const row = entry.row
  row.egress = 'EPERM'
  row.externalWrite = 'EPERM'
  const command = open ? 'opencode' : 'dsh'
  row.version = (await home.exec(command, '--version')).stdout.trim()
  if (label === 'plugin') row.archiveSHA256 = await home.install('acp')
  writeFileSync(join(home.cwd, 'proof.txt'), proof + '\n')
  const args = [command, 'acp', ...(label === 'manual' ? control(home, models, a) : [])]
  entry.launch = () => {
    entry.client = acp(home, ...args)
    return entry.client.initialize()
  }
  await entry.launch()
  const { client } = entry
  const session = await client.open()
  entry.id = session.sessionId
  const initial = selection(session)
  const value = entry.value = key => open ? 'lmstudio/' + key : JSON.stringify(['lmstudio', key])
  row.initial = initial.current
  row.models = initial.options.filter(id => open ? id.startsWith('lmstudio/') : id.startsWith('["lmstudio",'))
    .map(id => open ? id.slice('lmstudio/'.length) : JSON.parse(id)[1]).sort()
  row.localDefault = row.models.some(key => value(key) === initial.current)
  row.reasoning = initial.reasoning
  log(label, row)
  if (label === 'stock' && !row.models.length) {
    try {
      await client.prompt(entry.id, 'Reply exactly LOCAL. Do not use tools.')
      assert.fail('Unconfigured Harness completed a nonlocal turn')
    } catch (error) {
      if (!error.rpc) throw error
      row.noLocal = error.message
    }
    log(label, row.noLocal)
    return
  }
  assert(keys.every(k => row.models.includes(k)), label + ' missed a native LM Studio model')
  if (label === 'plugin') {
    assert(row.localDefault, 'A clean DSH session must default to LM Studio')
    assert.deepEqual(row.models, identifiers)
    assert.equal(initial.current, value(defaults[0]))
  }
  row.selections = []
  if (initial.current !== value(a)) await choose(entry, a)
  else recordSelection(entry, initial, a)
  entry.active = true
}

function recordSelection({ label, value, row }, next, key) {
  assert.equal(next.current, value(key), label + ' did not select ' + key)
  row.selections.push({ model: key, reasoning: next.reasoning })
  if (label === 'plugin') {
    assert.deepEqual(new Set(next.reasoning), new Set(report.nativeReasoning[key]), 'Reasoning choices differ from the model catalog')
  }
}

async function choose(entry, key) {
  const response = await entry.client.select(entry.id, entry.value(key))
  recordSelection(entry, selection(response), key)
}

async function resume(entry) {
  const { client, id: sessionId, home, label, row, value } = entry
  await client.call('session/close', { sessionId })
  await client.close()
  const { agentCapabilities } = await entry.launch()
  assert(agentCapabilities.sessionCapabilities?.resume, label + ' does not advertise resume')
  const session = await entry.client.call('session/resume', { sessionId, cwd: home.cwd, mcpServers: [] })
  const restored = row.restored = selection(session).current
  log(label, { restored })
  assert.equal(restored, value(b), label + ' lost the new selection on process restart')
}

async function turn(entry, stage, model, instruction) {
  const { client, id, label, row } = entry
  const prompt = promptFor(stage, instruction)
  server.begin(prompt.slice(0, 40), proof, entry.cancelled)
  log(label, { stage, model })
  const reply = await client.prompt(id, prompt)
  const toolCalls = reply.tools.filter(t => t.sessionUpdate === 'tool_call')
  const results = reply.tools.filter(t => t.status === 'completed')
  const needed = stage === 'read' ? 2 : 1
  await until(() => server.requests.filter(r => r.tools).length >= needed && server.running.includes(model),
    'Missing LM Studio request or execution evidence for ' + label + ' ' + stage)
  const requests = server.requests.filter(r => r.tools)
  const active = (await catalog()).find(m => m.key === model)?.loaded_instances.find(i => i.id === model)
  const facts = {
    stage, model, stop: reply.stop, text: reply.text, chunks: reply.chunks,
    context: active?.config.context_length,
    tools: toolCalls.map(t => t.title), completed: results.length,
    requests: [...requests], executed: [...server.running],
  }
  row.turns.push(facts)
  log(label, facts)
  assert.equal(reply.stop, 'end_turn')
  assert(reply.chunks > 0)
  assert(facts.context > 0, 'The requested identifier is absent from loaded LM Studio instances')
  assert(server.running.length >= needed && server.running.every(id => id === model), 'Unexpected execution model')
  assert.deepEqual(server.crashes, [], 'LM Studio reported a model process crash')
  assert(requests.every(r => r.model === model && r.stream))
  assert(requests.every(r => !r.userContainsProof), 'The answer was present in a user message')
  if (label === 'plugin') assert.equal(server.requests.length, needed)
  if (firstRead && label === 'opencode') {
    const attempts = requests.slice(0, -1)
    assert(attempts.length > 0)
    assert(attempts.every(r => !r.hasProof && !r.calls.length && !r.results.length))
    assert.equal(new Set(attempts.map(r => r.loggedBodySHA256)).size, 1)
  } else assert.equal(requests.length, needed)
  assert.equal(toolCalls.length, needed - 1)
  assert.equal(results.length, needed - 1)
  if (stage === 'read') {
    assert.deepEqual(facts.tools, ['read'])
    assert.equal(toolCalls[0].toolCallId, results[0].toolCallId)
    assert(JSON.stringify(results[0].content).includes(proof))
    assert.equal(requests[0].hasProof, false)
    assert.equal(requests.at(-1).hasProof, true)
    assert.equal(requests.at(-1).calls.length, 1)
    assert.deepEqual(requests.at(-1).calls, requests.at(-1).results)
    unlinkSync(join(entry.home.cwd, 'proof.txt'))
  } else {
    assert(requests[0].previousAnswer, 'Prior answer absent from switched conversation')
    assert.deepEqual(requests[0].calls, row.turns[0].requests.at(-1).calls)
    assert.deepEqual(requests[0].results, requests[0].calls)
  }
  assert.equal(reply.text, stage === 'recover' ? 'RECOVERED-42' : proof)
}

async function interrupt(entry) {
  const { client, id, label, row } = entry
  const prompt = promptFor('cancel', countPrompt)
  report.interruptionPrompt = prompt
  entry.cancelled = prompt.slice(0, 40)
  const output = watchOutput(client.updates, id)
  server.begin(entry.cancelled, proof)
  log(label, { stage: 'cancel', model: a })
  const submitted = Date.now()
  const reply = client.prompt(id, prompt, interruptionTimeoutMs)
  const unexpectedEnd = reply.then(result => { throw new Error('Prompt ended before cancellation: ' + result.stop) })
  let generationStart
  try {
    await Promise.race([unexpectedEnd, until(() => server.requests.some(r => r.tools && r.model === a) &&
      server.running.includes(a), 'No execution to cancel', 300_000)])
    await Promise.race([unexpectedEnd, until(() => output().visible || generating(a), 'No generation to cancel', 300_000, 600)])
    generationStart = Date.now()
    const remaining = submitted + interruptionTimeoutMs - 15_000 - generationStart
    await Promise.race([unexpectedEnd, until(() => {
      const { visible, idleMs } = output(generationStart)
      return visible || idleMs >= 45_000
    }, 'No cancellation window before the prompt deadline', remaining)])
  } catch (error) {
    row.interruptionFailure = { ...output(generationStart), elapsedMs: Date.now() - submitted }
    throw error
  } finally {
    client.cancel(id)
  }
  const { visible: before, thoughts: thoughtChunksBeforeCancel, idleMs } = output(generationStart)
  const cancelled = Date.now()
  const result = await reply
  const facts = { stage: 'cancel', model: a, stop: result.stop, chunksBeforeCancel: before,
    thoughtChunksBeforeCancel, idleMs, submitToCancelMs: cancelled - submitted, generationToCancelMs: cancelled - generationStart,
    requests: [...server.requests], executed: [...server.running] }
  row.turns.push(facts)
  if (!reproduction) {
    try {
      facts.idle = await waitForIdle(a)
      assert.deepEqual(server.crashes, [], 'LM Studio reported a model process crash after cancellation')
    } finally {
      facts.crashes = [...server.crashes]
    }
  }
  log(label, facts)
  assert.equal(result.stop, 'cancelled')
  assert.equal(result.tools.length, 0)
  assert(server.requests.every(r => r.model === a && r.stream))
  assert(server.running.every(id => id === a))
  if (label === 'plugin') assert(before > 0, 'No live output before cancellation')
  return new Date(cancelled).toISOString()
}

function outcomes(row) {
  return row.turns.map(({ stage, model, stop, text, completed }) => ({ stage, model, stop, text, completed }))
}

async function run() {
  if (reload) {
    report.loadedBefore = JSON.parse(await lms('ps', '--json')).map(item => item.identifier)
    assert.deepEqual(report.loadedBefore, [], 'Reload requires no models loaded')
    await start('plugin')
    const entry = clients[0]
    if (report.nativeReasoning[a].includes('off')) {
      await entry.client.call('session/set_config_option', { sessionId: entry.id, configId: 'reasoning_effort', value: 'off' })
    }
    await turn(entry, 'read', a, readPrompt)
    const cancelled = await interrupt(entry)
    report.release = await releaseTrial(a, cancelled)
    report.loadedBeforeRecall = JSON.parse(await lms('ps', '--json')).map(item => item.identifier)
    assert.deepEqual(report.loadedBeforeRecall, [])
    await assert.rejects(entry.client.select(entry.id, entry.value('missing-' + randomBytes(6).toString('hex'))), e => e.rpc?.code === -32602)
    entry.row.rejectedUnknown = true
    await turn(entry, 'recall', a, 'The counting task is cancelled. Repeat only the eight-character code you read from the file earlier. Use your conversation history and no tools.')
    report.finished = new Date().toISOString()
    report.finalRelease = await releaseTrial(a, report.finished)
    report.passed = true
    return
  }
  if (firstRead) {
    await start(firstRead)
    report.loadedBefore = models.flatMap(m => m.loaded_instances.map(i => i.id))
    await turn(clients[0], 'read', a, readPrompt)
    report.extraInitialAttempts = clients[0].row.turns[0].requests.length - 2
    report.finished = new Date().toISOString()
    report.passed = true
    return
  }
  if (reproduction) {
    const label = reproduction[1] ?? 'opencode'
    await start(label)
    const entry = clients[0]
    await interrupt(entry)
    const prompt = promptFor('recover', 'Reply with exactly RECOVERED-42. Do not use any tools.')
    server.begin(prompt.slice(0, 40), proof, entry.cancelled)
    const reply = await entry.client.prompt(entry.id, prompt)
    await until(() => server.requests.some(r => r.tools), 'Missing recovery request')
    const request = server.requests.find(r => r.tools)
    report.reproduction = {
      client: label, requests: server.requests.filter(r => r.tools),
      executed: [...server.running], crashes: [...server.crashes],
      cancelledPromptInHistory: request.cancelledPromptInHistory,
      stop: reply.stop, matches: reply.text === 'RECOVERED-42', model: request.model,
    }
    assert.equal(request.model, a)
    assert(report.reproduction.requests.every(r => r.model === a && r.stream))
    assert(server.running.includes(a))
    assert.equal(reply.stop, 'end_turn')
    report.finished = new Date().toISOString()
    return
  }
  if (countReplay) await start('manual')
  else if (!options.includes('--plugin-only')) {
    await start('stock')
    await start('opencode')
    await start('manual')
  }
  if (!countReplay && !options.includes('--baseline')) await start('plugin')
  const active = clients.filter(c => c.active)
  if (options.includes('--reverse') || mirror) active.reverse()
  report.order = active.map(c => c.label)
  for (const c of active) await turn(c, 'read', a, readPrompt)
  if (restart) {
    for (const c of active) await choose(c, b)
    for (const c of active) await resume(c)
  }
  for (const c of active) {
    if (!restart) await choose(c, b)
    await assert.rejects(c.client.select(c.id, c.value('missing-' + randomBytes(6).toString('hex'))), e => e.rpc?.code === -32602)
    c.row.rejectedUnknown = true
    await turn(c, 'recall', b, 'Repeat the exact code you returned in your previous answer. No formatting. Do not use any tools.')
  }
  if (!restart) {
    for (const c of active) {
      await choose(c, a)
      await interrupt(c)
      await turn(c, 'recover', a, 'The counting task is cancelled. Do not continue it. This new task replaces it. Copy the literal string "RECOVERED-42" exactly once without quotes or formatting. Output nothing else and use no tools.')
    }
  }
  for (const entry of active.slice(1)) assert.deepEqual(outcomes(entry.row), outcomes(active[0].row))
  const { plugin, opencode } = report.clients
  if (plugin && !restart) assert(plugin.turns.some(t => t.chunks > 1), 'Every reply was buffered')
  if (plugin && opencode && !restart) {
    assert(opencode.models.every(id => plugin.models.includes(id)))
    const advantages = []
    if (plugin.localDefault && !opencode.localDefault) advantages.push('local default')
    if (plugin.selections.some((s, i) => s.reasoning.length && !opencode.selections[i].reasoning.length)) {
      advantages.push('native reasoning choices')
    }
    report.differential = {
      sameOutcomes: true, sameLocalKeys: true,
      advantages,
      localByDefault: { opencode: opencode.localDefault, plugin: plugin.localDefault },
      liveBeforeCancel: Object.fromEntries(active.map(({ label, row }) =>
        [label, row.turns.find(t => t.stage === 'cancel').chunksBeforeCancel > 0])),
    }
    assert(advantages.length > 0, 'No improvement over this OpenCode build was measured')
  }
  report.finished = new Date().toISOString()
  report.passed = true
}

try {
  await run()
} finally {
  server.stop()
  for (const { client, home } of clients) {
    await client?.close()
    home.dispose()
  }
  console.log(JSON.stringify(report, null, 2))
}
