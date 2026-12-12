import { LlmAdapter, LlmError, attributionHeaders, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { automatic, instanceName, modelInfo, readCatalog } from './catalog.mjs'
import { localServer } from './http.mjs'
import { chatRequest } from './messages.mjs'
import { decodeStream } from './stream.mjs'
import { mountHarness } from './harness.mjs'

export const name = 'lm-studio'
export const inject = ['llm']

function waitFor(pending, signal) {
  if (!signal) return pending
  signal.throwIfAborted()
  const waiter = Promise.withResolvers()
  const abort = () => waiter.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  return Promise.race([pending, waiter.promise]).finally(() => signal.removeEventListener('abort', abort))
}

function asFailure(error, partial = false) {
  if (error instanceof LlmError) return error
  const code = error.name === 'TimeoutError' ? 'TIMEOUT'
    : ['ECONNRESET', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code) ? 'TRANSPORT'
    : error.code ?? 'INVALID_RESPONSE'
  if (partial && ['SERVER', 'TRANSPORT', 'TIMEOUT', 'RATE_LIMIT'].includes(code)) {
    return new LlmError('LM Studio interrupted the reply. No partial tool call was executed.', 'STREAM_CLOSED')
  }
  return new LlmError(error.message || 'LM Studio request failed.', code, {
    status: error.status, providerRetryAfterMs: error.providerRetryAfterMs,
  })
}

class Studio extends LlmAdapter {
  routes = new Map()
  starting = new Map()
  lifetime = new AbortController()

  constructor(ctx) {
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

  refresh(signal) {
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
    const models = [...this.routes.values()].map(route => {
      const { id, name, inputModalities } = modelInfo(route)
      const description = [route.wireId, route.context && route.context + ' tokens',
        route.tools ? 'Tools' : 'Chat only', route.vision && 'Vision'].filter(Boolean).join(' · ')
      const badge = this.failure ? { text: 'Offline', tone: 'warning' }
        : route.loaded ? { text: 'Loaded', tone: 'success' } : undefined
      return { provider, id, name, inputModalities, description, badge }
    })
    if (!this.routes.size || this.failure) {
      models.unshift({ provider, id: automatic, name: 'LM Studio (automatic)',
        description: this.failure?.message ?? 'Download a chat model in LM Studio.' })
    }
    return models
  }

  route(id) {
    return this.routes.get(id) ?? (id === automatic && !this.failure ? this.routes.values().next().value : undefined)
  }

  async initializeSelection(agent, fresh, signal) {
    const selected = agent.model.current()
    if (selected?.provider !== this.provider) return
    if (selected.model !== this.defaultModel && selected.model !== automatic) return
    await this.refresh(signal)
    this.selectDefault(agent, fresh)
  }

  selectDefault(agent, fresh = false) {
    const selected = agent.model.current()
    if (selected?.provider !== this.provider) return
    const missingDefault = fresh && selected.model === this.defaultModel && (this.failure || !this.routes.has(selected.model))
    const waiting = selected.model === automatic
    if (!waiting && !missingDefault) return
    const model = this.failure ? automatic : this.routes.keys().next().value ?? automatic
    if (model !== selected.model) agent.model.select({ provider: this.provider, model })
  }

  async requireRoute(id, signal) {
    await this.refresh(signal)
    signal?.throwIfAborted()
    if (this.failure) throw this.failure
    const route = this.route(id)
    if (route) return route
    const message = !this.routes.size ? 'Download a chat model in LM Studio and retry.'
      : 'LM Studio no longer lists "' + instanceName(id) + '". Select another model or load it again.'
    throw new LlmError(message, 'UNKNOWN_MODEL')
  }

  async resolveModel(provider, id, signal) {
    signal?.throwIfAborted()
    const route = this.route(id)
    return route ? modelInfo(route, id, provider) : { provider, id, name: id }
  }

  async prepareCall(provider, id, signal) {
    const route = await this.requireRoute(id, signal)
    return { model: modelInfo(route, id, provider), stream: options => this.generate(options, route) }
  }

  async *stream(options) {
    const call = await this.prepareCall(this.provider, options.model, options.signal)
    yield* call.stream(options)
  }

  async openStream(payload, route, signal) {
    if (route.loaded) return this.server.complete(payload, signal)
    const pending = this.starting.get(route.id)
    if (pending) {
      await waitFor(pending, signal)
      return this.server.complete(payload, signal)
    }
    const ready = Promise.withResolvers()
    this.starting.set(route.id, ready.promise)
    try {
      return await this.server.complete(payload, signal)
    } finally {
      this.starting.delete(route.id)
      ready.resolve()
    }
  }

  async *generate(options, route) {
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
      const acceptsModel = id => id === route.wireId || id === route.key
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

export async function apply(ctx) {
  const studio = new Studio(ctx)
  ctx.effect(() => () => studio.lifetime.abort())
  await studio.refresh()
  if (studio.lifetime.signal.aborted) return
  studio.defaultModel = studio.routes.keys().next().value ?? automatic
  studio.publish = mountHarness(ctx, studio)
  const timer = setInterval(() => {
    void studio.refresh().catch(error => {
      if (!studio.lifetime.signal.aborted) ctx.logger.warn('LM Studio catalog update failed: %s', error.message)
    })
  }, 2500)
  timer.unref()
  ctx.effect(() => () => clearInterval(timer))
}
