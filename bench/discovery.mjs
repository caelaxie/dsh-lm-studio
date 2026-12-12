import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomBytes } from 'node:crypto'
import { acp, selection } from './acp.mjs'
import { isolatedHome } from './host.mjs'
import { catalog, lms, observeServer, origin, until } from './server.mjs'

const command = promisify(execFile)
const reproduce = process.argv.includes('--opencode-only')
const reserved = process.argv.includes('--reserved')
assert(process.argv.length === 2 || process.argv.length === 3 && (reproduce || reserved),
  'Usage: node bench/discovery.mjs [--opencode-only|--reserved]')
const loaded = async () => JSON.parse(await lms('ps', '--json'))
const available = await catalog()
const models = available.filter(m => m.capabilities?.trained_for_tool_use && m.max_context_length >= 32768)
const key = models.map(m => m.key).sort()[0]
assert(key && !key.startsWith('-'), 'A tool-capable chat model with at least 32K context is required')
assert.equal((await loaded()).length, 0, 'This check requires an empty LM Studio load list. It never unloads existing instances.')
const alias = reserved ? '@lmstudio/auto' : 'dsh-test-' + randomBytes(6).toString('hex')
const selector = reserved ? '@lmstudio/id/' + alias : alias
assert(!available.some(m => m.key === alias || m.key === selector), 'Test name conflicts with a downloaded model')
const report = { origin, key, alias, clients: {}, changes: [] }
const clients = []
const server = reproduce ? undefined : await observeServer()
const ps = async () => (await loaded()).find(m => m.identifier === alias && m.modelKey === key)

async function load(context) {
  assert.equal((await loaded()).length, 0)
  await command('lms', ['load', key, '--identifier', alias, '--context-length', String(context),
    '--ttl', '300', '--yes'], { timeout: 600_000 })
  const item = await ps()
  assert.equal(item?.contextLength, context)
  const entry = (await catalog()).find(m => m.key === key)
  assert.equal(entry.loaded_instances.find(i => i.id === alias)?.config.context_length, context)
  report.changes.push({ loaded: true, context })
  console.error('Loaded test instance', alias, context)
}

async function unload() {
  if (!await ps()) return
  await until(async () => {
    const item = await ps()
    return !item || item.status === 'idle' && !item.queued
  }, 'Test instance still in use. Leaving it to expire.', 60_000, 500)
  if (await ps()) await command('lms', ['unload', alias], { timeout: 120_000 })
  assert(!await ps())
  report.changes.push({ loaded: false })
  console.error('Released test instance', alias)
}

async function start(label) {
  const home = isolatedHome()
  const plugin = label === 'plugin'
  const row = report.clients[label] = {}
  const entry = { home, row }
  clients.push(entry)
  await home.verify()
  const binary = plugin ? 'dsh' : 'opencode'
  row.version = (await home.exec(binary, '--version')).stdout.trim()
  if (plugin) row.archiveSHA256 = await home.install('acp')
  const client = entry.client = acp(home, binary, 'acp')
  await client.initialize()
  const initial = await client.open()
  const id = entry.id = initial.sessionId
  const value = entry.value = plugin ? JSON.stringify(['lmstudio', selector]) : 'lmstudio/' + alias
  if (reserved) row.selector = selector
  row.offeredBeforeLoad = selection(initial).options.includes(value)
  assert.equal(row.offeredBeforeLoad, false)
  entry.option = session => {
    const last = client.updates.findLast(p => p.sessionId === session && p.update.sessionUpdate === 'config_option_update')
    if (!last) return
    const models = last.update.configOptions.find(o => o.id === 'model')
    return models?.options.flatMap(item => item.options ?? [item]).find(o => o.value === value)
  }
  entry.select = async () => {
    try {
      const result = await client.select(id, value)
      assert.equal(selection(result).current, value)
      row.accepted = true
    } catch (error) {
      if (plugin || !error.rpc) throw error
      row.accepted = false
      row.errorCode = error.rpc.code
    }
  }
  return entry
}

async function prompt({ client, id }, previous) {
  const marker = 'Instance-' + randomBytes(5).toString('hex')
  const expected = previous?.answer ?? randomBytes(4).toString('hex').toUpperCase()
  server.begin(marker, expected)
  const instruction = previous
    ? 'All prior tasks have ended. Repeat your first eight-character answer exactly. No formatting or tools.'
    : 'Reply with exactly ' + expected + ' and nothing else. Use no tools.'
  const result = await client.prompt(id, marker + '. ' + instruction)
  assert.equal(result.stop, 'end_turn')
  assert.equal(result.text, expected)
  assert.equal(result.tools.length, 0)
  await until(() => server.requests.some(r => r.tools && r.model === alias && r.stream) &&
    server.running.some(m => m === alias || m === key), 'Missing alias execution')
  const requests = server.requests.filter(r => r.tools)
  assert.equal(requests.length, 1)
  if (previous) assert(requests[0].previousAnswer)
  const active = await loaded()
  assert.deepEqual(active.map(item => item.identifier), [alias])
  return { answer: result.text, chunks: result.chunks, requests, executed: [...server.running] }
}

async function checkOpenCode(open) {
  open.row.passive = Boolean(open.option(open.id))
  await open.select()
  open.row.newSession = selection(await open.client.open()).options.includes(open.value)
}

async function restartProbe(open) {
  await load(32768)
  await checkOpenCode(open)
  await open.client.close()
  open.client = acp(open.home, 'opencode', 'acp')
  await open.client.initialize()
  const session = await open.client.open()
  open.row.afterRestart = selection(session).options.filter(id => id.startsWith('lmstudio/'))
  open.row.restartOffered = open.row.afterRestart.includes(open.value)
  if (open.row.restartOffered) assert.equal(selection(await open.client.select(session.sessionId, open.value)).current, open.value)
  await unload()
}

async function compare(open) {
  const plugin = await start('plugin')
  const watcher = (await plugin.client.open()).sessionId
  await load(32768)
  const updated = context => until(() => plugin.option(watcher)?.description?.includes(context + ' tokens') &&
    plugin.option(plugin.id)?.description?.includes(context + ' tokens'), 'No live instance update', 20_000)
  await updated(32768)
  plugin.row.passive = true
  await plugin.select()
  plugin.row.first = await prompt(plugin)
  if (open) {
    await checkOpenCode(open)
    if (open.row.accepted) open.row.first = await prompt(open)
  }
  await unload()
  await until(() => !plugin.option(watcher), 'Removed instance is still offered', 20_000)
  await assert.rejects(plugin.client.select(watcher, plugin.value), e => e.rpc?.code === -32602)
  const marker = 'Removed-' + randomBytes(5).toString('hex')
  server.begin(marker, marker)
  await assert.rejects(plugin.client.prompt(plugin.id, marker + '. Reply exactly OK.'), /no longer lists/)
  assert.equal(server.requests.length, 0)
  assert.equal((await loaded()).length, 0)
  plugin.row.removalBlocked = true
  await load(16384)
  await updated(16384)
  plugin.row.restored = await prompt(plugin, plugin.row.first)
  await unload()
}

try {
  const open = reserved ? undefined : await start('opencode')
  if (reproduce) await restartProbe(open)
  else await compare(open)
  assert.equal((await loaded()).length, 0)
  report.passed = true
} finally {
  server?.stop()
  for (const { client, home } of clients) {
    await client?.close()
    home.dispose()
  }
  await unload()
  console.log(JSON.stringify(report, null, 2))
}
