import { liveAcp } from './acp.mjs'

function providerId(ctx) {
  const taken = new Set(ctx.llm.listProviders().map(p => p.id))
  if (!taken.has('lmstudio')) return 'lmstudio'
  let id = 'lmstudio-local'
  for (let suffix = 2; taken.has(id); suffix++) id = 'lmstudio-local-' + suffix
  return id
}

function policyWindows(studio) {
  const windows = new Map()
  for (const id of [studio.defaultModel, ...studio.routes.keys()]) {
    windows.set(id, Math.min(32768, studio.route(id)?.context ?? 32768))
  }
  return windows
}

function configureHarness(ctx, studio) {
  const { provider } = studio
  let stream
  const fibers = new Set()
  let windows = policyWindows(studio)
  ctx.on('internal/config', (fiber, next) => {
    const config = next()
    if (fiber.entry?.options.name === '@deepseek-ai/dsh-acp') {
      const initial = config?.provider === 'deepseek-official' && config.model === 'deepseek-v4-flash'
      return {
        ...config,
        ...(initial && { provider, model: studio.defaultModel }),
        stream: config?.stream ?? (stream ??= liveAcp(ctx, provider)),
      }
    }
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
  return async () => {
    const next = policyWindows(studio)
    if (next.size === windows.size && [...next].every(([id, window]) => windows.get(id) === window)) return
    windows = next
    for (const fiber of [...fibers]) {
      if (fiber.uid === null) fibers.delete(fiber)
      else await fiber.update(fiber.config, true)
    }
  }
}

export function mountHarness(ctx, studio) {
  const provider = providerId(ctx)
  studio.provider = provider
  const updatePolicies = configureHarness(ctx, studio)
  const registration = ctx.llm.registerAdapter([provider], studio)
  ctx.on('agent/created', ({ agent, source, signal }) => studio.initializeSelection(agent, source === 'startup', signal))
  ctx.on('agent/request', async ({ agent, signal }, next) => {
    const config = await next()
    const previous = agent.session.requestHeader()?.config
    if (config.provider === provider && previous && (previous.provider !== provider || previous.model !== config.model)) {
      await studio.requireRoute(config.model, signal)
    }
    return config
  })
  ctx.provide('lmStudio', {
    provider,
    defaultModel: studio.defaultModel,
  })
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
