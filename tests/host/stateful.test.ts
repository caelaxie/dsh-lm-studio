import type { TestContext } from 'node:test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { acp, selection, invalidOption } from './acp.ts'
import { isolatedHome } from './host.ts'
import { fixture, first, second, value, model, sse, until } from './fixture.ts'

async function setup(t: TestContext, offline = false) {
  const server = await fixture()
  const home = isolatedHome()
  const clients: ReturnType<typeof acp>[] = []
  t.after(async () => {
    for (const client of clients) await client.close()
    await server.stop()
    home.dispose()
  })
  await home.verify()
  if (offline) await server.stop()
  home.env.LM_STUDIO_PORT = server.port
  home.env.OPENAI_API_KEY = 'not-for-lm-studio'
  await home.install('acp')
  const client = acp(home, 'dsh', 'acp')
  clients.push(client)
  const hello = await client.initialize()
  const opened = await client.open()
  const id = opened.sessionId
  async function restart() {
    await client.close()
    const next = acp(home, 'dsh', 'acp')
    clients.push(next)
    await next.initialize()
    return next
  }
  return { home, server, client, id, hello, restart, initial: selection(opened), prompt: (text: string) => client.prompt(id, text) }
}

function textParts(client: ReturnType<typeof acp>, id: string, kind = 'agent_message_chunk') {
  return client.updates.filter(p => p.sessionId === id && p.update.sessionUpdate === kind)
    .map(p => p.update.content?.text)
}

