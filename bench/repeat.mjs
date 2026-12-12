import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { completedRounds } from './continuation.mjs'

const script = fileURLToPath(new URL('real.mjs', import.meta.url))
const previous = process.argv[2]
const runs = previous ? completedRounds(JSON.parse(readFileSync(previous, 'utf8'))) : []
const report = { runs }
if (previous) report.resumedAfter = runs.length
const clients = ['opencode', 'manual', 'plugin']

function identity(run) {
  const { origin, models, artifacts, sequence, node, platform, lms } = run
  const versions = Object.fromEntries(Object.entries(run.clients).map(([id, row]) => [id, row.version]))
  return { origin, models, artifacts, sequence, node, platform, lms, versions, archiveSHA256: run.clients.plugin.archiveSHA256 }
}

function summary(id) {
  const rows = runs.map(run => run.clients[id])
  const chunks = rows.map(row => row.turns.find(turn => turn.stage === 'recover').chunks).sort((a, b) => a - b)
  return {
    correctSessions: rows.length,
    localByDefault: rows.filter(row => row.localDefault).length,
    displayedBeforeCancellation: runs.filter(run => run.differential.liveBeforeCancel[id]).length,
    recoveryChunks: { min: chunks[0], median: chunks[Math.floor(chunks.length / 2)], max: chunks.at(-1) },
  }
}

try {
  for (let index = runs.length; index < 5; index++) {
    const order = index % 2 === 0 ? [] : ['--reverse']
    console.error('Round', index + 1, 'of 5')
    const processUnderTest = spawn(process.execPath, [script, ...order], { stdio: ['ignore', 'pipe', 'inherit'] })
    let stdout = ''
    processUnderTest.stdout.on('data', bytes => { stdout += bytes })
    const [code] = await once(processUnderTest, 'close')
    if (stdout) runs.push(JSON.parse(stdout))
    assert.equal(code, 0, 'A round failed. See the partial report.')
    assert.equal(runs.length, index + 1)
    const current = runs.at(-1)
    assert(current.passed && current.differential.sameOutcomes)
    assert.deepEqual(identity(current), identity(runs[0]), 'The clients, server, models or plugin changed between rounds')
  }
  report.summary = Object.fromEntries(clients.map(id => [id, summary(id)]))
  report.passed = true
} finally {
  console.log(JSON.stringify(report, null, 2))
}
