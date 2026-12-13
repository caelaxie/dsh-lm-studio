import type { GenerateOptions, LlmModelInfo, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Route } from './catalog.js'
import type { ChatRequest } from './messages.js'
import type { Agent, Host } from './harness.js'
import { LlmAdapter, LlmError, attributionHeaders, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { automatic, instanceName, modelInfo, readCatalog } from './catalog.js'
import { localServer } from './http.js'
import { chatRequest } from './messages.js'
import { decodeStream } from './stream.js'
import { configureAcp } from './acp.js'
import { configureSelection, mountHarness } from './harness.js'

export const name = 'lm-studio'
export const inject = ['llm']

function waitFor<T>(pending: Promise<T>, signal?: AbortSignal) {
  if (!signal) return pending
  signal.throwIfAborted()
  const waiter = Promise.withResolvers<never>()
  const abort = () => waiter.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  return Promise.race([pending, waiter.promise]).finally(() => signal.removeEventListener('abort', abort))
}

function asFailure(cause: unknown, partial = false) {
  if (cause instanceof LlmError) return cause
  const error = (cause instanceof Error ? cause : new Error('LM Studio request failed.')) as
    NodeJS.ErrnoException & { status?: number, providerRetryAfterMs?: number }
  const code = error.name === 'TimeoutError' ? 'TIMEOUT'
    : ['ECONNRESET', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code ?? '') ? 'TRANSPORT'
    : error.code ?? 'INVALID_RESPONSE'
  if (partial && ['SERVER', 'TRANSPORT', 'TIMEOUT', 'RATE_LIMIT'].includes(code)) {
    return new LlmError('LM Studio interrupted the reply. No partial tool call was executed.', 'STREAM_CLOSED')
  }
  return LlmError.fromFailure({
    message: error.message || 'LM Studio request failed.', code,
    status: error.status, providerRetryAfterMs: error.providerRetryAfterMs,
  })
}

export type { Studio }

class Studio extends LlmAdapter {
  readonly ctx: Host
  readonly server: ReturnType<typeof localServer>
  provider!: string
  defaultModel!: string
  failure?: LlmError
  pending?: Promise<void>
  publish?: () => Promise<void>
  state?: string
  routes = new Map<string, Route>()
  starting = new Map<string, Promise<void>>()
  lifetime = new AbortController()

  constructor(ctx: Host) {
    super()
    this.ctx = ctx
    this.server = localServer({
      port: process.env.LM_STUDIO_PORT, token: process.env.LM_API_TOKEN, headers: attributionHeaders(),
    })
  }

  providerInfo() {
    return { id: this.provider, name: 'LM Studio' }
  }

  providerRetryPolicy() {
    return resolveRetryPolicy({
      mode: 'normal', maxRetries: 2,
      retryableCodes: ['RATE_LIMIT', 'SERVER', 'TRANSPORT', 'TIMEOUT'],
      backoff: { initialDelayMs: 250, maxDelayMs: 3000 },
    }, this.provider)
  }

  refresh(signal?: AbortSignal) {
    signal?.throwIfAborted()
    const pending = this.pending ??= this.discover().finally(() => { this.pending = undefined })
    return waitFor(pending, signal)
  }

  async discover() {
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(3000)])
    try {
      this.routes = readCatalog(await this.server.catalog(signal))
      this.failure = undefined
    } catch (error) {
      if (this.lifetime.signal.aborted) return
      this.failure = asFailure(error)
    }
    const state = JSON.stringify([this.failure?.code, ...this.routes.values()])
    if (state !== this.state && !this.lifetime.signal.aborted) {
      await this.publish?.()
      this.state = state
    }
  }

  async listModels() {
    await this.refresh()
    const { provider } = this
    const models = [...this.routes.values()].map<LlmModelInfo>(route => {
      const { id, name, inputModalities } = modelInfo(route)
      const description = [route.wireId, route.context && route.context + ' tokens',
        route.tools ? 'Tools' : 'Chat only', route.vision && 'Vision'].filter(Boolean).join(' · ')
      const badge: LlmModelInfo['badge'] = this.failure ? { text: 'Offline', tone: 'warning' }
        : route.loaded ? { text: 'Loaded', tone: 'success' } : undefined
      return { provider, id, name, inputModalities, description, badge }
    })
    if (!this.routes.size || this.failure) {
      models.unshift({ provider, id: automatic, name: 'LM Studio (automatic)',
        description: this.failure?.message ?? 'Download a chat model in LM Studio.' })
    }
    return models
  }

  route(id: string) {
    return this.routes.get(id) ?? (id === automatic && !this.failure ? this.routes.values().next().value : undefined)
  }

  async initializeSelection(agent: Agent, fresh: boolean, signal?: AbortSignal) {
    const selected = agent.model.current()
    if (selected?.provider !== this.provider) return
    if (selected.model !== this.defaultModel && selected.model !== automatic) return
    await this.refresh(signal)
    this.selectDefault(agent, fresh)
  }

  selectDefault(agent: Agent, fresh = false) {
    const selected = agent.model.current()
    if (selected?.provider !== this.provider) return
    const missingDefault = fresh && selected.model === this.defaultModel && (this.failure || !this.routes.has(selected.model))
    const waiting = selected.model === automatic
    if (!waiting && !missingDefault) return
    const model = this.failure ? automatic : this.routes.keys().next().value ?? automatic
    if (model !== selected.model) agent.model.select({ provider: this.provider, model })
  }

  async requireRoute(id: string, signal?: AbortSignal) {
    await this.refresh(signal)
    signal?.throwIfAborted()
    if (this.failure) throw this.failure
    const route = this.route(id)
    if (route) return route
    const message = !this.routes.size ? 'Download a chat model in LM Studio and retry.'
      : 'LM Studio no longer lists "' + instanceName(id) + '". Select another model or load it again.'
    throw new LlmError(message, 'UNKNOWN_MODEL')
  }

  async resolveModel(provider: string, id: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const route = this.route(id)
    return route ? modelInfo(route, id, provider) : { provider, id, name: id }
  }

  async prepareCall(provider: string, id: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const route = await this.requireRoute(id, signal)
    return { model: modelInfo(route, id, provider), stream: options => this.generate(options, route) }
  }

  async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const call = await this.prepareCall(this.provider, options.model, options.signal)
    yield* call.stream(options)
  }

  async openStream(payload: ChatRequest, route: Route, signal: AbortSignal) {
    if (route.loaded) return this.server.complete(payload, signal)
    const pending = this.starting.get(route.id)
    if (pending) {
      await waitFor(pending, signal)
      return this.server.complete(payload, signal)
    }
    const ready = Promise.withResolvers<void>()
    this.starting.set(route.id, ready.promise)
    try {
      return await this.server.complete(payload, signal)
    } finally {
      this.starting.delete(route.id)
      ready.resolve()
    }
  }

  async *generate(options: GenerateOptions, route: Route) {
    const signal = AbortSignal.any([this.lifetime.signal, ...(options.signal ? [options.signal] : [])])
    let partial = false
    try {
      const payload = await chatRequest({ ...options, signal }, route, async ref => {
        const store = this.ctx.get('attachments')
        if (!store) throw new LlmError('Image attachments are unavailable.', 'UNSUPPORTED_CONTENT')
        return store.readImageRequest(ref, this.imageRequestTarget(this.provider, route.id, ref), signal)
      })
      const allowedTools = new Set(payload.tools?.map(tool => tool.function.name))
      const response = await this.openStream(payload, route, signal)
      const acceptsModel = (id: string) => id === route.wireId || id === route.key
      for await (const chunk of decodeStream(response, acceptsModel, allowedTools)) {
        partial = true
        yield chunk
      }
    } catch (error) {
      signal.throwIfAborted()
      throw asFailure(error, partial)
    }
  }
}

export function apply(ctx: Host) {
  const studio = new Studio(ctx)
  ctx.effect(() => () => studio.lifetime.abort())
  const ready = start(ctx, studio)
  configureSelection(ctx, studio, ready)
  configureAcp(ctx, studio, ready)
  return ready
}

async function start(ctx: Host, studio: Studio) {
  await studio.refresh()
  if (studio.lifetime.signal.aborted) return
  studio.defaultModel = studio.routes.keys().next().value ?? automatic
  studio.publish = await mountHarness(ctx, studio)
  const timer = setInterval(() => {
    void studio.refresh().catch(error => {
      if (!studio.lifetime.signal.aborted) ctx.logger.warn('LM Studio catalog update failed: %s', error.message)
    })
  }, 2500)
  timer.unref()
  ctx.effect(() => () => clearInterval(timer))
}