test('clean install, two sessions, switch during a live reply, rejection, and resume', async t => {
  const { home, client, server, initial, id, prompt } = await setup(t)
  assert.deepEqual(initial.options.filter(id => id.startsWith('["lmstudio"')), [value(first), value(second)])
  assert.equal(initial.current, value(first))
  assert.deepEqual(initial.reasoning, ['off', 'low', 'high'])
  const peer = (await client.open()).sessionId
  const reply = server.answer
  const gate = Promise.withResolvers<void>()
  t.after(() => gate.resolve())
  server.answer = async (payload, res) => {
    if (server.requests.length > 1) return reply(payload, res)
    const stream = sse(res, payload.model)
    stream.send({ reasoning_content: 'thinking' })
    stream.send({ content: 'early' })
    await gate.promise
    stream.send({ content: ' late' })
    stream.end()
  }
  const active = prompt('start')
  await until(() => textParts(client, id).length, 'ACP waited for the entire response')
  assert.deepEqual(textParts(client, id), ['early'])
  assert.deepEqual(textParts(client, id, 'agent_thought_chunk'), ['thinking'])
  await assert.rejects(prompt('busy'))
  await client.select(id, value(second))
  await assert.rejects(client.select(id, value('not-in-catalog')), invalidOption)
  assert.equal((await client.prompt(peer, 'independent')).text, 'OK ' + first)
  gate.resolve()
  assert.deepEqual(await active, { text: 'early late', chunks: 2, tools: [], stop: 'end_turn' })
  assert.equal((await prompt('switched')).text, 'OK ' + second)
  assert.deepEqual(server.requests.map(r => r.payload.model), [first, first, second])
  for (const { headers } of server.requests) {
    assert.equal(headers.authorization, undefined)
    assert.match(headers['user-agent'] ?? '', /^deepseek-harness\//)
  }
  const last = server.requests.at(-1)!.payload
  assert(last.messages.some(m => m.role === 'assistant' && m.content === 'early late'))
  assert(!JSON.stringify(last.messages).includes('thinking"'))
  await client.call('session/close', { sessionId: id })
  const resumed = await client.call('session/resume', { sessionId: id, cwd: home.cwd, mcpServers: [] })
  assert.equal(selection(resumed).current, value(second))
  assert.equal((await prompt('after resume')).text, 'OK ' + second)
})

test('one session recovers after cancellation, a broken stream, a wrong model and a temporary HTTP error', async t => {
  const { client, id, prompt, server } = await setup(t)
  const reply = server.answer
  server.answer = (payload, res) => sse(res, payload.model).send({ content: 'prefix' })
  const active = prompt('cancel')
  await until(() => textParts(client, id).includes('prefix'), 'No prefix received')
  client.cancel(id)
  assert.equal((await active).stop, 'cancelled')
  assert.deepEqual(textParts(client, id), ['prefix'])

  server.answer = (payload, res) => {
    sse(res, payload.model).send({ content: 'broken' })
    res.end()
  }
  await assert.rejects(prompt('truncated'), /DONE|closed|interrupted/i)
  assert.equal(server.requests.length, 2)
  server.answer = (payload, res) => {
    const stream = sse(res, second)
    stream.send({ content: 'not my answer' })
    stream.end()
  }
  await assert.rejects(prompt('wrong model'), /response model/i)
  assert.deepEqual(textParts(client, id), ['prefix', 'broken'])
  let attempts = 0
  server.answer = (payload, res) => {
    if (++attempts === 1) return res.writeHead(503).end('busy')
    reply(payload, res)
  }
  assert.equal((await prompt('retry')).text, 'OK ' + first)
  assert.equal(attempts, 2)
  assert.equal(server.requests.length, 5)
})

test('a fragmented tool executes once, and a truncated tool never executes', async t => {
  const { server, home, prompt, id, client } = await setup(t)
  writeFileSync(join(home.cwd, 'proof.txt'), 'tool secret')
  const reply = server.answer
  server.answer = (payload, res) => {
    if (payload.messages.at(-1)?.role === 'tool') return reply(payload, res)
    const stream = sse(res, payload.model)
    stream.send({ tool_calls: [{ index: 0, id: 'call-123', type: 'function', function: { name: 'read', arguments: '{"file_' } }] })
    stream.send({ tool_calls: [{ index: 0, function: { arguments: 'path":"proof.txt"}' } }] })
    stream.end('tool_calls')
  }
  const result = await prompt('use tool')
  assert.equal(result.tools.filter(t => t.sessionUpdate === 'tool_call').length, 1)
  assert.equal(result.tools.filter(t => t.status === 'completed').length, 1)
  assert.equal(result.text, 'OK ' + first)
  assert.equal(server.requests.length, 2)
  const messages = server.requests.at(-1)!.payload.messages
  const assistant = messages.at(-2)
  const tool = messages.at(-1)
  assert(assistant?.role === 'assistant' && tool?.role === 'tool')
  assert.equal(assistant.tool_calls?.[0].id, 'call-123')
  assert.equal(tool.tool_call_id, 'call-123')
  assert.match(tool.content, /tool secret/)
  server.answer = (payload, res) => {
    const stream = sse(res, payload.model)
    stream.send({ tool_calls: [{ index: 0, id: 'incomplete', function: { name: 'read', arguments: '{"file_path":"proof.txt"}' } }] })
    stream.send({}, 'tool_calls')
    res.end()
  }
  await assert.rejects(prompt('broken tool'), /DONE|closed|interrupted/i)
  assert.equal(server.requests.length, 3)
  server.answer = (payload, res) => {
    const stream = sse(res, payload.model)
    stream.send({ tool_calls: [{ index: 0, id: 'too-long', function: { name: 'read', arguments: '{"file_path":"proof.txt"}' } }] })
    stream.end('length')
  }
  await assert.rejects(prompt('token limit'), /token limit/i)
  assert.equal(server.requests.length, 4)
  assert.equal(client.updates.filter(p => p.sessionId === id && p.update.sessionUpdate === 'tool_call').length, 1)
})

test('cold offline startup, live discovery, removal, empty list, and reconnect', async t => {
  const { server, client, initial, id, prompt } = await setup(t, true)
  assert.equal(initial.current, value('@lmstudio/auto'))
  await assert.rejects(prompt('offline'), /Cannot reach LM Studio/)
  await server.restart()
  assert.equal((await prompt('online')).text, 'OK ' + first)
  const update = (predicate: (options: string[]) => boolean) => until(() => {
    const latest = client.updates.findLast(p => p.sessionId === id && p.update.sessionUpdate === 'config_option_update')
    return latest && predicate(selection(latest.update).options)
  }, 'No catalog change in the running session')
  await update(options => options.includes(value(second)))
  const latest = client.updates.findLast(p => p.sessionId === id && p.update.sessionUpdate === 'config_option_update')
  assert(latest)
  assert.equal(selection(latest.update).current, value(first))
  assert.deepEqual(selection(latest.update).options.filter(id => id.startsWith('["lmstudio"')), [value(first), value(second)])
  await client.select(id, value(second))
  server.models = [model('added', true)]
  await update(options => options.includes(value('added')) && !options.includes(value(first)))
  const count = server.requests.length
  await assert.rejects(prompt('removed'), /no longer lists/)
  assert.equal(server.requests.length, count)
  assert.equal(selection(await client.open()).current, value('added'))
  await client.select(id, value('added'))
  assert.equal((await prompt('replacement')).text, 'OK added')
  server.models = []
  await assert.rejects(prompt('empty'), /Download a chat model/)
  server.models = [model('added')]
  assert.equal((await prompt('restored')).text, 'OK added')
})

test('a new session can use a replacement default without retargeting the old session', async t => {
  const { client, server, prompt } = await setup(t)
  await prompt('on original')
  server.models = [model('replacement', true)]
  const next = await client.open()
  assert.equal(selection(next).current, value('replacement'))
  await assert.rejects(prompt('still original'), /no longer lists/)
  assert.equal((await client.prompt(next.sessionId, 'new session')).text, 'OK replacement')
  assert.deepEqual(server.requests.map(request => request.payload.model), [first, 'replacement'])
})

test('an instance named like the automatic entry stays pinned through removal and reload', async t => {
  const { client, server, id, prompt } = await setup(t)
  const alias = '@lmstudio/auto'
  const another = '@lmstudio/id/' + alias
  const custom = model('custom')
  custom.loaded_instances = [alias, another].map(id => ({ id, config: { context_length: 24576 } }))
  server.models.push(custom)
  const picker = (await client.open()).configOptions.find(option => option.id === 'model')
  const options = picker?.options.find(group => group.group === 'lmstudio')?.options
  assert(options)
  const selector = (name: string) => options.find(option => option.description.startsWith(name + ' · '))!.value
  assert.notEqual(selector(alias), selector(another))
  await client.select(id, selector(another))
  assert.equal((await prompt('other instance')).text, 'OK ' + another)
  await client.select(id, selector(alias))
  assert.equal((await prompt('named instance')).text, 'OK ' + alias)
  const removed = custom.loaded_instances.shift()
  await assert.rejects(prompt('no fallback'), /no longer lists "@lmstudio\/auto"/)
  assert.deepEqual(server.requests.map(r => r.payload.model), [another, alias])
  assert(removed)
  custom.loaded_instances.push(removed)
  assert.equal((await prompt('back')).text, 'OK ' + alias)
  assert.equal(server.requests.length, 3)
})

test('new sessions opened during an outage wait for a fresh model while established sessions stay pinned', async t => {
  const { client, server, prompt } = await setup(t)
  await prompt('original')
  server.status = 503
  const stale = await client.open()
  assert.equal(selection(stale).current, value('@lmstudio/auto'))
  await assert.rejects(client.prompt(stale.sessionId, 'down'), /503/)
  server.status = 200
  server.models = []
  const empty = await client.open()
  assert.equal(selection(empty).current, value('@lmstudio/auto'))
  await assert.rejects(client.prompt(empty.sessionId, 'still waiting'), /Download a chat model/)
  server.models = [model('returned', true)]
  for (const session of [stale, empty]) {
    assert.equal((await client.prompt(session.sessionId, 'online')).text, 'OK returned')
    const latest = client.updates.findLast(p => p.sessionId === session.sessionId && p.update.sessionUpdate === 'config_option_update')
    assert(latest)
    assert.equal(selection(latest.update).current, value('returned'))
  }
  await assert.rejects(prompt('original again'), /no longer lists/)
  assert.deepEqual(server.requests.map(r => r.payload.model), [first, 'returned', 'returned'])
})

test('an instance reloaded at a shorter context uses the new summary budget and recovers from overflow', async t => {
  const { server, prompt } = await setup(t)
  await prompt('remember this project ' + 'data '.repeat(1200))
  const loaded = server.models.find(m => m.key === first)
  assert(loaded && 'loaded_instances' in loaded)
  loaded.loaded_instances[0].config.context_length = 16384
  const original = server.answer
  const before = server.requests.length
  server.answer = (payload, res) => {
    if (server.requests.length === before + 1) return res.writeHead(400).end('context length exceeded')
    if (!payload.max_tokens) return original(payload, res)
    const stream = sse(res, payload.model)
    stream.send({ content: 'compact-history' })
    stream.end()
  }
  assert.equal((await prompt('continue')).text, 'OK ' + first)
  const flow = server.requests.slice(before).map(r => r.payload)
  assert.equal(flow.length, 3)
  assert.equal(flow[1].max_tokens, 2048)
  assert(flow.every(p => p.model === first))
  assert(JSON.stringify(flow[2].messages).includes('compact-history'))
  assert(!JSON.stringify(flow[2].messages).includes('data '.repeat(100)))
})

test('the first concrete selection after an offline start survives a host process restart', async t => {
  const { server, home, id, prompt, restart } = await setup(t, true)
  await server.restart()
  assert.equal((await prompt('ready')).text, 'OK ' + first)
  server.models = [model(second, true), model(first)]
  const next = await restart()
  assert.equal(selection(await next.open()).current, value(second))
  const resumed = await next.call('session/resume', { sessionId: id, cwd: home.cwd, mcpServers: [] })
  assert.equal(selection(resumed).current, value(first))
  assert.equal((await next.prompt(id, 'resumed')).text, 'OK ' + first)
  assert(server.requests.at(-1)!.payload.messages.some(m => m.role === 'assistant' && m.content === 'OK ' + first))
})

test('passive rediscovery updates the picker without a prompt and stays quiet on unchanged polls', async t => {
  const { server, id, client } = await setup(t, true)
  const catalogs = () => client.updates.filter(p => p.sessionId === id && p.update.sessionUpdate === 'config_option_update')
  await server.restart()
  await until(() => catalogs().some(p => selection(p.update).current === value(first)), 'No automatic selection after reconnect')
  const count = catalogs().length
  const gets = server.gets
  await until(() => server.gets >= gets + 2, 'Background refresh stopped')
  assert.equal(catalogs().length, count)
  assert.equal(server.requests.length, 0)
})

test('cancelling a pending model query frees its session while another session awaits the same discovery', async t => {
  const { server, client, id, prompt } = await setup(t)
  const other = (await client.open()).sessionId
  const gate = Promise.withResolvers<void>()
  t.after(() => gate.resolve())
  const gets = server.gets
  server.beforeCatalog = () => gate.promise
  let cancelled: Awaited<ReturnType<typeof prompt>> | undefined
  const turn = prompt('blocked').then(result => { cancelled = result })
  await until(() => server.gets > gets, 'No catalog check')
  const concurrent = client.prompt(other, 'independent')
  client.cancel(id)
  try {
    await until(() => cancelled, 'Cancellation waited for the entire model query', 1200)
    assert.equal(cancelled?.stop, 'cancelled')
    assert.equal(server.gets, gets + 1)
  } finally {
    gate.resolve()
    await turn
    assert.equal((await concurrent).text, 'OK ' + first)
  }
  assert.equal(server.requests.length, 1)
  assert.equal((await prompt('again')).text, 'OK ' + first)
})

test('only one request initiates a cold load, waiters can cancel and other models stay independent', async t => {
  const { client, id, server, prompt } = await setup(t)
  const follower = (await client.open()).sessionId
  const independent = (await client.open()).sessionId
  await client.select(independent, value(second))
  server.models = [model(first), model(second, true)]
  const start = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const original = server.answer
  server.answer = async (payload, res) => {
    if (server.requests.length > 1) return original(payload, res)
    await start.promise
    const stream = sse(res, payload.model)
    stream.send({ content: 'opened' })
    await finish.promise
    stream.send({ content: ' done' })
    stream.end()
  }
  const active = prompt('first load')
  const order = () => server.requests.map(r => r.payload.model)
  try {
    await until(() => order().length === 1, 'No initial cold request')
    const gets = server.gets
    const cancelled = client.prompt(follower, 'waiting')
    await until(() => server.gets > gets, 'No second discovery')
    assert.equal((await client.prompt(independent, 'other model')).text, 'OK ' + second)
    assert.deepEqual(order(), [first, second])
    client.cancel(follower)
    assert.equal((await cancelled).stop, 'cancelled')
    const retry = client.prompt(follower, 'try again')
    assert.equal((await client.prompt(independent, 'independent again')).text, 'OK ' + second)
    assert.deepEqual(order(), [first, second, second])
    start.resolve()
    await until(() => textParts(client, id).includes('opened'), 'Initial stream blocked')
    await until(() => order().length === 4, 'Waiter blocked on the entire completion')
    assert.equal((await retry).text, 'OK ' + first)
    assert.deepEqual(order(), [first, second, second, first])
  } finally {
    start.resolve()
    finish.resolve()
    assert.equal((await active).text, 'opened done')
  }
})

test('cancelling a cold load releases the next caller without cancelling its prompt', async t => {
  const { client, id, server, prompt } = await setup(t)
  const other = (await client.open()).sessionId
  server.models = [model(first)]
  const reply = server.answer
  server.answer = (payload, res) => {
    if (server.requests.length > 1) return reply(payload, res)
  }
  const leader = prompt('start loading')
  await until(() => server.requests.length === 1, 'No initial request')
  const gets = server.gets
  const follower = client.prompt(other, 'independent load')
  await until(() => server.gets > gets, 'No second discovery')
  client.cancel(id)
  assert.equal((await leader).stop, 'cancelled')
  assert.equal((await follower).text, 'OK ' + first)
  assert.equal(server.requests.length, 2)
  assert(!JSON.stringify(server.requests[1].payload.messages).includes('start loading'))
})

test('declared reasoning levels, alias identity and chat-only models follow the active selection', async t => {
  const { server, id, client, prompt } = await setup(t)
  const effort = (value: string) => client.call('session/set_config_option', { sessionId: id, configId: 'reasoning_effort', value })
  await effort('off')
  await assert.rejects(effort('unsupported'), invalidOption)
  await prompt('no reasoning')
  assert.equal(server.requests.at(-1)!.payload.reasoning_effort, 'none')
  const extra = model('base')
  extra.loaded_instances = [{ id: 'my-instance', config: { context_length: 32768 } }]
  extra.capabilities = { trained_for_tool_use: false }
  server.models.push(extra)
  const config = selection(await client.select(id, value('my-instance')))
  assert.deepEqual(config.reasoning, [])
  assert.equal((await prompt('chat only')).text, 'OK my-instance')
  assert.equal(server.requests.at(-1)!.payload.tools, undefined)
  assert.equal(server.requests.at(-1)!.payload.reasoning_effort, undefined)
  await client.select(id, value(second))
  await prompt('tools enabled again')
  assert(server.requests.at(-1)!.payload.tools?.length)
  assert.equal(server.requests.at(-1)!.payload.reasoning_effort, 'low')
})

test('catalog errors do not leak credentials or submit cached routes, and recovery is immediate', async t => {
  const { server, client, id, prompt } = await setup(t)
  for (const status of [401, 403, 429, 500]) {
    server.status = status
    await assert.rejects(prompt('denied'), new RegExp('HTTP ' + status))
    assert.equal(server.requests.length, 0)
  }
  server.status = 200
  await client.select(id, value(second))
  assert.equal((await prompt('success')).text, 'OK ' + second)
  assert.equal(server.requests.length, 1)
})

test('a chat-only response cannot invoke an undeclared read after a model switch', async t => {
  const { server, client, home, id, prompt } = await setup(t)
  writeFileSync(join(home.cwd, 'proof.txt'), 'should-stay-in-file')
  const chat = model('chat')
  chat.capabilities.trained_for_tool_use = false
  server.models.push(chat)
  await client.select(id, value(chat.key))
  const reply = server.answer
  server.answer = (payload, res) => {
    if (server.requests.length > 1) return reply(payload, res)
    const stream = sse(res, payload.model)
    stream.send({ tool_calls: [{ index: 0, id: 'unexpected', function: { name: 'read', arguments: '{"file_path":"proof.txt"}' } }] })
    stream.end('tool_calls')
  }
  await assert.rejects(prompt('chat'), /undeclared tool/i)
  assert.equal(server.requests[0].payload.tools, undefined)
  assert.equal(server.requests.length, 1)
  assert(!client.updates.some(event => event.update.sessionUpdate === 'tool_call'))
  await client.select(id, value(first))
  assert.equal((await prompt('back to normal')).text, 'OK ' + first)
  assert.equal(server.requests.length, 2)
  assert(!JSON.stringify(server.requests[1].payload.messages).includes('should-stay-in-file'))
})

test('two interleaved reads each get one matching tool result in the next request', async t => {
  const { server, home, prompt } = await setup(t)
  for (const file of ['left', 'right']) writeFileSync(join(home.cwd, file), 'proof-' + file)
  const reply = server.answer
  server.answer = (payload, res) => {
    if (server.requests.length > 1) return reply(payload, res)
    const stream = sse(res, payload.model)
    const fragment = (index: number, fn: object, id?: string) => ({ index, id, type: 'function', function: fn })
    stream.send({ tool_calls: [
      fragment(0, { name: 'read', arguments: '{"file_' }, 'first'),
      fragment(1, { name: 'read', arguments: '{"file_path":"' }, 'second'),
    ] })
    stream.send({ tool_calls: [fragment(1, { arguments: 'right"}' })] })
    stream.send({ tool_calls: [fragment(0, { arguments: 'path":"left"}' })] })
    stream.end('tool_calls')
  }
  const result = await prompt('parallel tools')
  assert.equal(result.tools.filter(t => t.status === 'completed').length, 2)
  assert.equal(server.requests.length, 2)
  const messages = server.requests.at(-1)!.payload.messages
  const results = messages.filter(m => m.role === 'tool')
  assert.equal(results.length, 2)
  assert.match(results.find(r => r.tool_call_id === 'first')!.content, /proof-left/)
  assert.match(results.find(r => r.tool_call_id === 'second')!.content, /proof-right/)
})

test('inline ACP image reaches a vision route and is rejected after switching to text-only', async t => {
  const { client, id, server, hello, prompt } = await setup(t)
  assert(hello.agentCapabilities.promptCapabilities.image)
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const input = [{ type: 'text', text: 'look' }, { type: 'image', data, mimeType: 'image/png' }]
  const ask = () => client.call('session/prompt', { sessionId: id, prompt: input })
  assert.equal((await ask()).stopReason, 'end_turn')
  const messages = server.requests[0].payload.messages
  const image = messages.flatMap(m => Array.isArray(m.content) ? m.content : []).find(part => part.type === 'image_url')
  assert(image)
  const [format, bytes] = image.image_url.url.split(',')
  if (format === 'data:image/webp;base64') {
    assert.equal(Buffer.from(bytes, 'base64').toString('ascii', 8, 12), 'WEBP')
  } else {
    assert.equal(format, 'data:image/png;base64')
    assert.equal(Buffer.from(bytes, 'base64').toString('ascii', 1, 4), 'PNG')
  }
  assert('capabilities' in server.models[0])
  server.models[0].capabilities.vision = false
  await client.select(id, value(second))
  await assert.rejects(ask(), /image/i)
  assert.equal(server.requests.length, 1)
  assert.equal((await prompt('continue without images')).text, 'OK ' + second)
  assert(!JSON.stringify(server.requests.at(-1)!.payload).includes('data:image/'))
})

test('bounded retries stop before an authorization error or after a visible prefix', async t => {
  const { server, prompt } = await setup(t)
  const reply = server.answer
  server.answer = (_, res) => res.writeHead(503).end('unavailable')
  await assert.rejects(prompt('exhaust retries'), /503/)
  assert.equal(server.requests.length, 3)
  server.answer = (_, res) => res.writeHead(401).end('login')
  await assert.rejects(prompt('invalid key'), /401/)
  assert.equal(server.requests.length, 4)
  server.answer = (payload, res) => {
    sse(res, payload.model).send({ content: 'partial' })
    res.end('data: {"error":{"message":"busy"}}\n\n')
  }
  await assert.rejects(prompt('fail after output'), /interrupted/i)
  assert.equal(server.requests.length, 5)
  server.answer = reply
  assert.equal((await prompt('success')).text, 'OK ' + first)
})

test('immediate recovery survives a dropped connection and an engine error before the first delta', async t => {
  const { client, id, server, prompt } = await setup(t)
  const reply = server.answer
  server.answer = (payload, res) => {
    if (server.requests.length === 1) return sse(res, payload.model).send({ content: 'counting' })
    if (server.requests.length === 2) return res.destroy()
    if (server.requests.length === 3) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      return res.end('data: {"error":{"message":"engine unavailable"}}\n\n')
    }
    reply(payload, res)
  }
  const active = prompt('count')
  await until(() => textParts(client, id).includes('counting'), 'No partial output')
  client.cancel(id)
  assert.equal((await active).stop, 'cancelled')
  const result = await prompt('recover')
  assert.equal(result.stop, 'end_turn')
  assert.equal(result.text, 'OK ' + first)
  assert.equal(result.tools.length, 0)
  assert.deepEqual(textParts(client, id), ['counting', 'OK ', first])
  assert.equal(server.requests.length, 4)
  for (const retry of server.requests.slice(2)) {
    assert.deepEqual(retry.payload, server.requests[1].payload)
  }
})

