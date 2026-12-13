import { setTimeout as delay } from 'node:timers/promises'
import type { TestContext } from 'node:test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { acp, selection } from './acp.ts'
import { isolatedHome } from './host.ts'
import { fixture, first, model, second, value } from './fixture.ts'

const source = fileURLToPath(new URL('../../', import.meta.url))

async function profile(t: TestContext) {
  const home = isolatedHome()
  const server = await fixture()
  let client: ReturnType<typeof acp> | undefined
  let existing: Awaited<ReturnType<typeof fixture>> | undefined
  t.after(async () => {
    try {
      await client?.close()
    } finally {
      await Promise.all([server.stop(), existing?.stop()])
      home.dispose()
    }
  })
  await home.verify()
  home.env.LM_STUDIO_PORT = server.port
  return {
    home, server,
    existingServer: async () => (existing = await fixture()),
    connect: (patch: string) => (client = acp(home, 'dsh', 'acp', '--patch', patch)),
  }
}

test('headless waits for slow initial discovery before routing the first prompt', async t => {
  const { home, server } = await profile(t)
  server.beforeCatalog = async () => {
    if (server.gets === 1) await delay(1000)
  }
  await home.install('headless')
  const { stdout } = await home.exec('dsh', 'headless', '--json', 'local only')
  assert.equal(JSON.parse(stdout.trim().split('\n').at(-1)!).text, 'OK ' + first)
  assert.deepEqual(server.requests.filter(r => r.payload.tools).map(r => r.payload.model), [first])
})

test('offline directory install, reinstall, headless continuation and removal use one isolated profile', async t => {
  const { home, server } = await profile(t)
  const manage = (...args: string[]) => home.exec('dsh', 'plugin', '--profile', 'headless', ...args)
  const run = async (...args: string[]) => {
    const result = await home.exec('dsh', 'headless', '--json', ...args)
    return result.stdout.trim().split('\n').map(line => JSON.parse(line))
  }
  await manage('add', '--offline', source)
  const events = await run('first prompt')
  assert.equal(events.at(-1).text, 'OK ' + first)
  assert.equal(events.filter(e => e.type === 'text').map(e => e.text).join(''), 'OK ' + first)
  assert.deepEqual(events.find(e => e.usage)?.usage, { inputTokens: 11, outputTokens: 7, totalTokens: 18 })
  await manage('add', '--offline', source)
  const id = events.at(-1).sessionId
  const continued = await run('--session-id', id, 'second prompt')
  assert.equal(continued.at(-1).sessionId, id)
  assert.equal(continued.at(-1).text, 'OK ' + first)
  const turns = server.requests.filter(r => r.payload.tools)
  assert.equal(turns.length, 2)
  const count = server.requests.length
  for (const { payload } of server.requests) {
    assert.equal(payload.model, first)
    if (!payload.tools) assert.match(String(payload.messages[0].content), /title/i)
  }
  assert(turns.at(-1)!.payload.messages.some(m => m.role === 'assistant' && m.content === 'OK ' + first))
  await manage('remove', '@caelaxie/dsh-lm-studio')
  await assert.rejects(run('after removal'), error => error instanceof Error && 'stdout' in error && /DEEPSEEK_API_KEY/.test(String(error.stdout)))
  assert.equal(server.requests.length, count)
})

test('headless adoption uses the new process default and retains history in both stock and plugin runs', async t => {
  async function run(plugin: boolean) {
    const { home, server } = await profile(t)
    if (plugin) await home.install('headless')
    home.env.CONTROL_KEY = 'unused'
    const patch = join(home.root, 'default.yml')
    async function invoke(current: string, id?: string) {
      server.models = [first, second].map(key => model(key, key === current))
      const args = ['dsh', 'headless']
      if (!plugin) {
        const route = {
          api: 'openai-completions', baseURL: 'http://127.0.0.1:' + server.port + '/v1', apiKeyEnv: 'CONTROL_KEY',
          models: [first, second].map(key => ({ id: key, name: key, contextWindow: 131072, maxTokens: 1024 })),
        }
        writeFileSync(patch, JSON.stringify([
          { id: 'llm-pi-ai', config: { providers: { lmstudio: route } } },
          { id: 'agent-default-model', config: { provider: 'lmstudio', model: current } },
        ]))
        args.push('--patch', patch)
      }
      args.push('--json')
      if (id) args.push('--session-id', id)
      const { stdout } = await home.exec(...args, id ? 'continue' : 'begin')
      const final = JSON.parse(stdout.trim().split('\n').at(-1)!)
      assert.equal(final.text, 'OK ' + current)
      return final.sessionId
    }
    const id = await invoke(first)
    assert.equal(await invoke(second, id), id)
    const turns = server.requests.map(r => r.payload).filter(p => p.tools)
    assert(turns.at(-1)!.messages.some(m => m.role === 'assistant' && m.content === 'OK ' + first))
    return turns.map(p => p.model)
  }
  const reference = await run(false)
  assert.deepEqual(reference, [first, second])
  assert.deepEqual(await run(true), reference)
})

