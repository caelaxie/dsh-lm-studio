import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { origin } from './server.mjs'

export function control(home, models, a, base = origin) {
  const patch = join(home.root, 'manual.yml')
  const config = { provider: 'lmstudio', model: a }
  const route = {
    displayName: 'LM Studio', api: 'openai-completions', baseURL: base + '/v1',
    apiKeyEnv: 'BENCHMARK_PLACEHOLDER', streamIdleTimeoutMs: 600_000,
    models: models.map(model => ({
      id: model.key, name: model.display_name,
      contextWindow: model.loaded_instances[0]?.config.context_length ?? model.max_context_length,
      maxTokens: Math.min(32000, model.max_context_length),
    })),
  }
  writeFileSync(patch, JSON.stringify([
    { id: 'llm-pi-ai', config: { providers: { lmstudio: route } } },
    { id: 'agent-default-model', config }, { id: 'acp', config },
  ]))
  home.env.BENCHMARK_PLACEHOLDER = 'unused'
  return ['--patch', patch]
}
