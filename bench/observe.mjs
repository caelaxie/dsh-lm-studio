import { appendFileSync } from 'node:fs'

export function apply(ctx) {
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (frame.type !== 'chunk') return
    const { type, text, usage, reason } = frame.chunk
    const row = {
      session: agent.session.id, type, size: text?.length, usage, finish: reason?.kind,
    }
    appendFileSync(process.env.BENCH_EVENTS, JSON.stringify(row) + '\n')
  })
}
