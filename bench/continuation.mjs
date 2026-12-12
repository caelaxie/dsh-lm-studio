import assert from 'node:assert/strict'

export function completedRounds(record) {
  assert(!record.passed && !record.summary && record.resumedAfter === undefined)
  assert(record.runs.length > 0 && record.runs.length <= 5)
  const complete = record.runs.slice(0, -1)
  for (const run of complete) assert(run.passed && run.differential.sameOutcomes)
  const last = record.runs.at(-1)
  assert(!last.passed && !last.finished)
  const failures = Object.values(last.clients).filter(c => c.interruptionFailure)
  assert.equal(failures.length, 1, 'Only an active reasoning timeout can be continued')
  const { elapsedMs, visible, thoughts, idleMs } = failures[0].interruptionFailure
  assert(visible === 0 && thoughts > 0 && idleMs >= 0 && idleMs < 45_000 && elapsedMs >= 885_000,
    'Refusing to resume after an idle stream or a different failure')
  return complete
}
