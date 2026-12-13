import type { isolatedHome } from './host.ts'
import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { once } from 'node:events'

export const promptTimeoutMs = 900_000
interface Choice {
  value: string
  description: string
  group?: string
  options?: Choice[]
}
type Config = { configOptions: { id: string, category?: string, options: Choice[], currentValue: string }[] }
interface Results {
  initialize: { agentCapabilities: { promptCapabilities: { image: boolean } } }
  'session/new': Config & { sessionId: string }
  'session/resume': Config
  'session/close': unknown
  'session/set_config_option': Config
  'session/prompt': { stopReason: string }
}
type Update = {
  sessionId: string
  update: { sessionUpdate: string, content?: { text?: string }, status?: string } & Partial<Config>
}

export function invalidOption(error: unknown) {
  return error instanceof Error && 'rpc' in error && (error.rpc as { code: number }).code === -32602
}

export function selection({ configOptions }: Partial<Config>) {
  assert(configOptions)
  const field = configOptions.find(x => x.id === 'model')
  assert(field)
  const choices = field.options.flatMap(item => item.options ?? [item])
  return {
    current: field.currentValue,
    options: choices.map(entry => entry.value),
    reasoning: configOptions.find(x => x.category === 'thought_level')?.options.map(x => x.value) ?? [],
  }
}

export function acp(home: ReturnType<typeof isolatedHome>, ...args: string[]) {
  const child = home.spawn(...args)
  const pending = new Map<number, { resolve(data: unknown): void, reject(error: Error): void }>()
  const updates: Update[] = []
  let next = 0
  let stderr = ''
  let failure: Error | undefined
  const done = once(child, 'close')
  const rejectAll = (error: Error) => {
    failure = error
    for (const { reject } of pending.values()) reject(error)
    pending.clear()
  }
  const send = (data: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n')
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
      const request = pending.get(id)!
      pending.delete(id)
      if (error) request.reject(Object.assign(new Error(error.message), { rpc: error }))
      else request.resolve(result)
    }
  })
  const call = <K extends keyof Results>(method: K, params: object, timeout = 60_000) => new Promise<Results[K]>((resolve, reject) => {
    if (failure) return reject(failure)
    const id = ++next
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(args[0] + ' timed out on ' + method + ' ' + stderr))
    }, timeout)
    pending.set(id, {
      resolve: value => { clearTimeout(timer); resolve(value as Results[K]) },
      reject: error => { clearTimeout(timer); reject(error) },
    })
    send({ id, method, params })
  })
  return {
    call, updates,
    initialize: () => call('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'plugin-tests', version: '1' },
    }),
    open: () => call('session/new', { cwd: home.cwd, mcpServers: [] }),
    select: (sessionId: string, value: string) => call('session/set_config_option', { sessionId, configId: 'model', value }),
    cancel: (sessionId: string) => send({ method: 'session/cancel', params: { sessionId } }),
    async prompt(sessionId: string, text: string, timeout = promptTimeoutMs) {
      const offset = updates.length
      const result = await call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, timeout)
      const events = updates.slice(offset).filter(p => p.sessionId === sessionId).map(p => p.update)
      const chunks = events.filter(e => e.sessionUpdate === 'agent_message_chunk' && e.content?.text)
      return {
        stop: result.stopReason,
        text: chunks.map(e => e.content?.text).join('').trim(),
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
