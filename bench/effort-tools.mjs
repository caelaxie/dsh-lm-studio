import assert from 'node:assert/strict'
import { acp } from './acp.mjs'
import { control } from './control.mjs'
import { fixture, model } from './fixture.mjs'
import { isolatedHome } from './host.mjs'
import { origin } from './server.mjs'

const key = 'qwen4-35b-a3b-uncensored'
const plain = 'Reply exactly OK with no formatting or tools.'
const marked = 'Effort-95f4b90706. ' + plain

async function sample() {
  const server = await fixture()
  const home = isolatedHome()
  let client
  try {
    await home.verify()
    const args = control(home, [model(key)], key, 'http://127.0.0.1:' + server.port)
    client = acp(home, 'dsh', 'acp', ...args)
    await client.initialize()
    const { sessionId } = await client.open()
    await client.prompt(sessionId, marked)
    return server.requests[0].payload
  } finally {
    await client?.close()
    await server.stop()
    home.dispose()
  }
}

const { messages, tools } = await sample()
const user = messages.find(m => m.role === 'user' && m.content === marked)
assert(user && tools.length)

async function request(content) {
  user.content = content
  const response = await fetch(origin + '/v1/chat/completions', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(900_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: key, messages, tools, temperature: 0, seed: 42, max_tokens: 128, reasoning_effort: 'none',
    }),
  })
  assert.equal(response.status, 200)
  const data = await response.json()
  assert.equal(data.model, key)
  const [{ message, finish_reason: stop }] = data.choices
  return { exact: message.content?.trim() === 'OK', stop, calls: (message.tool_calls ?? []).map(t => t.function.name) }
}

console.log(JSON.stringify({
  origin, model: key, tools: tools.length, marked: await request(marked), plain: await request(plain),
}, null, 2))
