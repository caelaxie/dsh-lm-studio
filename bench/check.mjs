import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { completedRounds } from './continuation.mjs'

const read = path => readFileSync(new URL('../' + path, import.meta.url))
const controlled = process.argv[2] === '--controlled'
const directory = process.argv[controlled ? 3 : 2]
const results = directory ?? fileURLToPath(new URL('../docs/results/', import.meta.url))
const output = file => readFileSync(resolve(results, file), 'utf8')
const report = name => JSON.parse(output(name + '.json'))
const included = name => !directory || existsSync(resolve(results, name + '.json'))
const archive = 'dsh-lm-studio-0.1.0.tgz'
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const distribution = sha256(read('dist/' + archive))
assert.equal(read('dist/SHA256SUMS').toString().trim(), distribution + '  ' + archive)
const installed = resolve(results, 'installed.tar.gz')
const hash = existsSync(installed) ? sha256(readFileSync(installed)) : distribution
const tests = output('tests.txt')
const total = Number(tests.match(/tests (\d+)\n/)?.[1])
assert(total >= 66 && tests.includes('pass ' + total + '\n'))
assert(tests.includes('immediate recovery survives a dropped connection'))
assert(tests.includes('active reasoning past five minutes'))
assert(tests.includes('active reasoning can outlive a normal prompt'))
assert(tests.includes('only completed rounds preceding a live reasoning timeout'))
assert(tests.includes('instance named like the automatic entry'))
assert(tests.includes('chat-only response cannot invoke an undeclared read'))
assert(tests.includes('all calls must be declared before any tool'))
for (const counter of ['fail', 'skipped', 'cancelled', 'todo']) assert(tests.includes(counter + ' 0\n'))
const traces = report('traces')
assert.equal(traces.archiveSHA256, hash)
assert.deepEqual(traces.runs.map(r => r.seed), [1, 23, 42, 1234, 24301])
for (const { seed, steps } of traces.runs) {
  assert(tests.includes('seed ' + seed + ' ('))
  assert.equal(steps.length, 24)
  let selected = 'local/alpha'
  let answers = 0
  let calls = 0
  for (const [index, row] of steps.entries()) {
    if (index % 8 === 0) {
      assert.deepEqual(steps.slice(index, index + 7).map(s => s.action).sort(),
        ['cancel', 'fail', 'invalid', 'prompt', 'resume', 'select', 'tool'])
      assert.equal(steps[index + 7].action, 'prompt')
    }
    const { action, control, plugin } = row
    if (action === 'select') selected = selected === 'local/alpha' ? 'local/beta' : 'local/alpha'
    assert.deepEqual([row.selected, row.answers, row.calls], [selected, answers, calls])
    assert.deepEqual(control, plugin)
    const count = ['select', 'invalid', 'resume'].includes(action) ? 0 : action === 'tool' ? 2 : 1
    assert.deepEqual(plugin.requests, Array(count).fill(selected))
    if (action === 'tool' || action === 'prompt') {
      answers++
      if (action === 'tool') calls++
      assert.deepEqual(plugin.result, {
        stop: 'end_turn', text: 'echo s' + seed + 't' + index + '!', completed: action === 'tool' ? 1 : 0,
      })
    } else {
      const result = { fail: 'failed', invalid: 'rejected', cancel: 'cancelled' }[action]
      assert.equal(plugin.result, result ?? JSON.stringify(['lmstudio', selected]))
    }
  }
}
const profiles = included('desktop-fixture') ? ['web', 'desktop'] : ['web']
for (const profile of profiles) {
  const ui = report(profile + '-fixture')
  assert(ui.passed && ui.archiveSHA256 === hash)
  assert.equal(ui.profile, profile)
  assert.equal(ui.mode, 'fixture')
  assert(ui.beforeRelease && ui.offlineStart === 'LM Studio (automatic)')
  assert.deepEqual(ui.outage, { status: 503, badge: 'Offline', completions: 0 })
  assert.deepEqual(ui.turns, ['local/alpha', 'local/beta', 'local/new'].map(model => ({ model, answer: 'VISIBLE ' + model })))
}
const upstream = report('upstream')
for (const row of [upstream.headless, upstream.acp]) {
  assert(row.liveDeltaBeforeRelease && !row.before && row.chunks === 1 && row.text === 'early late')
}
assert.match(upstream.imageAfterTextOnlyStartup, /image prompts were not advertised/)
assert.match(upstream.switch, /65536 headroom tokens/)
console.log('Verified', total, 'tests, 240 client actions, controlled browser and upstream checks against', hash)
console.log('Browser profiles:', profiles.join(', '))
if (controlled) process.exit(0)

