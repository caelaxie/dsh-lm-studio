import type { TestContext } from 'node:test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { acp, selection, invalidOption } from './acp.ts'
import { isolatedHome } from './host.ts'
import { fixture, first, second, value, model, sse, until, type Fixture } from './fixture.ts'

const seeds = [1, 23, 42, 1234, 0x5eed]
const actions = ['select', 'prompt', 'invalid', 'fail', 'tool', 'cancel', 'resume'] as const

type Action = typeof actions[number]
type State = { selected: string, token: string, answers: string[], calls: string[] }
type Peer = Awaited<ReturnType<typeof openHarness>>

function trace(seed: number) {
  function next(n: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % n
  }
  const steps: Action[] = []
  for (let round = 0; round < 3; round++) {
    const bag = [...actions]
    while (bag.length) steps.push(...bag.splice(next(bag.length), 1))
    steps.push('prompt')
  }
  return steps
}

async function openHarness(t: TestContext, server: Fixture, plugin: boolean) {
  const home = isolatedHome()
  let client: ReturnType<typeof acp> | undefined
  t.after(async () => { await client?.close(); home.dispose() })
  await home.verify()
  const args = ['dsh', 'acp']
  if (plugin) {
    home.env.LM_STUDIO_PORT = server.port
    await home.install('acp')
  } else {
    const patch = join(home.root, 'manual.yml')
    const route = {
      api: 'openai-completions', baseURL: 'http://127.0.0.1:' + server.port + '/v1', apiKeyEnv: 'TEST_KEY',
      models: server.models.map(m => ({ id: m.key, name: m.key, contextWindow: 131072, maxTokens: 1024 })),
    }
    writeFileSync(patch, JSON.stringify([
      { id: 'llm-pi-ai', config: { providers: { lmstudio: route } } },
      { id: 'acp', config: { provider: 'lmstudio', model: first } },
    ]))
    home.env.TEST_KEY = 'unused'
    args.push('--patch', patch)
  }
  writeFileSync(join(home.cwd, 'proof.txt'), 'reading-confirmed\n')
  client = acp(home, ...args)
  await client.initialize()
  return { client, cwd: home.cwd, id: '' }
}

async function step(server: Fixture, { client, cwd, id }: Peer, action: Action, state: State) {
  const { selected, token } = state
  if (action === 'select') {
    const config = selection(await client.select(id, value(selected)))
    return config.current
  }
  if (action === 'invalid') {
    await assert.rejects(client.select(id, value('missing')), invalidOption)
    return 'rejected'
  }
  if (action === 'resume') {
    await client.call('session/close', { sessionId: id })
    const result = await client.call('session/resume', { sessionId: id, cwd, mcpServers: [] })
    return selection(result).current
  }
  const start = server.requests.length
  server.answer = (payload, res) => {
    if (action === 'fail') return res.writeHead(400).end('{"error":{"message":"bad request"}}')
    const stream = sse(res, selected)
    if (action === 'tool' && server.requests.length === start + 1) {
      const call = { index: 0, id: 'call-' + token, type: 'function', function: { name: 'read', arguments: '{"file_' } }
      stream.send({ tool_calls: [call] })
      stream.send({ tool_calls: [{ index: 0, function: { arguments: 'path":"proof.txt"}' } }] })
      return stream.end('tool_calls')
    }
    stream.send({ content: 'echo ' })
    if (action === 'cancel') return
    stream.send({ content: token })
    stream.end()
  }
  const response = client.prompt(id, action + ' ' + token)
  let result
  if (action === 'cancel') {
    await until(() => server.requests.length > start, 'No active request')
    client.cancel(id)
    result = (await response).stop
  } else if (action === 'fail') {
    await assert.rejects(response, /400|bad request/i)
    result = 'failed'
  } else {
    const { tools, stop, text } = await response
    const completed = tools.filter(t => t.status === 'completed').length
    assert.equal(tools.filter(t => t.sessionUpdate === 'tool_call').length, completed)
    result = { stop, text, completed }
  }
  const traffic = server.requests.slice(start).map(r => r.payload)
  assert.equal(traffic.length, action === 'tool' ? 2 : 1)
  for (const [i, request] of traffic.entries()) {
    assert.equal(request.model, selected)
    assert.equal(request.stream, true)
    assert(request.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes(token)))
    const history = request.messages.filter(m => m.role === 'assistant').map(m => JSON.stringify(m.content))
    for (const answer of state.answers) {
      assert.equal(history.filter(text => text.includes(answer)).length, 1, 'Missing or repeated answer ' + answer)
    }
    const calls = request.messages.flatMap(m => m.role === 'assistant' ? m.tool_calls ?? [] : []).map(t => t.id)
    const results = request.messages.filter(m => m.role === 'tool').map(m => m.tool_call_id)
    assert.deepEqual(calls, i === 1 ? [...state.calls, 'call-' + token] : state.calls)
    assert.deepEqual(results, calls)
  }
  if (action === 'tool') {
    const messages = traffic[1].messages
    const assistant = messages.at(-2)
    const tool = messages.at(-1)
    assert(assistant?.role === 'assistant' && assistant.tool_calls && tool?.role === 'tool')
    const call = assistant.tool_calls[0]
    assert.equal(call.id, 'call-' + token)
    assert.equal(tool.tool_call_id, call.id)
    assert.match(tool.content, /reading-confirmed/)
  }
  return result
}

