import test from 'node:test'
import assert from 'node:assert/strict'
import { automatic, instanceName, readCatalog, modelInfo } from '../src/catalog.ts'

const llm = { key: 'chat/alpha', type: 'llm', display_name: 'Alpha', max_context_length: 131072 }
const loaded = (id: string, context_length: number) => ({ id, config: { context_length } })

test('discovery ranks loaded models, preserves exact IDs and omits non-chat records', () => {
  const models = [
    { type: 'embedding', key: 'embed' }, { type: 'draft', key: 'draft' },
    { ...llm, key: 'a', capabilities: { trained_for_tool_use: false } },
    { ...llm, key: 'z', loaded_instances: [loaded('z', 8192)] },
    { ...llm, key: 'b', loaded_instances: [loaded('variant:2', 4096)] },
    { ...llm, key: ' ' }, { ...llm, key: 4 }, llm, llm, null,
  ]
  for (const ordering of [models, models.toReversed()]) {
    const routes = readCatalog({ models: ordering })
    assert.deepEqual([...routes.keys()], ['variant:2', 'z', 'b', 'chat/alpha', 'a'])
    assert.equal(routes.get('variant:2')?.key, 'b')
    assert.equal(routes.get('variant:2')?.context, 4096)
    assert.equal(routes.get('variant:2')?.name, 'Alpha (variant:2)')
    assert.equal(routes.get('b')?.context, 131072)
    assert.equal(routes.get('z')?.context, 8192)
    assert.equal(routes.get('a')?.tools, false)
  }
})

test('reasoning options match advertised levels and never infer unsupported efforts', () => {
  const capabilities = {
    vision: true, trained_for_tool_use: true,
    reasoning: { default: 'high', allowed_options: ['high', 'off', 'on', 'xhigh', 'invalid', 'off'] },
  }
  const route = readCatalog({ models: [{ ...llm, capabilities }] }).get(llm.key)
  assert(route)
  const info = modelInfo(route)
  assert.deepEqual(info.inputModalities, ['text', 'image'])
  assert.deepEqual(info.reasoning?.efforts.map(e => e.id), ['off', 'high', 'xhigh', 'on'])
  assert.equal(info.reasoning?.defaultEffort, 'high')
  assert.equal(info.context?.contextWindow, 131072)
  assert.equal(modelInfo(route, 'selected').id, 'selected')
  assert.equal(info.id, llm.key)
})

test('the waiting selection is disjoint from native IDs and escaped aliases', () => {
  const ids = ['@lmstudio/auto', '@lmstudio/id/@lmstudio/auto', '@lmstudio/id/name', 'name']
  const routes = readCatalog({ models: [{ ...llm, loaded_instances: ids.map(id => loaded(id, 8192)) }] })
  assert(!routes.has(automatic))
  assert.equal(routes.get('name')?.wireId, 'name')
  assert.equal(routes.size, ids.length + 1)
  assert.deepEqual([...routes.values()].map(r => r.wireId), [...ids.toSorted(), llm.key])
  for (const [selector, route] of routes) {
    assert.equal(modelInfo(route).id, selector)
    assert.equal(instanceName(selector), route.wireId)
  }
})

test('bad optional metadata gives conservative image and context information', () => {
  const route = readCatalog({ models: [{
    ...llm, max_context_length: -1, display_name: null, loaded_instances: [null, loaded(llm.key, 2.5)],
    capabilities: { vision: 'yes', reasoning: { allowed_options: ['other'] } },
  }] }).get(llm.key)
  assert(route)
  assert.deepEqual(modelInfo(route), {
    id: llm.key, name: llm.key, provider: 'lmstudio', inputModalities: ['text'],
  })
  assert.throws(() => readCatalog({ data: [] }), /Invalid response/)
  assert.throws(() => readCatalog(null), /Invalid response/)
  assert.equal(readCatalog({ models: [] }).size, 0)
})