const { runs, passed, summary, resumedAfter } = report('rounds')
assert(passed)
assert.equal(runs.length, 5)
if (resumedAfter !== undefined) {
  const previous = report('active-reasoning')
  const retained = completedRounds(previous)
  assert.equal(retained.length, resumedAfter)
  assert.deepEqual(runs.slice(0, resumedAfter), retained)
  const stopped = previous.runs.at(-1)
  const next = runs[resumedAfter]
  assert.equal(stopped.clients.plugin.archiveSHA256, hash)
  assert.deepEqual(stopped.order, next.order)
  assert.deepEqual(stopped.artifacts, next.artifacts)
  assert.equal(stopped.interruptionPrompt, next.interruptionPrompt)
  assert.notEqual(stopped.fileValue, next.fileValue)
  assert(Date.parse(next.started) > Date.parse(stopped.started))
  console.log('Verified', retained.length, 'retained rounds and one excluded active reasoning timeout before round', resumedAfter + 1)
} else assert(!existsSync(resolve(results, 'active-reasoning.json')))
assert.equal(new Set(runs.map(r => r.clients.plugin.turns[0].text)).size, runs.length)
const versions = rows => Object.fromEntries(Object.entries(rows).map(([key, row]) => [key, row.version]))

function verifyHistory(row, proof, sequence) {
  assert(row.rejectedUnknown)
  const [read, recall] = row.turns
  assert.deepEqual([read.stage, recall.stage], ['read', 'recall'])
  assert.deepEqual([read.model, recall.model], sequence.slice(0, 2))
  assert.deepEqual([read.completed, recall.completed], [1, 0])
  assert.deepEqual(read.tools, ['read'])
  assert.deepEqual([read.requests.length, recall.requests.length], [2, 1])
  assert.equal(read.requests[0].hasProof, false)
  const id = read.requests[1].calls[0]
  assert(id)
  for (const turn of [read, recall]) {
    assert.equal(turn.stop, 'end_turn')
    assert.equal(turn.text, proof)
    assert(turn.executed.includes(turn.model))
    assert(turn.requests.every(r => r.model === turn.model && r.stream && r.tools > 0))
    const last = turn.requests.at(-1)
    assert(last.hasProof)
    assert.deepEqual(last.calls, [id])
    assert.deepEqual(last.results, [id])
  }
  assert(recall.requests[0].previousAnswer)
}

function controls(baseline, original) {
  assert(baseline.passed)
  assert.equal(baseline.origin, runs[0].origin)
  assert.deepEqual(baseline.models, runs[0].models)
  assert.equal(baseline.clients.plugin, undefined)
  assert.deepEqual(baseline.clients.stock.models, [])
  assert.match(baseline.clients.stock.noLocal, /DEEPSEEK_API_KEY/)
  const proof = original ? baseline.clients.opencode.turns[0].text : baseline.fileValue
  assert.match(proof, /^[0-9A-F]{8}$/)
  for (const [label, row] of Object.entries(baseline.clients)) {
    assert.equal(row.egress, 'EPERM')
    if (!original) assert.equal(row.externalWrite, 'EPERM')
    assert.equal(row.version, runs[0].clients[label].version)
    if (label === 'stock') continue
    verifyHistory(row, proof, baseline.sequence)
    assert.deepEqual(row.turns.filter(t => t.stage !== 'cancel').map(t => t.model), baseline.sequence)
    if (!original) verifyCancellation(row.turns[2])
    assert.equal(row.turns.at(-1).text, 'RECOVERED-42')
  }
}

function verifyWindow(turn) {
  assert.equal(turn.stop, 'cancelled')
  assert(turn.idleMs >= 0 && turn.idleMs <= turn.generationToCancelMs)
  assert(turn.chunksBeforeCancel > 0 || turn.idleMs >= 45_000)
}

