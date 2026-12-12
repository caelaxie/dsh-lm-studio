import test from 'node:test'
import assert from 'node:assert/strict'
import { interruptionTimeoutMs, promptTimeoutMs, watchOutput } from './acp.mjs'
import { completedRounds } from './continuation.mjs'

test('active reasoning past five minutes is distinct from visible text and an idle prompt', () => {
  const updates = []
  const emit = (sessionId, sessionUpdate, text = 'a') =>
    updates.push({ sessionId, update: { sessionUpdate, content: { text } } })
  emit('a', 'agent_message_chunk')
  const output = watchOutput(updates, 'a')
  const start = 60_000
  assert.deepEqual(output(start, start), { visible: 0, thoughts: 0, idleMs: 0 })
  for (let i = 1; i <= 8; i++) {
    emit('a', 'agent_thought_chunk')
    const now = start + 40_000 * i
    assert.deepEqual(output(start, now), { visible: 0, thoughts: i, idleMs: 0 })
    assert.equal(output(start, now + 39_999).idleMs, 39_999)
  }
  const later = start + 320_000 + 45_000
  assert(later < promptTimeoutMs - 15_000)
  emit('b', 'agent_message_chunk')
  emit('a', 'agent_message_chunk', '')
  emit('a', 'user_message_chunk')
  assert.deepEqual(output(start, later), { visible: 0, thoughts: 8, idleMs: 45_000 })
  emit('a', 'agent_message_chunk')
  assert.deepEqual(output(start, later + 1), { visible: 1, thoughts: 8, idleMs: 0 })
  assert.deepEqual(output(start, later + 2), { visible: 1, thoughts: 8, idleMs: 1 })
})

test('active reasoning can outlive a normal prompt while idle time is measured independently', () => {
  const now = promptTimeoutMs + 5000
  const updates = []
  const output = watchOutput(updates, 'a')
  updates.push({ sessionId: 'a', update: { sessionUpdate: 'agent_thought_chunk', content: { text: 'a' } } })
  assert(now + 45_000 < interruptionTimeoutMs - 15_000)
  assert.deepEqual(output(0, now), { visible: 0, thoughts: 1, idleMs: 0 })
  assert.equal(output(0, now + 45_000).idleMs, 45_000)
})

test('only completed rounds preceding a live reasoning timeout can be retained', () => {
  const first = { passed: true, differential: { sameOutcomes: true } }
  const failure = { visible: 0, thoughts: 1697, idleMs: 0, elapsedMs: 885_006 }
  const record = { runs: [first, { clients: { plugin: { interruptionFailure: failure } } }] }
  assert.deepEqual(completedRounds(record), [first])
  assert.equal(record.runs.length, 2)
  for (const patch of [{ visible: 1 }, { thoughts: 0 }, { idleMs: 45_000 }, { elapsedMs: 100 }]) {
    const edited = structuredClone(record)
    Object.assign(edited.runs[1].clients.plugin.interruptionFailure, patch)
    assert.throws(() => completedRounds(edited))
  }
  assert.throws(() => completedRounds({ ...record, resumedAfter: 1 }))
  assert.throws(() => completedRounds({ runs: [first, { clients: { manual: {} } }] }))
})
