import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { acp, selection } from './acp.mjs'
import { isolatedHome } from './host.mjs'
import { catalog, observeServer, origin, until } from './server.mjs'

const available = (await catalog()).filter(m => m.capabilities?.trained_for_tool_use)
const keys = process.argv[2] ? JSON.parse(readFileSync(process.argv[2])).runs[0].sequence.slice(0, 2)
  : available.map(m => m.key).sort().slice(0, 2)
assert(keys.length, 'No local tool-capable chat model')
const observer = await observeServer()
const home = isolatedHome()
const prompt = 'Reply exactly OK with no formatting or tools.'
const report = { origin, prompt, models: [] }
let client

try {
  await home.verify()
  report.archiveSHA256 = await home.install('acp')
  client = acp(home, 'dsh', 'acp')
  await client.initialize()
  for (const model of keys) {
    const { reasoning } = available.find(m => m.key === model).capabilities
    const { sessionId } = await client.open()
    const selected = selection(await client.select(sessionId, JSON.stringify(['lmstudio', model])))
    const row = { model, choices: selected.reasoning, default: reasoning?.default, turns: [] }
    report.models.push(row)
    assert.deepEqual(new Set(row.choices), new Set(reasoning?.allowed_options ?? []))
    for (const choice of row.choices) {
      const configId = 'reasoning_effort'
      const updated = await client.call('session/set_config_option', { sessionId, configId, value: choice })
      assert.equal(updated.configOptions.find(o => o.id === configId).currentValue, choice)
      const expected = choice === 'off' ? 'none' : choice === 'on' ? row.default === 'off' ? 'high' : null : choice
      const turn = { choice }
      row.turns.push(turn)
      console.error('Testing reasoning', model, choice)
      observer.begin(prompt, 'OK')
      const offset = client.updates.length
      const guard = setInterval(() => {
        if (client.updates.slice(offset).some(e => e.sessionId === sessionId && e.update.sessionUpdate === 'tool_call')) {
          clearInterval(guard)
          client.cancel(sessionId)
        }
      }, 20)
      const reply = await client.prompt(sessionId, prompt).finally(() => clearInterval(guard))
      await until(() => observer.requests.length && observer.running.length, 'Missing LM Studio effort request')
      const [request] = observer.requests
      Object.assign(turn, { sent: request.reasoningEffort ?? null, answer: reply.text, chunks: reply.chunks,
        stop: reply.stop, toolEvents: reply.tools.length, stream: request.stream, executed: [...observer.running] })
      assert.equal(observer.requests.length, 1)
      assert(request.model === model && request.stream && request.tools > 0)
      assert.deepEqual(turn.executed, [model])
      assert.equal(turn.sent, expected)
      assert(reply.stop === 'end_turn' && !reply.tools.length && reply.chunks > 0)
      assert.equal(reply.text, 'OK')
    }
    await client.call('session/close', { sessionId })
  }
  report.passed = true
} finally {
  report.finished = new Date().toISOString()
  observer.stop()
  await client?.close()
  home.dispose()
  console.log(JSON.stringify(report, null, 2))
}