function verifyCancellation(turn) {
  verifyWindow(turn)
  assert.deepEqual(turn.crashes, [])
  assert.equal(turn.idle.model, turn.model)
  assert.equal(turn.idle.status, 'idle')
  assert.equal(turn.idle.queued, 0)
  assert(turn.idle.elapsedMs >= 0 && turn.idle.polls > 0)
}

controls(report('baseline'), included('repeated-baseline'))
if (included('repeated-baseline')) controls(report('repeated-baseline'), false)

if (included('catalog')) {
  const chat = report('catalog').models.filter(m => m.type === 'llm')
  assert.deepEqual(chat.map(m => m.key).sort(), runs[0].models)
  for (const m of chat) {
    assert.deepEqual(m.loaded_instances, [])
    assert.deepEqual(runs[0].artifacts[m.key], {
      format: m.format, bytes: m.size_bytes, quantization: m.quantization.name, maxContext: m.max_context_length,
    })
    assert.deepEqual(runs[0].nativeReasoning[m.key], m.capabilities.reasoning.allowed_options)
  }
}

const efforts = report('efforts')
assert(efforts.passed && efforts.origin === runs[0].origin && efforts.archiveSHA256 === hash)
assert.equal(efforts.prompt, 'Reply exactly OK with no formatting or tools.')
assert.deepEqual(efforts.models.map(m => m.model), runs[0].sequence.slice(0, 2))
for (const { model, choices, default: initial, turns } of efforts.models) {
  assert.deepEqual(choices.toSorted(), runs[0].nativeReasoning[model].toSorted())
  assert.deepEqual(turns.map(t => t.choice), choices)
  for (const turn of turns) {
    assert(turn.stream && turn.chunks > 0 && turn.answer === 'OK' && turn.stop === 'end_turn')
    assert.equal(turn.toolEvents, 0)
    assert.deepEqual(turn.executed, [model])
    if (turn.choice === 'off') assert.equal(turn.sent, 'none')
    else if (turn.choice === 'on') assert.equal(turn.sent, initial === 'off' ? 'high' : null)
    else assert.equal(turn.sent, turn.choice)
  }
}
if (included('effort-tools')) {
  const direct = report('effort-tools')
  const log = report('effort-log')
  const stopped = report('efforts-interrupted')
  assert.equal(stopped.archiveSHA256, hash)
  assert(!stopped.passed && log.stream)
  assert.equal(log.model, direct.model)
  assert.equal(log.declaredTools, direct.tools)
  assert.equal(log.sent, 'none')
  assert.equal(log.firstText, 'OK')
  assert.deepEqual(log.firstCalls, ['bash'])
  const turn = stopped.models.find(m => m.model === log.model).turns.at(-1)
  assert.equal(turn.stop, 'cancelled')
  assert.equal(turn.executed.length, log.toolResults.length + 1)
  assert.deepEqual(direct.marked, { exact: true, stop: 'tool_calls', calls: log.firstCalls })
  assert.deepEqual(direct.plain, { exact: true, stop: 'stop', calls: [] })
}

function verifyResume() {
  const resumed = report('resume')
  assert(resumed.passed)
  assert.equal(resumed.origin, runs[0].origin)
  assert.deepEqual(resumed.artifacts, runs[0].artifacts)
  assert.deepEqual(versions(resumed.clients), versions(runs[0].clients))
  assert.equal(resumed.clients.plugin.archiveSHA256, hash)
  const [a, b] = resumed.sequence
  assert(a !== b && resumed.models.includes(a) && resumed.models.includes(b))
  const proof = resumed.fileValue
  assert.match(proof, /^[0-9A-F]{8}$/)
  for (const label of ['opencode', 'manual', 'plugin']) {
    const row = resumed.clients[label]
    assert.equal(row.egress, 'EPERM')
    assert.equal(row.externalWrite, 'EPERM')
    assert.equal(row.turns.length, 2)
    assert.deepEqual(row.selections.map(s => s.model), [a, b])
    assert.equal(row.restored, label === 'opencode' ? 'lmstudio/' + b : JSON.stringify(['lmstudio', b]))
    verifyHistory(row, proof, resumed.sequence)
  }
}
verifyResume()

