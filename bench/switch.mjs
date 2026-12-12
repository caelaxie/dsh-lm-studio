import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { acp, selection } from './acp.mjs'
import { control } from './control.mjs'
import { isolatedHome } from './host.mjs'
import { catalog, observeServer, origin, until } from './server.mjs'

const models = (await catalog()).filter(m => m.capabilities?.trained_for_tool_use)
const a = models.find(m => m.loaded_instances.some(i => i.id === m.key))?.key ?? models[0]?.key
const b = models.find(m => m.key !== a)?.key
assert(a && b, 'Two locally available tool-capable chat models are required')
const answer = randomBytes(4).toString('hex').toUpperCase()
const clients = []
const observer = await observeServer()
const report = { origin, sequence: [a, b], clients: {} }

async function start(label) {
  const home = isolatedHome()
  const open = label === 'opencode'
  const row = report.clients[label] = {}
  const entry = { label, home, row }
  clients.push(entry)
  await home.verify()
  const command = open ? 'opencode' : 'dsh'
  row.version = (await home.exec(command, '--version')).stdout.trim()
  if (label === 'plugin') row.archiveSHA256 = await home.install('acp')
  const client = entry.client = acp(home, command, 'acp', ...(label === 'manual' ? control(home, models, a) : []))
  await client.initialize()
  const session = await client.open()
  const id = entry.id = session.sessionId
  const value = key => open ? 'lmstudio/' + key : JSON.stringify(['lmstudio', key])
  entry.select = async key => {
    const selected = selection(await client.select(id, value(key)))
    assert.equal(selected.current, value(key))
  }
  if (selection(session).current !== value(a)) await entry.select(a)
}

async function step({ label, client, id, row, select }, model, instruction) {
  const marker = 'Switch-' + randomBytes(4).toString('hex')
  observer.begin(marker, answer)
  let finished = false
  const turn = client.prompt(id, marker + '. ' + instruction).finally(() => { finished = true })
  await Promise.race([turn, until(() => finished || observer.requests.some(r => r.model === model && r.tools) &&
    observer.running.includes(model), 'No matching inference for ' + label, 300_000)])
  if (model === a) {
    let deferred = false
    try {
      await select(b)
    } catch (error) {
      if (label === 'plugin' || !error.rpc) throw error
      deferred = true
      row.busyErrorCode = error.rpc.code
    }
    row.acceptedBeforeCompletion = !deferred && !finished
    if (label === 'plugin') assert(row.acceptedBeforeCompletion, 'The switch waited for the active turn')
    if (deferred) {
      await turn
      await select(b)
    }
  }
  const reply = await turn
  assert.equal(reply.stop, 'end_turn')
  assert.equal(reply.text, answer)
  assert.equal(reply.tools.length, 0)
  const requests = observer.requests.filter(r => r.tools)
  assert.equal(requests.length, 1)
  assert(requests[0].stream && requests[0].model === model && observer.running.includes(model))
  if (model === b) assert(requests[0].previousAnswer)
  row[model === a ? 'active' : 'next'] = {
    model, text: reply.text, chunks: reply.chunks, previousAnswer: requests[0].previousAnswer,
    stream: requests[0].stream, executed: [...observer.running],
  }
}

try {
  await start('opencode')
  await start('manual')
  await start('plugin')
  for (const entry of clients) await step(entry, a, 'Copy exactly this value with no formatting or tools: ' + answer)
  for (const entry of clients) await step(entry, b, 'Repeat your previous answer exactly without formatting or tools.')
  report.passed = true
} finally {
  observer.stop()
  for (const { client, home } of clients) {
    await client?.close()
    home.dispose()
  }
  console.log(JSON.stringify(report, null, 2))
}
