import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { acp, selection } from './acp.mjs'
import { isolatedHome } from './host.mjs'
import { catalog, lms, observeServer, origin, until } from './server.mjs'

const models = await catalog()
const loaded = async () => JSON.parse(await lms('ps', '--json'))
assert.equal((await loaded()).length, 0, 'This probe requires no loaded models')
const model = models.filter(m => m.capabilities?.trained_for_tool_use).map(m => m.key).sort()[0]
assert(model)
const report = { origin, model, started: new Date().toISOString(), batches: [] }
const observer = await observeServer({ fingerprint: true })
const home = isolatedHome()
let client

async function batch() {
  const sessions = [await client.open(), await client.open()]
  for (const session of sessions) assert.equal(selection(session).current, JSON.stringify(['lmstudio', model]))
  const marker = 'Pair-' + randomBytes(4).toString('hex')
  const answers = sessions.map(() => randomBytes(4).toString('hex').toUpperCase())
  const row = { loadedBefore: (await loaded()).map(m => m.identifier), answers }
  report.batches.push(row)
  observer.begin(marker, answers[0])
  const replies = await Promise.allSettled(sessions.map(({ sessionId }, i) => client.prompt(sessionId,
    marker + '. Reply exactly ' + answers[i] + '. Use no tools or formatting.')))
  row.outputs = replies.map(reply => reply.status === 'fulfilled' ? reply.value : { error: reply.reason.message })
  const failed = replies.some(r => r.status === 'rejected')
  if (!failed) await until(() => observer.running.length >= 2, 'Missing executions')
  row.requests = [...observer.requests]
  row.executed = [...observer.running]
  if (failed) throw Error('A concurrent session failed')
  assert.equal(row.executed.length, 2)
  assert(row.executed.every(id => id === model))
  for (const [i, output] of row.outputs.entries()) {
    assert.equal(output.stop, 'end_turn')
    assert.equal(output.text, answers[i])
    assert(output.chunks && !output.tools.length)
    const attempts = row.requests.filter(r => r.userContainsProof === (i === 0))
    assert(attempts.length > 0 && attempts.length <= 3)
    assert(attempts.every(r => r.model === model && r.stream && r.tools > 0 && !r.calls.length && !r.results.length))
  }
  row.extraAttempts = row.requests.length - 2
}

try {
  await home.verify()
  report.archiveSHA256 = await home.install('acp')
  client = acp(home, 'dsh', 'acp')
  await client.initialize()
  await batch()
  await batch()
  assert.deepEqual(report.batches[0].loadedBefore, [])
  assert.deepEqual(report.batches[1].loadedBefore, [model])
  assert.equal(report.batches[0].extraAttempts, 0)
  assert.equal(report.batches[1].extraAttempts, 0)
  report.passed = true
} finally {
  report.finished = new Date().toISOString()
  observer.stop()
  await client?.close()
  home.dispose()
  console.log(JSON.stringify(report, null, 2))
}
