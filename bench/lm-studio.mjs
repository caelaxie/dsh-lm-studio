import assert from 'node:assert/strict'
import { origin } from './server.mjs'

async function get(path) {
  const response = await fetch(origin + path, { signal: AbortSignal.timeout(10_000), redirect: 'error' })
  assert(response.ok, path + ' HTTP ' + response.status)
  return response.json()
}

async function completion(model, reasoning_effort) {
  const response = await fetch(origin + '/v1/chat/completions', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(300_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: 1, reasoning_effort, messages: [{ role: 'user', content: 'Say OK' }] }),
  })
  const body = await response.json()
  return { requested: model, reasoning_effort, status: response.status, reported: body.model, parameter: body.error?.param }
}

const { models } = await get('/api/v1/models')
const loaded = models.find(m => m.type === 'llm' && m.loaded_instances.length &&
  m.capabilities?.reasoning?.allowed_options?.includes('off'))
assert(loaded, 'This reproduction needs a loaded local reasoning model with an off option.')
const id = loaded.loaded_instances[0].id
const off = await completion(id, 'off')
const none = await completion(id, 'none')
const facts = { off, none }
const extra = process.argv[2]
if (extra) {
  const { data } = await get('/v1/models')
  assert(data.some(m => m.id === extra), 'The supplied ID must be present on /v1/models.')
  assert(!models.some(m => m.key === extra || m.loaded_instances?.some(i => i.id === extra)),
    'The supplied ID must be absent from native records and instances.')
  facts.extra = await completion(extra)
}
console.log(JSON.stringify(facts, null, 2))
assert.equal(off.status, 400)
assert.equal(none.status, 200)
assert.equal(none.reported, id)
if (extra) {
  assert.equal(facts.extra.status, 200)
  assert.equal(facts.extra.reported, id)
  assert.notEqual(facts.extra.reported, extra)
}