test('an existing pi-ai route named lmstudio stays selectable and keeps its own credentials', async t => {
  const { home, server, existingServer, connect } = await profile(t)
  const existing = await existingServer()
  const patch = join(home.root, 'existing.yml')
  const route = {
    api: 'openai-completions', baseURL: 'http://127.0.0.1:' + existing.port + '/v1', apiKeyEnv: 'EXISTING_KEY',
    models: [{ id: 'previous', name: 'Previous', contextWindow: 131072, maxTokens: 1024 }],
  }
  const raw = JSON.stringify([{ id: 'llm-pi-ai', config: { providers: { lmstudio: route } } }])
  writeFileSync(patch, raw)
  home.env.EXISTING_KEY = 'existing'
  await home.install('acp')
  const client = connect(patch)
  await client.initialize()
  const opened = await client.open()
  const id = opened.sessionId
  const installed = JSON.stringify(['lmstudio-local', first])
  assert.equal(selection(opened).current, installed)
  assert(selection(opened).options.includes(value('previous')))
  assert.equal((await client.prompt(id, 'native')).chunks, 2)
  await client.select(id, value('previous'))
  assert.equal((await client.prompt(id, 'previous')).text, 'OK previous')
  await client.select(id, installed)
  assert.equal((await client.prompt(id, 'native again')).text, 'OK ' + first)
  assert.deepEqual(server.requests.map(r => r.headers.authorization), [undefined, undefined])
  assert.deepEqual(existing.requests.map(r => r.headers.authorization), ['Bearer existing'])
  assert.equal(readFileSync(patch, 'utf8'), raw)
})

test('a user-selected provider stays the default and local authorization stays on loopback', async t => {
  const { home, server, existingServer, connect } = await profile(t)
  const existing = await existingServer()
  const patch = join(home.root, 'user.yml')
  const route = {
    api: 'openai-completions', baseURL: 'http://127.0.0.1:' + existing.port + '/v1', apiKeyEnv: 'USER_KEY',
    models: [{ id: 'chosen', name: 'Chosen', contextWindow: 131072, maxTokens: 1024 }],
  }
  writeFileSync(patch, JSON.stringify([
    { id: 'llm-pi-ai', config: { providers: { preferred: route } } },
    { id: 'acp', config: { provider: 'preferred', model: 'chosen' } },
  ]))
  home.env.USER_KEY = 'user-only'
  home.env.LM_API_TOKEN = 'local-only'
  home.env.OPENAI_API_KEY = 'unrelated'
  await home.install('acp')
  const client = connect(patch)
  await client.initialize()
  const session = await client.open()
  assert.equal(selection(session).current, JSON.stringify(['preferred', 'chosen']))
  const current = await client.prompt(session.sessionId, 'stay on explicit choice')
  assert.equal(current.text, 'OK chosen')
  assert.equal(current.chunks, 1)
  assert.equal(server.requests.length, 0)
  await client.select(session.sessionId, value(first))
  const local = await client.prompt(session.sessionId, 'start LM Studio')
  assert.equal(local.text, 'OK ' + first)
  assert.equal(local.chunks, 2)
  assert.deepEqual(server.requests.map(r => r.headers.authorization), ['Bearer local-only'])
  assert.deepEqual(existing.requests.map(r => r.headers.authorization), ['Bearer user-only'])
})
