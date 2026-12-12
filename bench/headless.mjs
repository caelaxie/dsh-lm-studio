import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { isolatedHome } from './host.mjs'
import { catalog, observeServer, until } from './server.mjs'

const home = isolatedHome()
let server
try {
  await home.verify()
  const archiveSHA256 = await home.install('headless')
  const local = (await catalog()).flatMap(m => [m.key, ...m.loaded_instances.map(i => i.id)])
  server = await observeServer()
  const marker = 'Headless-' + randomBytes(4).toString('hex')
  server.begin(marker, marker)
  const { stdout } = await home.exec('dsh', 'headless', '--json', marker + '. Reply exactly LOCAL-ALPHA-29. Use no tools.')
  const events = stdout.trim().split('\n').map(JSON.parse)
  const final = events.at(-1)
  assert.equal(final.type, 'final')
  assert.equal(final.reason.kind, 'completed')
  assert.equal(final.text, 'LOCAL-ALPHA-29')
  const usage = events.find(e => e.type === 'status' && e.phase === 'step_end')?.usage
  assert(usage?.inputTokens > 0 && usage?.outputTokens > 0)
  await until(() => server.requests.some(r => r.tools), 'Missing local headless request')
  const calls = server.requests.filter(r => r.tools)
  assert.equal(calls.length, 1)
  const { model, stream } = calls[0]
  assert(local.includes(model) && stream)
  assert(server.running.includes(model))
  console.log(JSON.stringify({ archiveSHA256, model, stream, answer: final.text, usage, passed: true }, null, 2))
} finally {
  server?.stop()
  home.dispose()
}
