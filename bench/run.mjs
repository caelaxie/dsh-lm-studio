import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { desktopExecutable, isolatedHome } from './host.mjs'
import { lms, releaseTrial } from './server.mjs'
import { completedRounds } from './continuation.mjs'

const controlled = process.argv.includes('--controlled')
const desktop = existsSync(desktopExecutable)
const args = process.argv.slice(2).filter(arg => arg !== '--controlled')
const previous = args[0]?.startsWith('--continue-from=') && resolve(args.shift().slice('--continue-from='.length))
assert(!(previous && controlled) && args.length <= 1 && !args[0]?.startsWith('-'),
  'Usage: node bench/run.mjs [--controlled | --continue-from=prior-output] [new-output-directory]')
const output = args.length ? resolve(args[0]) : mkdtempSync(join(tmpdir(), 'lm-studio-results-'))
if (args.length) mkdirSync(output)
console.error('Writing results to', output)
const project = fileURLToPath(new URL('../', import.meta.url))
const home = isolatedHome()
const archive = 'dsh-lm-studio-0.1.0.tgz'

function run(file, ...argv) {
  console.error('Running', ...argv)
  const fd = openSync(join(output, file), 'wx')
  try {
    const env = file === 'tests.txt' ? { ...process.env, DSH_LMS_TRACE_DIR: output } : process.env
    const result = spawnSync(process.execPath, argv, { env, cwd: home.cwd, stdio: ['ignore', fd, 'inherit'] })
    if (result.error) throw result.error
    assert.equal(result.status, 0, 'Check ' + file + ' and the preceding error')
  } finally {
    closeSync(fd)
  }
}

try {
  await home.verify()
  for (const file of ['package.json', 'package-lock.json', 'README.md', 'LICENSE', 'cordis.patch.yml', 'lib', 'bench', 'test',
    'dist/' + archive, 'dist/SHA256SUMS']) {
    cpSync(join(project, file), join(home.cwd, file), { recursive: true })
  }
  await home.exec('npm', 'ci', '--ignore-scripts', '--offline', '--no-audit', '--no-fund')
  await home.exec('npm', 'pack', '--ignore-scripts', '--offline', '--pack-destination', home.root)
  assert(readFileSync(join(home.root, archive)).equals(readFileSync(join(home.cwd, 'dist', archive))),
    'Fresh npm pack differs from dist. Use the recorded source and npm version.')
  const cold = previous ? existsSync(join(previous, 'cold.json')) : !controlled && JSON.parse(await lms('ps', '--json')).length === 0
  const stopped = join(output, 'active-reasoning.json')
  if (previous) {
    const source = join(previous, 'rounds.json')
    const record = JSON.parse(readFileSync(source))
    const complete = completedRounds(record)
    const digest = readFileSync(join(home.cwd, 'dist/SHA256SUMS'), 'utf8').split(' ')[0]
    for (const trial of record.runs) assert.equal(trial.clients.plugin.archiveSHA256, digest)
    console.error('Keeping', complete.length, 'complete rounds and preserving the timed-out attempt in', stopped)
    cpSync(source, stopped)
    for (const file of cold ? ['cold.json', 'baseline.json'] : ['baseline.json']) {
      assert(JSON.parse(readFileSync(join(previous, file))).passed)
      cpSync(join(previous, file), join(output, file))
    }
  } else if (!controlled) {
    if (cold) run('cold.json', 'bench/cold.mjs')
    else console.error('Models already loaded. Skipping cold start, named instance and parallel startup checks.')
    run('baseline.json', 'bench/real.mjs', '--baseline')
  }
  run('tests.txt', '--test', '--test-reporter=spec', '--test-concurrency=1', 'test/*.test.mjs', 'bench/*.test.mjs')
  run('web-fixture.json', 'bench/web.mjs', '--screenshots=' + join(output, 'controlled'))
  if (desktop) run('desktop-fixture.json', 'bench/web.mjs', '--desktop', '--screenshots=' + join(output, 'desktop-controlled'))
  else console.error('Desktop app missing from /Applications. Skipping the Desktop host.')
  run('upstream.json', 'bench/upstream.mjs')
  if (!controlled) {
    run('rounds.json', 'bench/repeat.mjs', ...(previous ? [stopped] : []))
    run('headless.json', 'bench/headless.mjs')
    run('interruption.json', 'bench/real.mjs', '--repro-interruption')
    run('immediate.json', 'bench/real.mjs', '--repro-interruption=plugin')
    run('recovery.json', 'bench/recovery.mjs')
    run('switch.json', 'bench/switch.mjs')
    run('mirrored.json', 'bench/real.mjs', '--mirror=' + join(output, 'rounds.json'))
    run('web.json', 'bench/web.mjs', '--real', '--screenshots=' + join(output, 'screenshots'))
    if (desktop) run('desktop.json', 'bench/web.mjs', '--desktop', '--real', '--screenshots=' + join(output, 'desktop'))
    run('efforts.json', 'bench/efforts.mjs', join(output, 'rounds.json'))
    run('resume.json', 'bench/real.mjs', '--resume')
    if (cold) {
      const resumed = JSON.parse(readFileSync(join(output, 'resume.json')))
      await releaseTrial(resumed.sequence.at(-1), resumed.finished)
      run('opencode-instance.json', 'bench/discovery.mjs', '--opencode-only')
      run('discovery.json', 'bench/discovery.mjs')
      run('reserved.json', 'bench/discovery.mjs', '--reserved')
      run('reload.json', 'bench/real.mjs', '--reload')
      run('parallel.json', 'bench/parallel.mjs')
      const parallel = JSON.parse(readFileSync(join(output, 'parallel.json')))
      await releaseTrial(parallel.model, parallel.finished)
    }
  }
  run('verified.txt', 'bench/check.mjs', ...(controlled ? ['--controlled'] : []), output)
  console.log('Passed. Results in', output)
} finally {
  home.dispose()
}