async function observe(server: Fixture, peer: Peer, action: Action, state: State) {
  const start = server.requests.length
  const result = await step(server, peer, action, state)
  const requests = server.requests.slice(start).map(r => r.payload.model)
  const count = ['select', 'invalid', 'resume'].includes(action) ? 0 : action === 'tool' ? 2 : 1
  assert.deepEqual(requests, Array(count).fill(state.selected))
  return { result, requests }
}

test('stock pi-ai and installed adapter agree with the session state after each seeded action', async t => {
  const server = await fixture()
  t.after(() => server.stop())
  server.models = [first, second].map(key => ({ ...model(key), max_context_length: 131072 }))
  const control = await openHarness(t, server, false)
  const plugin = await openHarness(t, server, true)
  for (const seed of seeds) {
    await t.test('seed ' + seed, async () => {
      const state: State = { selected: first, token: '', answers: [], calls: [] }
      for (const peer of [control, plugin]) {
        const opened = await peer.client.open()
        peer.id = opened.sessionId
        assert.equal(selection(opened).current, value(first))
      }
      const steps = trace(seed)
      for (const [i, action] of steps.entries()) {
        state.token = 's' + seed + 't' + i + '!'
        if (action === 'select') state.selected = state.selected === first ? second : first
        const expected = {
          select: value(state.selected), resume: value(state.selected), invalid: 'rejected',
          cancel: 'cancelled', fail: 'failed',
          prompt: { stop: 'end_turn', text: 'echo ' + state.token, completed: 0 },
          tool: { stop: 'end_turn', text: 'echo ' + state.token, completed: 1 },
        }[action]
        try {
          const reference = await observe(server, control, action, state)
          assert.deepEqual(reference.result, expected)
          const actual = await observe(server, plugin, action, state)
          assert.deepEqual(actual, reference)
        } catch (error) {
          throw new Error('Seed ' + seed + ', prefix ' + steps.slice(0, i + 1).join(' → '), { cause: error })
        }
        if (typeof expected !== 'string') state.answers.push(expected.text)
        if (action === 'tool') state.calls.push('call-' + state.token)
      }
    })
  }
})

test('a switch while the first tool call is open preserves the call across agent steps', async t => {
  const server = await fixture()
  t.after(() => server.stop())
  server.models = [first, second].map(key => ({ ...model(key), max_context_length: 131072 }))
  async function run(plugin: boolean) {
    const { client } = await openHarness(t, server, plugin)
    const { sessionId: id } = await client.open()
    const gate = Promise.withResolvers<void>()
    const start = server.requests.length
    server.answer = async (payload, res) => {
      const stream = sse(res, payload.model)
      if (server.requests.length === start + 1) {
        const fn = { name: 'read', arguments: '{"file_path":"proof.txt"}' }
        stream.send({ tool_calls: [{ index: 0, id: 'during', type: 'function', function: fn }] })
        await gate.promise
        return stream.end('tool_calls')
      }
      stream.send({ content: 'done ' })
      stream.send({ content: payload.model })
      stream.end()
    }
    const active = client.prompt(id, 'read proof')
    try {
      await until(() => server.requests.length > start, 'Missing tool request')
      assert.equal(selection(await client.select(id, value(second))).current, value(second))
      assert(!client.updates.some(p => p.update.sessionUpdate === 'tool_call'))
    } finally {
      gate.resolve()
    }
    const reply = await active
    assert.equal(reply.tools.filter(t => t.status === 'completed').length, 1)
    assert.equal(reply.stop, 'end_turn')
    assert.equal(reply.text, 'done ' + second)
    assert.equal((await client.prompt(id, 'next turn')).text, 'done ' + second)
    const requests = server.requests.slice(start).map(r => r.payload)
    assert.deepEqual(requests.map(p => p.model), [first, second, second])
    return requests.slice(1).map(({ messages }) => {
      const result = messages.filter(m => m.role === 'tool')
      assert.equal(result.length, 1)
      assert.match(result[0].content, /reading-confirmed/)
      assert.equal(result[0].tool_call_id, 'during')
      return messages.flatMap(m => m.role === 'assistant' ? m.tool_calls ?? [] : []).map(t => t.id)
    })
  }
  const reference = await run(false)
  assert.deepEqual(reference, [['during'], ['during']])
  assert.deepEqual(await run(true), reference)
})
