import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const controlled = process.argv.includes('--controlled')
const source = fileURLToPath(new URL('../docs/results/', import.meta.url))
const check = fileURLToPath(new URL('check.mjs', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'dsh-lms-evidence-'))
const run = () => spawnSync(process.execPath, [check, ...(controlled ? ['--controlled'] : []), dir], { encoding: 'utf8' })

function reject(file, label, edit) {
  const path = join(dir, file + '.json')
  const original = readFileSync(path)
  const data = JSON.parse(original)
  edit(data)
  writeFileSync(path, JSON.stringify(data))
  const result = run()
  writeFileSync(path, original)
  assert.equal(result.status, 1, 'Verifier accepted ' + label)
  assert.match(result.stderr, /AssertionError/)
  console.log('Rejected', label)
}

try {
  for (const name of readdirSync(source)) {
    if (name === 'tests.txt' || name === 'installed.tar.gz' || name.endsWith('.json')) copyFileSync(join(source, name), join(dir, name))
  }
  const original = run()
  assert.equal(original.status, 0, original.stderr)
  reject('traces', 'missing action', t => t.runs[0].steps.pop())
  reject('traces', 'duplicate tool', t => { t.runs[1].steps.find(s => s.action === 'tool').plugin.result.completed++ })
  reject('traces', 'both adapters on the wrong model', t => {
    const row = t.runs[2].steps.find(s => s.action === 'prompt')
    for (const client of [row.control, row.plugin]) client.requests[0] = 'wrong'
  })
  reject('traces', 'different archive', t => { t.archiveSHA256 = 'other' })
  reject('web-fixture', 'dispatch during outage', t => { t.outage.completions++ })
  reject('desktop-fixture', 'buffered Desktop reply', t => { t.beforeRelease = false })
  if (!controlled) {
    reject('rounds', 'answer disclosed in the user prompt', t => { t.runs[3].clients.plugin.turns[0].requests[0].userContainsProof = true })
    reject('rounds', 'lost tool ID on switch', t => { t.runs[4].clients.plugin.turns[1].requests[0].results = [] })
    reject('rounds', 'absent network isolation', t => { t.runs[3].clients.opencode.egress = 'allowed' })
    reject('rounds', 'buffered plugin answer', t => { t.runs[2].clients.plugin.turns[2].chunksBeforeCancel = 0 })
    reject('rounds', 'early cancellation without visible output', t => {
      const turn = t.runs[3].clients.manual.turns[2]
      turn.chunksBeforeCancel = 0
      turn.idleMs = 44_999
    })
    reject('rounds', 'unfinished server cancellation', t => { t.runs[4].clients.manual.turns[2].idle.status = 'generating' })
    reject('rounds', 'server crash on cancellation', t => { t.runs[3].clients.plugin.turns[2].crashes.push('terminated channel') })
    reject('rounds', 'stale summary', t => { t.summary.plugin.correctSessions++ })
    reject('rounds', 'different cancellation prompts', t => { t.runs[3].interruptionPrompt = 'Stop' })
    reject('active-reasoning', 'changed retained round', t => { t.runs[0].fileValue = '00000000' })
    reject('active-reasoning', 'excluded idle stream', t => { t.runs.at(-1).clients.plugin.interruptionFailure.idleMs = 60_000 })
    reject('efforts', 'tool activity during the reasoning check', t => { t.models[0].turns[0].toolEvents++ })
    reject('stock-count', 'unreported control failure', t => { t.runs[1].clients.manual.turns[3].text = 'RECOVERED-42' })
    reject('recovery', 'retry with a changed result ID', t => { t.stages[2].results[1] = 'different' })
    reject('mirrored', 'missing reverse switch', t => { t.sequence[1] = t.sequence[0] })
    reject('discovery', 'silent retargeting after removal', t => { t.clients.plugin.removalBlocked = false })
    reject('reserved', 'leaked picker identifier', t => { t.clients.plugin.first.requests[0].model = t.clients.plugin.selector })
    reject('reload', 'warm model during cold recovery', t => { t.loadedBeforeRecall.push(t.sequence[0]) })
    reject('parallel', 'misrouted concurrent session', t => { t.batches[0].requests[0].model = 'wrong' })
  }
  assert.equal(run().status, 0)
  console.log('Unchanged evidence passed before and after the mutations.')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
