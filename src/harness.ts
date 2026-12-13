import type { LlmRuntime, LlmAdapter, ImageBlock, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Studio } from './index.js'

type Selection = { provider: string, model: string }
type Session = {
  id: string
  header: { origin: string }
  requestContext(): Selection | undefined
  requestHeader(): { config: Selection } | undefined
}
export interface Agent {
  model: { current(): Selection | undefined, select(value: Selection): void }
  session: Session
}
type AgentEvent = { agent: Agent, source: string, signal?: AbortSignal }
type Frame = { type: 'start' | 'end' } | { type: 'chunk', chunk: StreamChunk }
type MessageEvent = { type: string, data: { message: { source: Selection, id: string } } }
type Limits = { headroomTokens?: number, maxTokens?: number }
type Config = Partial<Selection> & Limits & {
  stream?: unknown
  modelPolicies?: (Selection & Limits)[]
}
interface Fiber {
  uid: number | null
  entry?: { options: { name: string } }
  config: Config
  update(config: Config, force: boolean): Promise<void>
}

// The subset of Cordis services and lifecycle events consumed by this plugin.
export interface Host {
  llm: Pick<LlmRuntime, 'listProviders' | 'registerAdapter'>
  logger: { warn(format: string, message: string): void }
  effect(setup: () => () => void): void
  get(name: 'agents'): { list(): Agent[] } | undefined
  get(name: 'attachments'): {
    readImageRequest(ref: ImageBlock['attachment'], target: ReturnType<LlmAdapter['imageRequestTarget']>,
      signal: AbortSignal): Promise<{ data: Uint8Array, mediaType: string }>
  } | undefined
  get(name: 'headlessStartup'): unknown
  get(name: 'loader'): { entries(): Iterable<{ options: { name: string }, fiber?: Fiber }> } | undefined
  emit(name: 'llm/models-updated', provider: string): void
  on(name: 'internal/config', fn: (fiber: Fiber, next: () => Config) => Config, options: { prepend: boolean }): void
  on(name: 'internal/status', fn: (fiber: Fiber) => void): void
  on(name: 'agent/created', fn: (event: AgentEvent) => Promise<void>): void
  on(name: 'agent/request', fn: (event: AgentEvent, next: () => Promise<Selection>) => Promise<Selection>): void
  on(name: 'agent/assistant-stream', fn: (event: { agent: Agent, frame: Frame }) => void): void
  on(name: 'session/event', fn: (session: Session, event: MessageEvent) => void): void
}

function providerId(ctx: Host) {
  const taken = new Set(ctx.llm.listProviders().map(p => p.id))
  if (!taken.has('lmstudio')) return 'lmstudio'
  let id = 'lmstudio-local'
  for (let suffix = 2; taken.has(id); suffix++) id = 'lmstudio-local-' + suffix
  return id
}

function policyWindows(studio: Studio) {
  const windows = new Map<string, number>()
  for (const id of [studio.defaultModel, ...studio.routes.keys()]) {
    windows.set(id, Math.min(32768, studio.route(id)?.context ?? 32768))
  }
  return windows
}

function configureCompaction(ctx: Host, studio: Studio) {
  const { provider } = studio
  const fibers = new Set<Fiber>()
  let windows = policyWindows(studio)
  // Compaction may already be running when a bundle is enabled in a live profile.
  for (const entry of ctx.get('loader')?.entries() ?? []) {
    if (entry.options.name === '@deepseek-ai/dsh-compaction-basic' && entry.fiber) fibers.add(entry.fiber)
  }
  ctx.on('internal/config', (fiber, next) => {
    const config = next()
    if (fiber.entry?.options.name !== '@deepseek-ai/dsh-compaction-basic') return config
    fibers.add(fiber)
    const modelPolicies = [...(config?.modelPolicies ?? [])]
    const configured = new Set(modelPolicies.filter(policy => policy.provider === provider).map(policy => policy.model))
    for (const [model, window] of windows) {
      if (configured.has(model)) continue
      modelPolicies.push({
        provider, model,
        headroomTokens: Math.min(config?.headroomTokens ?? 1024, Math.floor(window / 32)),
        maxTokens: Math.max(1, Math.min(config?.maxTokens ?? 4096, Math.floor(window / 8))),
      })
    }
    return { ...config, modelPolicies }
  }, { prepend: true })
  ctx.on('internal/status', fiber => {
    if (fiber.uid === null) fibers.delete(fiber)
  })
  return async (force = false) => {
    const next = policyWindows(studio)
    if (!force && next.size === windows.size && [...next].every(([id, window]) => windows.get(id) === window)) return
    windows = next
    for (const fiber of [...fibers]) {
      if (fiber.uid === null) fibers.delete(fiber)
      else await fiber.update(fiber.config, true)
    }
  }
}

// Headless can create its first agent while the initial catalog request is in flight.
export function configureSelection(ctx: Host, studio: Studio, ready: Promise<void>) {
  ctx.on('agent/created', async ({ agent, source, signal }) => {
    await ready
    if (studio.lifetime.signal.aborted) return
    // Choose a local model per new session without owning the host's default service.
    const fresh = source === 'startup'
    const selection = agent.model.current()
    if ((fresh || ctx.get('headlessStartup')) && agent.session.header.origin !== 'subagent' &&
      selection?.provider === 'deepseek-official' && selection.model === 'deepseek-flash') {
      agent.model.select({ provider: studio.provider, model: studio.defaultModel })
    }
    return studio.initializeSelection(agent, fresh, signal)
  })
}

export async function mountHarness(ctx: Host, studio: Studio) {
  const provider = providerId(ctx)
  studio.provider = provider
  const updatePolicies = configureCompaction(ctx, studio)
  const registration = ctx.llm.registerAdapter([provider], studio)
  ctx.on('agent/request', async ({ agent, signal }, next) => {
    const config = await next()
    const previous = agent.session.requestHeader()?.config
    if (config.provider === provider && previous && (previous.provider !== provider || previous.model !== config.model)) {
      await studio.requireRoute(config.model, signal)
    }
    return config
  })
  await updatePolicies(true)
  return async () => {
    await updatePolicies()
    if (studio.lifetime.signal.aborted) return
    if (!studio.failure && studio.routes.size) {
      for (const agent of ctx.get('agents')?.list() ?? []) studio.selectDefault(agent)
    }
    registration.replace([provider])
    ctx.emit('llm/models-updated', provider)
  }
}
