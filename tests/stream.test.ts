import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeStream } from '../src/stream.ts'

const accepts = (id: string) => id === 'org/local'
const done = 'data: [DONE]\n\n'
const event = (frame: object) => 'data: ' + JSON.stringify({ model: 'org/local', ...frame }) + '\n\n'
const chunk = (delta: object, finish_reason: string | null = null) => event({ choices: [{ index: 0, delta, finish_reason }] })
const call = (...tool_calls: object[]) => chunk({ tool_calls })
const stop = chunk({}, 'stop')
const invoked = chunk({}, 'tool_calls')
const length = chunk({}, 'length')
const bytes = (text: string) => [Buffer.from(text)]
const allowedTools = new Set(['read', 'list'])
const collect = (parts: Uint8Array[]) => Array.fromAsync(decodeStream(parts, accepts, allowedTools))

test('opens each contiguous block and publishes deltas before reading the next event', async () => {
  let advance = false
  async function* wire() {
    yield Buffer.from(chunk({ reasoning_content: 'why' }))
    assert(advance)
    yield Buffer.from(chunk({ content: 'A' }) + chunk({ content: 'B' }) + stop + done)
  }
  const stream = decodeStream(wire(), accepts)
  assert.deepEqual((await stream.next()).value, { type: 'block-start', index: 0, blockType: 'reasoning' })
  assert.deepEqual((await stream.next()).value, { type: 'reasoning-delta', index: 0, text: 'why' })
  advance = true
  assert.deepEqual(await Array.fromAsync(stream), [
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: 'A' },
    { type: 'text-delta', index: 1, text: 'B' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'why' } },
    { type: 'block-end', index: 1, block: { type: 'text', text: 'AB' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
})

test('decodes one byte at a time across CRLF, comments, multiline SSE and Unicode', async () => {
  const body = '\uFEFF: ping\n\nevent: message\n' +
    chunk({ content: '你好😃' }).replace(',"choices"', ',\ndata:"choices"') + stop + done
  for (const ending of ['\r\n', '\n', '\r']) {
    const data = Buffer.from(body.replaceAll('\n', ending))
    const result = await collect(Array.from(data, b => Uint8Array.of(b)))
    assert.deepEqual(result[1], { type: 'text-delta', index: 0, text: '你好😃' })
    assert.deepEqual(result.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  }
})

test('keeps each interleaved call intact including delayed IDs, split names, arguments and usage', async () => {
  const wire = chunk({ content: 'Reading.' }) +
    call({ index: 0, function: { name: 're', arguments: '{ "x":' } },
      { index: 1, id: 'b', type: 'function', function: { name: 'list', arguments: '{' } }) +
    call({ index: 1, function: { arguments: '}' } }, { index: 0, id: 'a', function: { name: 'ad' } }) +
    call({ index: 0, function: { arguments: ' 1 }' } }) + invoked +
    event({ choices: [], usage: {
      prompt_tokens: 10, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 4 },
      completion_tokens_details: { reasoning_tokens: 2 }, total_tokens: 18,
    } }) + done
  const chunks = await collect(bytes(wire))
  const deltas = chunks.filter(c => c.type === 'tool-call-delta')
  assert.deepEqual(deltas.map(c => [c.index, c.id, c.name, c.argumentsDelta]), [
    [2, 'b', 'list', '{'], [2, 'b', 'list', '}'], [1, 'a', 'read', '{ "x":'], [1, 'a', 'read', ' 1 }'],
  ])
  assert.deepEqual(chunks.slice(-4), [
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'a', name: 'read', arguments: '{ "x": 1 }' } },
    { type: 'block-end', index: 2, block: { type: 'tool-call', id: 'b', name: 'list', arguments: '{}' } },
    { type: 'usage', usage: { inputTokens: 6, outputTokens: 8, totalTokens: 18, cacheReadTokens: 4, reasoningTokens: 2 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
})

const first = call({ index: 0, id: 'a', function: { name: 'read', arguments: '{' } })
const last = call({ index: 0, function: { arguments: '}' } })

test('all calls must be declared before any tool in a group can commit', async () => {
  const other = call({ index: 1, id: 'b', function: { name: 'unexpected', arguments: '{}' } })
  const seen: StreamChunk[] = []
  await assert.rejects(async () => {
    for await (const part of decodeStream(bytes(first + last + other + invoked + done), accepts, allowedTools)) seen.push(part)
  }, /undeclared tool/i)
  assert(!seen.some(chunk => chunk.type === 'block-end' || chunk.type === 'finish'))
})

test('length limits retain text and reject any attempted tool call', async () => {
  const result = await collect(bytes(chunk({ content: 'hello' }) + length + done))
  assert.deepEqual(result.filter(c => c.type === 'block-end').map(c => c.block), [{ type: 'text', text: 'hello' }])
  assert.deepEqual(result.at(-1), { type: 'finish', reason: { kind: 'max-tokens' } })
  for (const calls of [first, first + last]) {
    await assert.rejects(collect(bytes(chunk({ content: 'hello' }) + calls + length + done)), /token limit/i)
  }
})

test('wrong-model content never appears in a delta', async () => {
  const wrong = chunk({ content: 'other model' }).replace('org/local', 'unexpected')
  await assert.rejects(decodeStream(bytes(wrong + stop + done), accepts).next(), { code: 'INVALID_RESPONSE' })
  await assert.rejects(collect(bytes(chunk({ content: 'A' }) + wrong + stop + done)), { code: 'INVALID_RESPONSE' })
})

test('malformed or interrupted responses never commit a tool or report success', async () => {
  const duplicate = call({ index: 1, id: 'a', function: { name: 'read', arguments: '{}' } })
  const missing = call({ index: 0, function: { name: 'read', arguments: '{}' } })
  for (const [wire, code = 'MALFORMED_RESPONSE'] of [
    [first, 'STREAM_CLOSED'], [first + last + invoked, 'STREAM_CLOSED'], [first + last + done, 'STREAM_CLOSED'],
    [stop + done, 'EMPTY_RESPONSE'], [event({ error: { message: 'failure' } }), 'SERVER'],
    [first + invoked + done], [first + last + duplicate + invoked + done], [missing + invoked + done],
    [first + last + call({ index: 0, id: 'other' }) + invoked + done], [invoked + done],
    [first + last + stop + done], [first + last + invoked + chunk({ content: 'later' }) + done],
    [chunk({}, 'content_filter') + done], ['data: broken\n\n'], ['data: null\n\n'],
    [chunk({ tool_calls: [null] })], [chunk({ content: 1 })], [event({ choices: [{}] })],
    [event({ choices: [], usage: { prompt_tokens: -1, completion_tokens: 2 } })],
  ]) {
    const seen: StreamChunk[] = []
    await assert.rejects(async () => {
      for await (const part of decodeStream(bytes(wire), accepts, allowedTools)) seen.push(part)
    }, { code })
    assert(!seen.some(c => c.type === 'finish' || (c.type === 'block-end' && c.block.type === 'tool-call')))
  }
  await assert.rejects(collect([Buffer.of(0xff)]), { code: 'MALFORMED_RESPONSE' })
})

test('the consumer can cancel an unfinished response and release its source', async () => {
  let closed = false
  async function* source() {
    try { yield Buffer.from(first) } finally { closed = true }
  }
  const stream = decodeStream(source(), accepts)
  await stream.next()
  await stream.return(undefined)
  assert(closed)
})

test('a missing event boundary cannot grow the pending record indefinitely', async () => {
  const huge = 'x'.repeat(4 * 1024 * 1024)
  await assert.rejects(collect(bytes('data: ' + huge)), /stream limit/)
  await assert.rejects(collect(bytes('data: ' + huge + '\n\n')), /stream limit/)
})

test('seeded interleavings preserve each complete call and its exact JSON', async () => {
  let seed = 0x51ea
  const random = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % n
  }
  for (let trial = 0; trial < 64; trial++) {
    const args = Array.from({ length: 1 + random(4) }, (_, i) => JSON.stringify({ i, text: '中文🛟\n"I"' + trial }))
    const pending = [...args]
    let wire = call(...args.map((_, index) => ({ index, id: 'id' + index, function: { name: 'read' } })))
    while (pending.some(Boolean)) {
      const index = random(args.length)
      if (!pending[index]) continue
      const fragment = pending[index].slice(0, 1 + random(8))
      pending[index] = pending[index].slice(fragment.length)
      wire += call({ index, function: { arguments: fragment } })
    }
    const body = Buffer.from(wire + invoked + done)
    const parts = []
    for (let i = 0; i < body.length;) {
      const size = 1 + random(45)
      parts.push(body.subarray(i, i + size))
      i += size
    }
    const chunks = await collect(parts)
    const final = chunks.filter(c => c.type === 'block-end').map(c => c.block)
    assert.deepEqual(final, args.map((raw, i) => ({ type: 'tool-call', id: 'id' + i, name: 'read', arguments: raw })))
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  }
})

test('alternating thought and answer fragments keep their own block indexes', async () => {
  const wire = chunk({ reasoning: 'plan', content: 'A' }) +
    chunk({ reasoning_content: 'check' }) + chunk({ content: 'B' }) + stop + done
  const result = await collect(bytes(wire))
  assert.deepEqual(result.filter(c => c.type === 'block-end').map(c => [c.index, c.block]), [
    [0, { type: 'reasoning', text: 'plan' }],
    [1, { type: 'text', text: 'A' }],
    [2, { type: 'reasoning', text: 'check' }],
    [3, { type: 'text', text: 'B' }],
  ])
})

test('inconsistent usage never yields negative input counts or inflated totals', async () => {
  const reply = chunk({ content: 'ok' }) + stop
  const usage = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 100,
    completion_tokens_details: { reasoning_tokens: 3 } }
  const result = await collect(bytes(reply + event({ choices: [], usage }) + done))
  assert.deepEqual(result.at(-2), { type: 'usage', usage: { inputTokens: 5, outputTokens: 2 } })
  const invalid = { ...usage, prompt_tokens_details: { cached_tokens: 6 } }
  await assert.rejects(collect(bytes(reply + event({ choices: [], usage: invalid }) + done)), /Invalid token usage/)
})