function firstTurn(run, label, prior = false) {
  assert(run.passed)
  assert.deepEqual(run.loadedBefore, [])
  assert.deepEqual(run.artifacts, runs[0].artifacts)
  const client = run.clients[label]
  assert.equal(client.egress, 'EPERM')
  assert.equal(client.externalWrite, 'EPERM')
  assert.equal(client.version, runs[0].clients[label].version)
  assert.equal(client.turns.length, 1)
  const { requests, text, completed, stop, model, tools, executed } = client.turns[0]
  assert.equal(stop, 'end_turn')
  assert.equal(completed, 1)
  assert.deepEqual(tools, ['read'])
  assert.match(text, /^[0-9A-F]{8}$/)
  if (!prior) {
    assert.equal(text, run.fileValue)
    assert(requests.every(r => r.userContainsProof === false))
  }
  assert.equal(requests.length, 2 + run.extraInitialAttempts)
  assert(requests.length >= 2 && requests.every(r => r.stream && r.model === model))
  assert(executed.length >= 2 && executed.every(id => id === model))
  const first = requests[0]
  assert.match(first.loggedBodySHA256, /^[a-f0-9]{64}$/)
  for (const r of requests.slice(0, -1)) {
    assert(!r.hasProof && !r.calls.length && !r.results.length)
    assert.equal(r.loggedBodySHA256, first.loggedBodySHA256)
  }
  const result = requests.at(-1)
  assert(result.hasProof && result.calls.length === 1)
  assert.deepEqual(result.calls, result.results)
  if (label !== 'opencode') assert.equal(run.extraInitialAttempts, 0)
  if (label === 'plugin') assert.equal(client.archiveSHA256, hash)
}

