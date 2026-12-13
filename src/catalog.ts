import type { LlmResolvedModelInfo, ReasoningEffortId } from '@deepseek-ai/dsh-llm'

export interface Route {
  id: string
  wireId: string
  key: string
  name: string
  loaded: boolean
  tools: boolean
  vision: boolean
  context?: number
  levels: string[]
  reasoningDefault?: string
}

const efforts = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'on']
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const capacity = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined

export const automatic = '@lmstudio/auto'
const escaped = '@lmstudio/id/'

function selectionId(wireId: string) {
  return wireId === automatic || wireId.startsWith(escaped) ? escaped + wireId : wireId
}

export function instanceName(selection: string) {
  return selection.startsWith(escaped) ? selection.slice(escaped.length) : selection
}

function compare(a: Route, b: Route) {
  return Number(b.loaded) - Number(a.loaded)
    || Number(b.tools) - Number(a.tools)
    || (a.wireId < b.wireId ? -1 : a.wireId > b.wireId ? 1 : 0)
}

export function readCatalog(body: unknown) {
  if (!body || typeof body !== 'object' || !('models' in body) || !Array.isArray(body.models)) throw new Error('Invalid response from LM Studio /api/v1/models')
  const routes: Route[] = []
  for (const model of body.models) {
    if (model?.type !== 'llm' || !nonempty(model.key)) continue
    const { key, capabilities = {}, loaded_instances: instances } = model
    const reasoning = capabilities?.reasoning
    const allowed = Array.isArray(reasoning?.allowed_options) ? reasoning.allowed_options : []
    const levels = efforts.filter(level => allowed.includes(level))
    const listed = new Map<string, { config?: { context_length?: number } } | undefined>([[key, undefined]])
    if (Array.isArray(instances)) {
      for (const instance of instances) {
        if (nonempty(instance?.id)) listed.set(instance.id, instance)
      }
    }
    for (const [wireId, instance] of listed) {
      const name = nonempty(model.display_name) ? model.display_name : key
      routes.push({
        id: selectionId(wireId), wireId, key, name: wireId === key ? name : name + ' (' + wireId + ')',
        loaded: !!instance, tools: capabilities?.trained_for_tool_use !== false,
        vision: capabilities?.vision === true,
        context: capacity(instance?.config?.context_length) ?? capacity(model.max_context_length),
        levels, reasoningDefault: levels.includes(reasoning?.default) ? reasoning.default : undefined,
      })
    }
  }
  const result = new Map<string, Route>()
  for (const route of routes.sort(compare)) {
    if (!result.has(route.id)) result.set(route.id, route)
  }
  return result
}

export function modelInfo(route: Route, id = route.id, provider = 'lmstudio'): LlmResolvedModelInfo {
  return {
    provider, id, name: route.name,
    inputModalities: route.vision ? ['text', 'image'] : ['text'],
    ...(route.context && { context: { contextWindow: route.context } }),
    ...(route.levels.length > 0 && {
      reasoning: {
        efforts: route.levels.map(id => ({ id: id as ReasoningEffortId, name: id === 'xhigh' ? 'Extra high' : id[0].toUpperCase() + id.slice(1) })),
        ...(route.reasoningDefault && { defaultEffort: route.reasoningDefault as ReasoningEffortId }),
      },
    }),
  }
}