test('a transient failure after a read retries the completion without re-executing the tool', async t => {
  const { server, home, prompt } = await setup(t)
  const proof = join(home.cwd, 'proof.txt')
  writeFileSync(proof, 'before retry')
  const reply = server.answer
  server.answer = (payload, res) => {
    if (server.requests.length === 1) {
      const stream = sse(res, payload.model)
      const fn = { name: 'read', arguments: '{"file_path":"proof.txt"}' }
      stream.send({ tool_calls: [{ index: 0, id: 'only-once', type: 'function', function: fn }] })
      return stream.end('tool_calls')
    }
    if (server.requests.length === 2) {
      writeFileSync(proof, 'after retry')
      return res.writeHead(429).end('busy')
    }
    reply(payload, res)
  }
  const result = await prompt('read then retry')
  assert.equal(result.text, 'OK ' + first)
  assert.equal(result.tools.filter(t => t.sessionUpdate === 'tool_call').length, 1)
  assert.equal(result.tools.filter(t => t.status === 'completed').length, 1)
  assert.equal(server.requests.length, 3)
  for (const { payload } of server.requests.slice(1)) {
    const results = payload.messages.filter(m => m.role === 'tool')
    assert.equal(results.length, 1)
    assert.equal(results[0].tool_call_id, 'only-once')
    assert.match(results[0].content, /before retry/)
    assert.doesNotMatch(results[0].content, /after retry/)
  }
})

test('a cancelled tool fragment neither executes nor leaks a call into the next model', async t => {
  const { server, home, id, prompt, client } = await setup(t)
  writeFileSync(join(home.cwd, 'proof.txt'), 'must not be read')
  const reply = server.answer
  server.answer = (payload, res) => {
    const stream = sse(res, payload.model)
    const fn = { name: 'read', arguments: '{"file_path":"proof.txt"}' }
    stream.send({ tool_calls: [{ index: 0, id: 'abandoned', type: 'function', function: fn }] })
    stream.send({ content: 'hold' })
  }
  const active = prompt('partial call')
  await until(() => textParts(client, id).includes('hold'), 'No partial call observed')
  server.models.push(model('available-now'))
  await client.select(id, value('available-now'))
  client.cancel(id)
  const cancelled = await active
  assert.equal(cancelled?.stop, 'cancelled')
  assert.equal(cancelled.tools.length, 0)
  server.answer = reply
  assert.equal((await prompt('resume')).text, 'OK available-now')
  assert.equal(server.requests.length, 2)
  const history = server.requests.at(-1)!.payload.messages
  assert(!history.some(m => 'tool_calls' in m || m.role === 'tool'))
  assert(!JSON.stringify(history).includes('must not be read'))
})