for (const name of ['parallel', 'discovery', 'opencode-instance', 'reserved', 'reload']) {
  assert.equal(included(name), included('cold'), 'Incomplete cold-start coverage: ' + name)
}
if (included('reload')) {
  const probe = report('reload')
  const row = probe.clients.plugin
  assert(probe.passed && row.archiveSHA256 === hash)
  assert.equal(row.egress, 'EPERM')
  assert.equal(row.externalWrite, 'EPERM')
  assert.deepEqual(probe.loadedBefore, [])
  assert.deepEqual(probe.loadedBeforeRecall, [])
  const model = probe.sequence[0]
  assert(runs[0].models.includes(model))
  assert.deepEqual(probe.sequence, [model, model, model])
  for (const release of [probe.release, probe.finalRelease]) {
    assert.equal(release.model, model)
    assert(Math.abs(release.lastUseOffsetMs) < 1000)
  }
  const [read, cancel, recall] = row.turns
  assert.equal(row.turns.length, 3)
  verifyHistory({ ...row, turns: [read, recall] }, probe.fileValue, probe.sequence)
  verifyCancellation(cancel)
  assert(cancel.model === model && cancel.stage === 'cancel' && cancel.chunksBeforeCancel > 0)
  assert.equal(cancel.requests.length, 1)
  assert.deepEqual(cancel.executed, [model])
  for (const call of row.turns.flatMap(t => t.requests)) {
    assert(call.stream && call.model === model && !call.userContainsProof)
    if (probe.nativeReasoning[model].includes('off')) assert.equal(call.reasoningEffort, 'none')
  }
}
if (included('cold')) {
  const cold = report('cold')
  assert(cold.passed)
  assert.equal(cold.origin, runs[0].origin)
  for (const label of ['opencode', 'manual', 'plugin']) firstTurn(cold.runs[label], label)
  assert.deepEqual(cold.released.map(r => r.client), ['opencode', 'manual'])
  assert(cold.released.every(r => Math.abs(r.lastUseOffsetMs) < 1000))
}
if (included('parallel')) {
  const { passed, model, archiveSHA256, batches } = report('parallel')
  assert(passed && archiveSHA256 === hash)
  assert.deepEqual(batches.map(b => b.loadedBefore), [[], [model]])
  for (const batch of batches) {
    assert.equal(batch.extraAttempts, 0)
    assert.equal(batch.requests.length, 2)
    assert(batch.requests.every(r => r.model === model && r.stream && r.tools > 0 && !r.calls.length && !r.results.length))
    assert.equal(new Set(batch.answers).size, 2)
    assert.equal(batch.requests.filter(r => r.userContainsProof).length, 1)
    assert.deepEqual(batch.executed, [model, model])
    assert.deepEqual(batch.outputs.map(o => o.text), batch.answers)
    assert(batch.outputs.every(o => o.stop === 'end_turn' && !o.tools.length && o.chunks))
  }
}
if (included('first-opencode')) firstTurn(report('first-opencode'), 'opencode', true)
if (included('load-race')) {
  const { model, cold, warm } = report('load-race')
  assert(runs[0].models.includes(model))
  assert.equal(cold.length, 2)
  assert.equal(warm.length, 2)
  const complete = r => r.status === 200 && r.done && r.model === model
  assert(cold.some(complete) && warm.every(complete))
  if (!directory) assert(cold.some(r => r.status === 500 && !r.done))
}
if (included('lm-studio')) {
  const { off, none, extra } = report('lm-studio')
  assert(runs[0].models.includes(off.requested))
  assert.equal(off.status, 400)
  assert.equal(off.parameter, 'reasoning_effort')
  assert.equal(none.status, 200)
  assert.equal(none.reported, off.requested)
  if (extra) {
    assert(!runs[0].identifiers.includes(extra.requested))
    assert.equal(extra.status, 200)
    assert.equal(extra.reported, none.reported)
  }
}
if (included('marker')) {
  const { model, marked, plain, single, withoutCount } = report('marker')
  assert(runs[0].models.includes(model))
  assert(!marked.exact && marked.generatedMarker && marked.continuedCounting)
  assert(plain.exact && single.exact && withoutCount.exact)
}
if (included('default-effort')) {
  const { level, model, cases } = report('default-effort')
  assert(runs[0].nativeReasoning[model].includes(level))
  assert.equal(cases.length, 2)
  for (const row of cases) {
    assert(row.stableOmission && row.stableExplicit && row.matchedDefault && !row.matchedOff)
    assert.deepEqual(row.observations.map(o => o.sent), [null, level, level, null, 'none'])
    for (const o of row.observations.slice(1, 4)) assert.deepEqual(o, { ...row.observations[0], sent: o.sent })
    assert.equal(row.observations.at(-1).thoughtChunks, 0)
  }
}
for (const name of ['initial-release', 'window/rounds'].filter(included)) {
  const first = report(name)
  const candidate = '604d86e4d3860b57be0c1bd66364a8a7a693a0411d7521552eba5479510d19e4'
  assert(first.passed && first.runs.length === 5)
  for (const run of first.runs) {
    assert(run.passed && run.differential.sameOutcomes)
    assert.equal(run.clients.plugin.archiveSHA256, candidate)
    assert.deepEqual(run.artifacts, runs[0].artifacts)
    assert.deepEqual(versions(run.clients), versions(runs[0].clients))
    for (const label of ['opencode', 'manual', 'plugin']) {
      const row = run.clients[label]
      verifyHistory(row, run.clients.plugin.turns[0].text, run.sequence)
      assert.equal(row.turns[2].stop, 'cancelled')
      assert.equal(row.turns[3].text, 'RECOVERED-42')
    }
  }
}
if (included('engine-error')) {
  const engine = report('engine-error')
  const interrupted = report('recovery-extra-request').runs[engine.trial - 1]
  assert(!interrupted.passed)
  const recovery = interrupted.clients[engine.client].turns.at(-1)
  assert.equal(recovery.stage, 'recover')
  assert.equal(recovery.requests.length, 2)
  assert.equal(recovery.executed.length, 2)
  assert.equal(recovery.completed, 0)
  assert.equal(recovery.text, 'RECOVERED-42')
  const records = engine.serverEvents.filter(e => e.loggedBodySHA256 || e.event.includes('model has crashed'))
  assert.equal(records.length, 3)
  assert.match(records[1].event, /model has crashed/)
  assert.match(records[0].loggedBodySHA256, /^[a-f0-9]{64}$/)
  assert.equal(records[0].loggedBodySHA256, records[2].loggedBodySHA256)
  for (const [i, record] of [records[0], records[2]].entries()) {
    assert.deepEqual(recovery.requests[i].results, [record.call])
  }
}
if (included('channel')) {
  const incident = report('channel')
  const prior = report('engine-exit')
  assert.equal(incident.client, 'opencode')
  assert.equal(incident.serverEvents.filter(s => s.includes('Cannot send on a terminated channel')).length, 2)
  assert.match(incident.failure, /model disappeared after cancellation/)
  assert.equal(prior.clients.plugin, undefined)
  const cancel = prior.clients.opencode.turns.at(-1)
  assert.equal(cancel.stage, 'cancel')
  assert.equal(cancel.stop, 'cancelled')
  assert(cancel.chunksBeforeCancel > 0 && cancel.generationToCancelMs > 300_000)
  assert.equal(cancel.idle, undefined)
}
if (included('stock-count')) {
  const [first, stopped] = report('stock-count').runs
  assert(first.passed && !stopped.passed)
  assert.equal(stopped.fileValue, 'B1005DB1')
  assert.equal(stopped.clients.plugin.archiveSHA256, hash)
  for (const label of ['manual', 'plugin']) {
    const row = stopped.clients[label]
    verifyHistory(row, stopped.fileValue, stopped.sequence)
    verifyCancellation(row.turns[2])
    const last = row.turns[3]
    assert.equal(last.requests.length, 1)
    assert(last.requests[0].cancelledPromptInHistory)
    assert.equal(last.completed, 0)
    assert.equal(last.text, label === 'plugin' ? 'RECOVERED-42' : Array.from({ length: 600 }, (_, i) => i + 1).join(' '))
  }
}
if (included('abort')) {
  const direct = report('abort')
  assert.equal(direct.origin, runs[0].origin)
  assert(runs[0].models.includes(direct.model))
  assert.equal(direct.visibleChunks, 1)
  assert(['idle', 'unloaded'].includes(direct.afterCancel))
  assert(direct.recovered && direct.recoveryStatus === 200)
  assert.equal(direct.release.model, direct.model)
  assert(Math.abs(direct.release.lastUseOffsetMs) < 1000)
}

