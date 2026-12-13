import test from 'node:test'
import assert from 'node:assert/strict'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { chatRequest as convert } from '../src/messages.ts'

// Protocol fixtures omit Harness persistence metadata and use plain IDs.
type Fixture = Omit<GenerateOptions, 'messages' | 'tools' | 'reasoningEffort'> & {
  messages: { role: string, content: object[] }[]
  tools?: { name: string, deferLoading?: boolean }[]
  reasoningEffort?: string
}
function chatRequest(input: Fixture, route: Parameters<typeof convert>[1], read?: Parameters<typeof convert>[2]) {
  return convert(input as GenerateOptions, route, read)
}

const route = { id: 'vendor/model', wireId: 'vendor/model', tools: true, vision: true }
const options = { provider: 'lmstudio', model: route.id, messages: [] }
const text = (text: string) => ({ type: 'text', text })
const image = { type: 'image', attachment: { attachmentId: 'sha256:abc' } }
const readImage = async () => ({ data: Uint8Array.of(1, 2, 3), mediaType: 'image/png' })
const call = { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{ "path": "空" }' }
const history = [
  { role: 'user', content: [text('read it')] },
  {
    role: 'assistant', source: { kind: 'model', provider: 'lmstudio', model: route.id },
    content: [{ type: 'reasoning', text: 'private' }, call],
  },
  { role: 'tool', toolCallId: call.id, content: [text('file '), text('data')] },
]

test('one-shot and leading system prompts, controls and active tools reach chat completions', async () => {
  const tool = { name: 'read', description: 'Read a file', parameters: { type: 'object' } }
  const request = await chatRequest({
    ...options, model: 'auto', system: 'one', maxTokens: 64, temperature: 0, stop: ['END'],
    messages: [{ role: 'system', content: [text('two')] }, history[0]],
    tools: [tool, { ...tool, name: 'later', deferLoading: true }], reasoningEffort: 'off',
  }, route)
  assert.deepEqual(request, {
    model: route.id, stream: true, stream_options: { include_usage: true },
    messages: [{ role: 'system', content: 'one\n\ntwo' }, { role: 'user', content: 'read it' }],
    tools: [{ type: 'function', function: tool }], max_tokens: 64, temperature: 0, stop: ['END'],
    reasoning_effort: 'none',
  })
})

test('tool call IDs, raw arguments and results survive replay', async () => {
  const result = await chatRequest({ ...options, messages: history }, route)
  assert.deepEqual(result.messages.slice(1), [
    {
      role: 'assistant', content: null, reasoning_content: 'private',
      tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'read', arguments: call.arguments } }],
    },
    { role: 'tool', tool_call_id: 'call-1', content: 'file data' },
  ])
  assert(!('tools' in result))
})

test('switching model or provider retains visible history and drops hidden reasoning', async () => {
  for (const source of [{ provider: 'lmstudio', model: 'different' }, { provider: 'other', model: route.id }]) {
    const assistant = { ...history[1], source, content: [text('visible'), ...history[1].content] }
    const result = await chatRequest({ ...options, messages: [assistant, history[2]] }, route)
    assert.equal(result.messages[0].content, 'visible')
    assert(result.messages[0].role === 'assistant')
    assert.equal(result.messages[0].tool_calls?.[0].id, 'call-1')
    assert(!JSON.stringify(result).includes('private'))
  }
})

test('models without native tools retain old results as text and receive no declarations', async () => {
  const result = await chatRequest({ ...options, tools: [{ name: 'read' }], messages: history },
    { ...route, id: 'plain', wireId: 'plain', tools: false })
  assert(!('tools' in result))
  assert(result.messages.every(m => m.role !== 'tool' && !('tool_calls' in m)))
  assert(typeof result.messages[1].content === 'string' && typeof result.messages[2].content === 'string')
  assert.match(result.messages[1].content, /read/)
  assert.match(result.messages[2].content, /file data/)
})

test('images retain their position, offloaded attachments are never read', async () => {
  const offloaded = { type: 'image', attachment: { attachmentId: 'other' }, offloaded: true }
  const messages = [{ role: 'user', content: [text('before'), image, text('after'), offloaded] }]
  const result = await chatRequest({ ...options, messages }, route, async ref => {
    assert.equal(ref.attachmentId, image.attachment.attachmentId)
    return readImage()
  })
  const parts = result.messages[0].content
  assert(Array.isArray(parts))
  assert.deepEqual(parts.slice(0, 3), [
    text('before'), { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }, text('after'),
  ])
  assert(parts[3].type === 'text')
  assert.match(parts[3].text, /omitted/)
  await assert.rejects(chatRequest({ ...options, messages }, { ...route, vision: false }, readImage),
    { code: 'UNSUPPORTED_CONTENT' })
})

test('images in tool output follow the complete group of parallel tool results', async () => {
  const second = { ...call, id: 'call-2' }
  const messages = [
    { ...history[1], content: [call, second] },
    { ...history[2], content: [image] },
    { ...history[2], toolCallId: second.id },
  ]
  const result = await chatRequest({ ...options, messages }, route, readImage)
  assert.deepEqual(result.messages.map(m => m.role), ['assistant', 'tool', 'tool', 'user'])
  assert.match(JSON.stringify(result.messages[3]), /data:image\/png;base64,AQID/)
})

test('reasoning uses LM Studio wire values and leaves server defaults intact', async () => {
  for (const effort of ['minimal', 'low', 'medium', 'high', 'xhigh']) {
    assert.equal((await chatRequest({ ...options, reasoningEffort: effort }, route)).reasoning_effort, effort)
  }
  for (const effort of [undefined, 'on']) {
    const request = await chatRequest({ ...options, reasoningEffort: effort }, { ...route, reasoningDefault: 'on' })
    assert(!('reasoning_effort' in request))
  }
  assert.equal((await chatRequest({ ...options, reasoningEffort: 'on' }, { ...route, reasoningDefault: 'off' })).reasoning_effort, 'high')
  await assert.rejects(chatRequest({ ...options, reasoningEffort: 'impossible' }, route),
    { code: 'UNSUPPORTED_REASONING_EFFORT' })
})

test('switch after an interrupted reasoning-only step leaves no empty assistant turn', async () => {
  const partial = { ...history[1], content: [history[1].content[0]] }
  const result = await chatRequest({ ...options, messages: [history[0], partial] }, { ...route, id: 'other', wireId: 'other' })
  assert.deepEqual(result.messages, [{ role: 'user', content: 'read it' }])
})

test('failed tools remain distinct from successful results and keep their ID', async () => {
  const failed = { ...history[2], content: [text('denied')], isError: true }
  const result = await chatRequest({ ...options, messages: [history[0], history[1], failed] }, route)
  const last = result.messages.at(-1)
  assert(last?.role === 'tool')
  assert.equal(last.tool_call_id, call.id)
  assert.match(last.content, /error.*denied/i)
})

test('request conversion stops when DSH cancels an attachment read', async () => {
  const controller = new AbortController()
  const messages = [{ role: 'user', content: [image] }]
  await assert.rejects(chatRequest({ ...options, messages, signal: controller.signal }, route,
    async (ref, signal) => {
      assert.equal(signal, controller.signal)
      controller.abort()
      return readImage()
    }), { name: 'AbortError' })
})
