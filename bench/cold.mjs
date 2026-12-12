import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { lms, origin, releaseTrial } from './server.mjs'

const script = fileURLToPath(new URL('real.mjs', import.meta.url))
const loaded = async () => JSON.parse(await lms('ps', '--json'))
const report = { origin, runs: {}, released: [] }

async function measure(client) {
  assert.equal((await loaded()).length, 0, 'Cold reads require an empty LM Studio load list')
  const proc = spawn(process.execPath, [script, '--first=' + client], { stdio: ['ignore', 'pipe', 'inherit'] })
  let stdout = ''
  proc.stdout.on('data', data => { stdout += data })
  const [code] = await once(proc, 'close')
  if (stdout) report.runs[client] = JSON.parse(stdout)
  assert.equal(code, 0, 'Cold read failed for ' + client)
  const run = report.runs[client]
  assert(run.passed)
  assert.deepEqual(run.loadedBefore, [])
  assert.deepEqual(run.sequence, report.runs.opencode.sequence)
  assert.deepEqual(run.artifacts, report.runs.opencode.artifacts)
  if (client === 'plugin') return
  report.released.push({ client, ...await releaseTrial(run.sequence[0], run.finished) })
}

try {
  for (const client of ['opencode', 'manual', 'plugin']) await measure(client)
  report.passed = true
} finally {
  console.log(JSON.stringify(report, null, 2))
}