for (const [index, run] of [...runs, report('mirrored')].entries()) {
  assert(run.passed)
  assert.equal(run.interruptionPrompt, runs[0].interruptionPrompt)
  assert.match(run.interruptionPrompt, /^This is a streaming test\..*1 to 600/)
  assert.equal(run.origin, 'http://127.0.0.1:1234')
  const [first, second] = runs[0].sequence
  assert.deepEqual(run.sequence, index === runs.length ? [second, first, second] : runs[0].sequence)
  assert.deepEqual(versions(run.clients), versions(runs[0].clients))
  for (const field of ['models', 'artifacts', 'identifiers', 'nativeReasoning', 'lms', 'node', 'platform']) {
    assert.deepEqual(run[field], runs[0][field])
  }
  const [a, b, again] = run.sequence
  assert.notEqual(a, b)
  assert.equal(a, again)
  assert.deepEqual(run.order, index % 2 ? ['plugin', 'manual', 'opencode'] : ['opencode', 'manual', 'plugin'])
  const { stock, plugin, opencode } = run.clients
  assert.deepEqual(stock.models, [])
  assert.match(stock.noLocal, /DEEPSEEK_API_KEY/)
  assert.equal(plugin.archiveSHA256, hash)
  assert(plugin.localDefault)
  assert.deepEqual(plugin.models, run.identifiers)
  assert(opencode.models.every(key => plugin.models.includes(key)))
  assert(run.differential.sameOutcomes && run.differential.sameLocalKeys)
  const advantages = []
  if (!opencode.localDefault) advantages.push('local default')
  if (plugin.selections.some((s, i) => s.reasoning.length && !opencode.selections[i].reasoning.length)) {
    advantages.push('native reasoning choices')
  }
  assert(advantages.length)
  assert.deepEqual(advantages, run.differential.advantages)
  const proof = run.fileValue
  assert.match(proof, /^[0-9A-F]{8}$/)
  for (const [label, row] of Object.entries(run.clients)) {
    assert.equal(row.egress, 'EPERM')
    assert.equal(row.externalWrite, 'EPERM')
    if (row === stock) continue
    verifyHistory(row, proof, run.sequence)
    assert(run.models.every(id => row.models.includes(id)))
    assert.deepEqual(row.selections.map(s => s.model), run.sequence)
    assert.equal(run.differential.liveBeforeCancel[label], row.turns[2].chunksBeforeCancel > 0)
    assert(row.turns[2].thoughtChunksBeforeCancel >= 0)
    verifyCancellation(row.turns[2])
    assert(row.turns[2].submitToCancelMs >= row.turns[2].generationToCancelMs)
    if (row === plugin) {
      for (const s of row.selections) assert.deepEqual(new Set(s.reasoning), new Set(run.nativeReasoning[s.model]))
      assert(row.turns[2].chunksBeforeCancel > 0)
      assert(row.turns.some(t => t.chunks > 1))
    }
    assert.deepEqual(row.turns.map(t => [t.stage, t.model, t.stop, t.text, t.completed]), [
      ['read', a, 'end_turn', proof, 1],
      ['recall', b, 'end_turn', proof, 0],
      ['cancel', a, 'cancelled', undefined, undefined],
      ['recover', a, 'end_turn', 'RECOVERED-42', 0],
    ])
    const initial = row.turns[0].requests
    for (const turn of row.turns) {
      assert.equal(turn.requests.length, turn.stage === 'read' ? 2 : 1)
      assert(turn.executed.length >= turn.requests.length && turn.executed.every(id => id === turn.model))
      assert(turn.requests.every(request => request.model === turn.model && request.stream && request.tools > 0))
      assert(turn.requests.every(request => request.userContainsProof === false))
      if (turn.stage !== 'cancel') {
        assert(turn.chunks > 0)
        assert(turn.context > 0 && turn.context <= run.artifacts[turn.model].maxContext)
        assert.equal(turn.context, plugin.turns.find(t => t.stage === turn.stage).context)
        assert.equal(turn.tools.length, turn.completed)
      }
      const last = turn.requests.at(-1)
      assert.deepEqual(last.calls, initial[1].calls)
      assert.deepEqual(last.results, last.calls)
      if (turn.stage !== 'read') assert(last.previousAnswer)
    }
  }
}
for (const client of ['opencode', 'manual', 'plugin']) {
  const rows = runs.map(r => r.clients[client])
  const counts = rows.map(r => r.turns[3].chunks).sort((a, b) => a - b)
  assert.deepEqual(summary[client], {
    correctSessions: 5, localByDefault: rows.filter(r => r.localDefault).length,
    displayedBeforeCancellation: rows.filter(r => r.turns[2].chunksBeforeCancel > 0).length,
    recoveryChunks: { min: counts[0], median: counts[2], max: counts[4] },
  })
}
assert.equal(included('desktop'), included('desktop-fixture'))
for (const file of ['headless', ...profiles, 'recovery']) {
  const result = report(file)
  assert(result.passed)
  assert.equal(result.archiveSHA256, hash)
}
const headless = report('headless')
assert.equal(headless.answer, 'LOCAL-ALPHA-29')
assert(headless.stream && headless.usage.outputTokens > 0 && headless.usage.inputTokens > 0)
for (const profile of profiles) {
  const web = report(profile)
  assert.equal(web.profile, profile)
  assert.equal(web.mode, 'LM Studio')
  assert.equal(web.turns.length, 2)
  assert.notEqual(web.turns[0].model, web.turns[1].model)
  assert(web.turns[1].requests[0].previousAnswer)
  for (const { model, answer, requests, executed } of web.turns) {
    assert.match(answer, /^WEB-[0-9A-F]{6}$/)
    assert(runs[0].models.includes(model))
    assert.equal(requests.length, 1)
    assert(requests[0].stream && requests[0].model === model && executed.includes(model))
  }
}
const transition = report('switch')
assert(transition.passed && transition.clients.plugin.acceptedBeforeCompletion)
assert.equal(transition.clients.plugin.archiveSHA256, hash)
for (const { active, next } of [transition.clients.opencode, transition.clients.manual, transition.clients.plugin]) {
  assert.deepEqual([active.model, next.model], transition.sequence)
  assert.notEqual(active.model, next.model)
  assert(active.executed.includes(active.model) && next.executed.includes(next.model))
  assert(active.stream && next.stream)
  assert(next.previousAnswer && active.text === next.text && active.chunks && next.chunks)
}
for (const [file, label] of [['interruption', 'opencode'], ['immediate', 'plugin']]) {
  const { clients, reproduction: probe, sequence } = report(file)
  const row = clients[label]
  verifyWindow(row.turns[0])
  assert.equal(row.turns[0].idle, undefined)
  assert.equal(probe.client, label)
  assert.equal(probe.stop, 'end_turn')
  assert.equal(probe.model, sequence[0])
  assert.equal(typeof probe.cancelledPromptInHistory, 'boolean')
  assert.equal(typeof probe.matches, 'boolean')
  assert(probe.executed.includes(probe.model))
  assert(probe.requests.length && probe.requests.every(r => r.stream && r.model === probe.model && r.loggedBodySHA256))
  if (label === 'plugin') {
    assert.equal(row.archiveSHA256, hash)
    assert(row.turns[0].chunksBeforeCancel > 0)
  }
}
const { stages, model } = report('recovery')
assert.deepEqual(stages.map(s => [s.name, s.posts, s.requests.length]), [
  ['offline', 0, 0], ['unfinished', 1, 1], ['retry', 3, 2], ['disconnect', 1, 1], ['outage', 0, 0], ['recover', 1, 1],
])
for (const s of stages) {
  assert(s.requests.every(r => r.stream && r.model === model && r.tools > 0))
  assert(s.executed.length >= s.requests.length && s.executed.every(id => id === model))
}
const [, unfinished, retry, disconnect, , recovered] = stages
assert(unfinished.withheldDone && disconnect.chunksBeforeDisconnect > 0)
assert.equal(unfinished.toolCalls, 0)
assert.equal(retry.completed, 1)
assert.match(retry.answer, /^[0-9A-F]{8}$/)
assert.deepEqual(retry.results, [retry.requests[1].calls[0], retry.requests[1].results[0]])
assert.equal(retry.results[0], retry.results[1])
assert.equal(recovered.answer, retry.answer)
assert(recovered.exactAnswer)
assert(recovered.requests[0].hasProof && recovered.requests[0].previousAnswer)
if (runs[0].nativeReasoning[model]?.includes('off')) assert.equal(recovered.reasoning, 'none')
for (const name of ['discovery', 'reserved'].filter(included)) {
  const { clients, alias, key, changes, passed, origin } = report(name)
  assert(passed && clients.plugin.passive && clients.plugin.accepted && clients.plugin.removalBlocked)
  assert.equal(origin, runs[0].origin)
  assert(runs[0].models.includes(key))
  assert.equal(clients.plugin.archiveSHA256, hash)
  assert.equal(clients.plugin.offeredBeforeLoad, false)
  if (name === 'reserved') {
    assert.equal(alias, '@lmstudio/auto')
    assert.equal(clients.plugin.selector, '@lmstudio/id/' + alias)
  } else {
    assert.match(alias, /^dsh-test-[a-f0-9]{12}$/)
    assert.equal(clients.opencode.offeredBeforeLoad, false)
    assert.equal(typeof clients.opencode.passive, 'boolean')
    assert.equal(typeof clients.opencode.accepted, 'boolean')
    if (!clients.opencode.accepted) assert.equal(clients.opencode.errorCode, -32602)
  }
  assert.deepEqual(changes, [
    { loaded: true, context: 32768 }, { loaded: false }, { loaded: true, context: 16384 }, { loaded: false },
  ])
  const { first, restored } = clients.plugin
  assert(restored.requests[0].previousAnswer && first.answer === restored.answer)
  assert.match(first.answer, /^[A-F0-9]{8}$/)
  for (const turn of [first, restored]) {
    assert.equal(turn.requests.length, 1)
    assert(turn.chunks > 0)
    assert.equal(turn.requests[0].model, alias)
    assert(turn.requests[0].stream && turn.executed.some(id => id === alias || id === key))
  }
}
if (included('opencode-instance')) {
  const { alias, clients: { opencode }, passed } = report('opencode-instance')
  assert(passed && !opencode.offeredBeforeLoad)
  assert.equal(opencode.version, runs[0].clients.opencode.version)
  assert.equal(opencode.restartOffered, opencode.afterRestart.includes('lmstudio/' + alias))
  if (!opencode.accepted) assert.equal(opencode.errorCode, -32602)
  assert(runs[0].models.every(id => opencode.afterRestart.includes('lmstudio/' + id)))
}
console.log('Verified the controls, five rounds, reverse model order, live switching, recovery, web, headless and host checks against', hash)
console.log(included('cold') ? 'Verified cold starts, named instances, removal, post-cancel reload and concurrent sessions.'
  : 'Cold starts, named instances, post-cancel reload and concurrent sessions were omitted.')
