import assert from 'node:assert/strict'
import { catalog, lms, origin } from './server.mjs'

const loaded = async () => JSON.parse(await lms('ps', '--json'))
assert.equal((await loaded()).length, 0, 'This probe requires no models loaded.')
const model = (await catalog()).filter(m => m.capabilities?.trained_for_tool_use).map(m => m.key).sort()[0]
assert(model, 'No tool-capable model')
const report = { origin, model, started: new Date().toISOString() }

async function complete(id) {
  const response = await fetch(origin + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(300_000),
    body: JSON.stringify({
      model, messages: [{ role: 'user', content: 'Say ' + id }], max_tokens: 1, stream: true,
    }),
  })
  const body = await response.text()
  const data = { status: response.status, done: body.includes('data: [DONE]') }
  if (data.done) {
    const packet = body.split('\n').find(line => line.startsWith('data: {'))
    data.model = JSON.parse(packet.slice(6)).model
  } else {
    let problem = body
    try { problem = JSON.parse(body) } catch {}
    data.error = String(problem?.error?.message ?? problem?.error ?? problem?.message ?? problem)
      .replace(/\/(?:Users|private)\/\S+/g, '[local path]').trim().slice(0, 300)
  }
  return data
}

report.cold = await Promise.all([complete('A'), complete('B')])
assert.deepEqual((await loaded()).map(m => m.identifier), [model])
report.warm = await Promise.all([complete('A'), complete('B')])
report.finished = new Date().toISOString()
console.log(JSON.stringify(report, null, 2))
assert(report.cold.some(r => r.done && r.model === model))
assert(report.warm.every(r => r.status === 200 && r.done && r.model === model))
