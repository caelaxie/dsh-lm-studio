import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { decodeStream } from '../lib/stream.mjs'
import { catalog, origin } from './server.mjs'

const model = (await catalog()).find(m => {
  const reasoning = m.capabilities?.reasoning
  return ['low', 'medium', 'high', 'xhigh'].includes(reasoning?.default) && reasoning.allowed_options.includes('off')
})
assert(model, 'Requires a model with a named default reasoning level and an off option')
const level = model.capabilities.reasoning.default
const key = randomBytes(32)
const report = { origin, model: model.key, level, seed: 42, maxTokens: 128, cases: [] }

async function sample(prompt, effort) {
  const response = await fetch(origin + '/v1/chat/completions', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(300_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: model.key, stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: prompt }],
      temperature: 0, seed: report.seed, max_tokens: report.maxTokens, reasoning_effort: effort,
    }),
  })
  assert.equal(response.status, 200)
  const row = { sent: effort ?? null, thoughtChunks: 0, answerChunks: 0 }
  const digest = createHmac('sha256', key)
  for await (const chunk of decodeStream(response.body, id => id === model.key)) {
    if (chunk.type === 'reasoning-delta') row.thoughtChunks++
    if (chunk.type === 'text-delta') row.answerChunks++
    if (chunk.type === 'block-end') digest.update(JSON.stringify(chunk.block))
    if (chunk.type === 'usage') row.usage = chunk.usage
    if (chunk.type === 'finish') row.stop = chunk.reason.kind
  }
  assert(row.usage?.outputTokens > 0 && row.stop)
  return { row, signature: digest.digest('hex') }
}

for (const prompt of [
  'Write the numbers from 1 to 600 in order with a space between each. Start now. Use no tools.',
  'Reply exactly OK with no formatting or tools.',
]) {
  const trials = []
  for (const effort of [undefined, level, level, undefined, 'none']) trials.push(await sample(prompt, effort))
  const [first, explicit, repeated, last, off] = trials.map(t => t.signature)
  report.cases.push({
    prompt, observations: trials.map(t => t.row),
    stableOmission: first === last, stableExplicit: explicit === repeated,
    matchedDefault: first === explicit && repeated === last, matchedOff: first === off,
  })
}
report.finished = new Date().toISOString()
console.log(JSON.stringify(report, null, 2))
