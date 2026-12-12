import { createInterface } from 'node:readline'
import { once } from 'node:events'

export const promptTimeoutMs = 900_000
export const interruptionTimeoutMs = 3_600_000

export function watchOutput(updates, sessionId) {
  let cursor = updates.length
  let visible = 0
  let thoughts = 0
  let lastActivity = 0
  return (generationStart, now = Date.now()) => {
    while (cursor < updates.length) {
      const event = updates[cursor++]
      if (event.sessionId !== sessionId || !event.update.content?.text) continue
      if (event.update.sessionUpdate === 'agent_message_chunk') visible++
      else if (event.update.sessionUpdate === 'agent_thought_chunk') thoughts++
      else continue
      lastActivity = now
    }
    const idleMs = now - Math.max(lastActivity, generationStart ?? now)
    return { visible, thoughts, idleMs }
  }
}

export function selection({ configOptions }) {
  const field = configOptions.find(x => x.id === 'model')
  const choices = field.options.flatMap(item => item.options ?? [item])
  return {
    current: field.currentValue,
    options: choices.map(entry => entry.value),
    reasoning: configOptions.find(x => x.category === 'thought_level')?.options.map(x => x.value) ?? [],
  }
}

export function acp(home, ...args) {
  const child = home.spawn(...args)
  const pending = new Map()
  const updates = []
  let next = 0
  let stderr = ''
  let failure
  const done = once(child, 'close')
  const rejectAll = error => {
    failure = error
    for (const { reject } of pending.values()) reject(error)
    pending.clear()
  }
  const send = data => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n')
  child.stdin.on('error', rejectAll)
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-3000) })
  child.once('close', code => rejectAll(new Error(args[0] + ' exited ' + code + ' ' + stderr)))
  createInterface({ input: child.stdout }).on('line', line => {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      rejectAll(new Error('Unexpected ACP output: ' + line.slice(0, 300)))
      return
    }
    const { method, id, result, error, params } = message
    if (method === 'session/update') updates.push(params)
    else if (method === 'session/request_permission') send({ id, result: { outcome: { outcome: 'cancelled' } } })
    else if (method && id !== undefined) send({ id, error: { code: -32601, message: 'Method not supported' } })
    else if (pending.has(id)) {
      const request = pending.get(id)
      pending.delete(id)
      if (error) request.reject(Object.assign(new Error(error.message), { rpc: error }))
      else request.resolve(result)
    }
  })
  const call = (method, params, timeout = 60_000) => new Promise((resolve, reject) => {
    if (failure) return reject(failure)
    const id = ++next
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(args[0] + ' timed out on ' + method + ' ' + stderr))
    }, timeout)
    pending.set(id, {
      resolve: value => { clearTimeout(timer); resolve(value) },
      reject: error => { clearTimeout(timer); reject(error) },
    })
    send({ id, method, params })
  })
  return {
    call, updates,
    initialize: () => call('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'local-benchmark', version: '1' },
    }),
    open: () => call('session/new', { cwd: home.cwd, mcpServers: [] }),
    select: (sessionId, value) => call('session/set_config_option', { sessionId, configId: 'model', value }),
    cancel: sessionId => send({ method: 'session/cancel', params: { sessionId } }),
    async prompt(sessionId, text, timeout = promptTimeoutMs) {
      const offset = updates.length
      const result = await call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, timeout)
      const events = updates.slice(offset).filter(p => p.sessionId === sessionId).map(p => p.update)
      const chunks = events.filter(e => e.sessionUpdate === 'agent_message_chunk' && e.content?.text)
      return {
        stop: result.stopReason,
        text: chunks.map(e => e.content.text).join('').trim(),
        chunks: chunks.length,
        tools: events.filter(e => e.sessionUpdate === 'tool_call' || e.sessionUpdate === 'tool_call_update'),
      }
    },
    async close() {
      child.stdin.end()
      const timeout = setTimeout(() => child.kill('SIGKILL'), 4000)
      try { await done } finally { clearTimeout(timeout) }
    },
  }
}
