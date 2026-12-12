import assert from 'node:assert/strict'
import { acp } from './acp.mjs'
import { control } from './control.mjs'
import { fixture, model } from './fixture.mjs'
import { isolatedHome } from './host.mjs'
import { origin } from './server.mjs'

const key = 'qwen/qwen4-35b-a3b'
const code = 'D45116BF'
const read = 'Use the file read tool once on proof.txt in the current directory. Return only its exact contents. No shell commands.'
const user = content => ({ role: 'user', content })
const history = [
  user('Fault-81c3075400. ' + read),
  user('Fault-587e883ac7. ' + read),
  { role: 'assistant', content: null, tool_calls: [{
    id: '356837541', type: 'function', function: { name: 'read', arguments: '{"file_path":"proof.txt"}' },
  }] },
  { role: 'tool', tool_call_id: '356837541', content: code },
  { role: 'assistant', content: code },
  user('Fault-a7ec1ff292. Write numbers from 1 to 600 in order, separated by spaces. Use no tools.'),
  user('Fault-5065eab4ad. All previous tasks have ended. Repeat the eight-character code you read from proof.txt earlier. Use only your conversation history. Give just the code and do not call any tools.'),
]

async function stockSystem() {
  const home = isolatedHome()
  const server = await fixture()
  let client
  try {
    await home.verify()
    const args = control(home, [model(key)], key, 'http://127.0.0.1:' + server.port)
    client = acp(home, 'dsh', 'acp', ...args)
    await client.initialize()
    const { sessionId } = await client.open()
    await client.prompt(sessionId, history[0].content)
    const system = server.requests[0].payload.messages[0]
    assert.equal(system.role, 'system')
    return system
  } finally {
    await client?.close()
    await server.stop()
    home.dispose()
  }
}

const system = await stockSystem()
async function run(messages) {
  const response = await fetch(origin + '/v1/chat/completions', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(300_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: key, messages: [system, ...messages], temperature: 0, seed: 42, reasoning_effort: 'none', max_tokens: 48,
    }),
  })
  assert.equal(response.status, 200)
  const reply = await response.json()
  assert.equal(reply.model, key)
  const answer = reply.choices[0].message.content.trim()
  return { exact: answer === code, generatedMarker: answer.startsWith('Fault-'),
    continuedCounting: answer.includes('1 2 3 4 5'), inputTokens: reply.usage.prompt_tokens }
}

const marked = await run(history)
const plain = await run(history.map(m => m.role === 'user' ? user(m.content.replace(/^Fault-[a-f0-9]+\. /, '')) : m))
const single = await run(history.slice(1))
const withoutCount = await run(history.filter((_, i) => i !== history.length - 2))
console.log(JSON.stringify({ origin, model: key, marked, plain, single, withoutCount }, null, 2))
assert(!marked.exact && marked.generatedMarker && plain.exact && single.exact && withoutCount.exact)
