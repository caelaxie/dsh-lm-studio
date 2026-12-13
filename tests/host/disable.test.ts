import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isolatedHome } from './host.ts'
import { fixture, first } from './fixture.ts'

interface Controller {
  create(options: object): Promise<{ sessionId: string }>
  modelCatalog(): Promise<{ groups: { id: string, models: { id: string }[] }[] }>
  selectModel(request: { sessionId: string, provider: string, model: string }): Promise<{ selected: { provider: string, model: string } }>
}
interface Context {
  get(name: 'loader'): { await(): Promise<void> }
  get(name: 'pluginManager'): {
    listPlugins(): Promise<{ entryId: string, patchId?: string }[]>
    setPluginEnabled(id: string, enabled: boolean): Promise<unknown>
    setBundleEnabled(name: string, enabled: boolean): Promise<unknown>
  }
  get(name: 'sessionController'): Controller | undefined
}

// Runs inside a disposable Harness web process, using the same services as the picker.
function probe(ctx: Context) {
  async function run() {
    await ctx.get('loader').await()
    const manager = ctx.get('pluginManager')
    const sessions = ctx.get('sessionController')
    if (!sessions) throw new Error('No session controller at startup')
    const existing = await sessions.create({})
    const selections: string[] = []
    for (const toggle of ['bundle', 'entry']) {
      const entry = (await manager.listPlugins()).find(row => row.patchId === 'lm-studio')
      if (!entry) throw new Error('LM Studio entry not found')
      const enable = (value: boolean) => toggle === 'bundle'
        ? manager.setBundleEnabled('@caelaxie/dsh-lm-studio', value)
        : manager.setPluginEnabled(entry.entryId, value)
      const before = await sessions.modelCatalog()
      if (!before.groups.some(group => group.id === 'lmstudio')) throw new Error('LM Studio not loaded')
      const disabled = await enable(false)
      await ctx.get('loader').await()
      const active = ctx.get('sessionController')
      if (!active) throw new Error('Disabling LM Studio stopped the session controller')
      const { groups } = await active.modelCatalog()
      if (groups.some(group => group.id === 'lmstudio')) throw new Error('LM Studio still listed after disable ' + JSON.stringify(disabled))
      const official = groups.find(group => group.id === 'deepseek-official')
      if (!official?.models.length) throw new Error('Missing official models')
      for (const { sessionId } of [existing, await active.create({})]) {
        const { selected } = await active.selectModel({ sessionId, provider: official.id, model: official.models[0].id })
        selections.push(selected.provider)
      }
      const enabled = await enable(true)
      await ctx.get('loader').await()
      const deadline = Date.now() + 10000
      while (!(await active.modelCatalog()).groups.some(group => group.id === 'lmstudio')) {
        if (Date.now() > deadline) {
          const rows = (await manager.listPlugins()).filter(row => row.patchId === 'lm-studio')
          throw new Error('LM Studio did not return ' + JSON.stringify({ enabled, rows }))
        }
        await new Promise(resolve => setTimeout(resolve, 200))
      }
      const { selected } = await active.selectModel({ sessionId: existing.sessionId, provider: 'lmstudio', model: 'local/alpha' })
      selections.push(selected.model)
    }
    return selections
  }
  setImmediate(() => run().then(
    result => { console.log('PICKER_RESULT ' + JSON.stringify(result)); process.exit(0) },
    error => { console.error(error); process.exit(1) },
  ))
}

test('disabling the bundle or entry keeps official models selectable in existing and new sessions', { timeout: 100_000 }, async t => {
  const home = isolatedHome()
  const server = await fixture()
  t.after(async () => { await server.stop(); home.dispose() })
  await home.verify()
  home.env.LM_STUDIO_PORT = server.port
  home.env.DEEPSEEK_API_KEY = 'sk-' + '0'.repeat(32)
  await home.install('web')
  const plugin = join(home.root, 'probe.js')
  const patch = join(home.root, 'probe.yml')
  writeFileSync(plugin, 'exports.apply = ' + probe.toString())
  writeFileSync(patch, JSON.stringify([{ insert: [{ id: 'picker-check', name: plugin }] }]))
  const child = home.spawn('dsh', 'web', '--patch', patch, '--no-open', '--port', '0')
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data })
  const timer = setTimeout(() => child.kill('SIGKILL'), 85_000)
  try {
    const [code] = await once(child, 'close')
    assert.equal(code, 0, output.replace(/token=[^\s]+/g, 'token=redacted'))
    const values = ['deepseek-official', 'deepseek-official', first]
    assert.deepEqual(JSON.parse(output.match(/PICKER_RESULT (\[.*\])/)?.[1] ?? 'null'), [...values, ...values])
    assert.equal(server.requests.length, 0)
  } finally {
    clearTimeout(timer)
  }
})
