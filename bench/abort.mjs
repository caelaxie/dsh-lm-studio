import assert from 'node:assert/strict'
import { catalog, lms, origin, releaseTrial, until } from './server.mjs'

const loads = async () => JSON.parse(await lms('ps', '--json'))
assert.deepEqual(await loads(), [], 'Start with no model loaded')
const candidates = (await catalog()).filter(m => m.capabilities?.trained_for_tool_use).map(m => m.key).sort()
const model = process.argv[2] ?? candidates[0]
assert(candidates.includes(model), 'Need a downloaded chat model with tools')
const url = origin + '/v1/chat/completions'
const post = (content, stream, signal) => fetch(url, {
  method: 'POST', signal, redirect: 'error', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model, stream, messages: [{ role: 'user', content }] }),
})
const report = { origin, model, started: new Date().toISOString(), reasoningChunks: 0, visibleChunks: 0 }
try {
  const signal = AbortSignal.timeout(900_000)
  const response = await post('Write the numbers from 1 to 600 in order with a space between each. Start now. Use no tools.', true, signal)
  assert.equal(response.status, 200)
  const decoder = new TextDecoder()
  let pending = ''
  stream: for await (const bytes of response.body) {
    const lines = (pending + decoder.decode(bytes, { stream: true })).split('\n')
    pending = lines.pop()
    for (const line of lines) {
      if (!line.startsWith('data:') || line.slice(5).trim() === '[DONE]') continue
      const delta = JSON.parse(line.slice(5)).choices?.[0]?.delta
      if (delta?.reasoning_content || delta?.reasoning) report.reasoningChunks++
      if (delta?.content) {
        report.visibleChunks++
        report.cancelled = new Date().toISOString()
        break stream
      }
    }
  }
  assert.equal(report.visibleChunks, 1)
  await until(async () => {
    const state = await loads()
    if (!state.length) return report.afterCancel = 'unloaded'
    assert.equal(state.length, 1)
    assert.equal(state[0].identifier, model)
    if (state[0].status === 'idle' && !state[0].queued) return report.afterCancel = 'idle'
  }, 'Generation did not stop', 120_000, 250)
  assert((await catalog()).some(m => m.key === model))
  const next = await post('Reply with exactly OK. Use no tools.', false, AbortSignal.timeout(900_000))
  report.recoveryStatus = next.status
  assert.equal(next.status, 200)
  const reply = await next.json()
  report.finished = new Date().toISOString()
  report.recovered = reply.model === model && reply.choices[0].message.content.trim() === 'OK'
  report.release = await releaseTrial(model, report.finished)
  assert(report.recovered)
} finally {
  console.log(JSON.stringify(report, null, 2))
}
