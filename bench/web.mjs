import assert from 'node:assert/strict'
import { browser as launch } from './chrome.mjs'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isolatedHome } from './host.mjs'
import { catalog, observeServer, until } from './server.mjs'
import { fixture, model, sse } from './fixture.mjs'

const real = process.argv.includes('--real')
const desktop = process.argv.includes('--desktop')
const screenshots = process.argv.slice(2).find(arg => arg.startsWith('--screenshots='))?.slice(14)
if (screenshots) mkdirSync(screenshots)
const home = isolatedHome()
const gate = Promise.withResolvers()
let browser, child, observer, server
let log = ''
const report = { mode: real ? 'LM Studio' : 'fixture', profile: desktop ? 'desktop' : 'web', turns: [] }

async function browserPage() {
  let url
  if (desktop) {
    child = home.desktop()
    child.on('message', message => {
      if (message.type === 'ready') url = message.url
    })
  } else {
    const temporary = createServer().listen(0, '127.0.0.1')
    await once(temporary, 'listening')
    const port = temporary.address().port
    temporary.close()
    child = home.web(port)
  }
  for (const stream of [child.stderr, child.stdout]) stream.on('data', data => {
    if (desktop || url) return
    log += data
    url = log.match(/http:\/\/127\.0\.0\.1:\d+[^\s\u001b]*/)?.[0]
  })
  await until(() => url || child.exitCode !== null, 'No Harness ' + report.profile + ' endpoint', 45_000)
  if (!url) throw Error('Harness ' + report.profile + ' process stopped before startup')
  assert.equal(new URL(url).hostname, '127.0.0.1')
  browser = launch(home)
  await browser.open(url)
  return browser
}

async function run() {
  await home.verify()
  if (real) {
    observer = await observeServer()
  } else {
    server = await fixture()
    server.status = 503
    home.env.LM_STUDIO_PORT = server.port
    server.answer = async (payload, response) => {
      const stream = sse(response, payload.model)
      if (payload.tools) {
        stream.send({ content: 'VISIBLE' })
        if (payload.model === 'local/alpha') await gate.promise
        stream.send({ content: ' ' + payload.model })
      } else stream.send({ content: 'Test session' })
      stream.end()
    }
  }
  report.archiveSHA256 = await home.install(report.profile)
  const models = (real ? await catalog() : server.models).filter(m => m.type === 'llm')
  const page = await browserPage()
  async function capture(name) {
    if (screenshots) writeFileSync(join(screenshots, name + '.png'), await page.screenshot(), { flag: 'wx' })
  }
  await until(async () => (await page.current()).length > 0, 'Missing web picker')
  if (!real) {
    const waiting = 'LM Studio (automatic)'
    assert((await page.current()).includes(waiting))
    report.offlineStart = waiting
    server.status = 200
    await until(async () => (await page.current()).includes('LOCAL/ALPHA'), 'No automatic web discovery', 20_000)
  }
  const start = await page.current()
  const first = models.find(m => start.includes(m.display_name))
  const second = models.find(m => m.key !== first?.key)
  assert(first && second, 'The picker needs two distinct local models')
  async function turn(model) {
    const marker = 'Web-' + randomBytes(5).toString('hex')
    const answer = real ? 'WEB-' + randomBytes(3).toString('hex').toUpperCase() : 'VISIBLE ' + model.key
    const facts = { model: model.key, answer }
    observer?.begin(marker, report.turns[0]?.answer ?? answer)
    await page.submit(marker + '. Say exactly ' + answer + '. Use no tools.')
    if (!real && model === first) {
      await page.waitText('VISIBLE', 10_000)
      report.beforeRelease = true
      gate.resolve()
    }
    await page.waitText(answer, real ? 900_000 : 15_000)
    await page.ready()
    await page.waitText(answer, 3000)
    if (real) {
      await until(() => observer.requests.some(r => r.tools && r.stream && r.model === model.key) &&
        observer.running.includes(model.key), 'No matching LM Studio execution')
      facts.requests = observer.requests.filter(r => r.tools)
      facts.executed = [...observer.running]
      assert.equal(facts.requests.length, 1)
      if (model === second) assert(facts.requests[0].previousAnswer)
    } else {
      const requests = server.requests.map(r => r.payload).filter(p => p.tools)
      assert.equal(requests.length, report.turns.length + 1)
      assert.equal(requests.at(-1).model, model.key)
      if (report.turns.length) assert(requests.at(-1).messages.some(m =>
        m.role === 'assistant' && m.content === report.turns.at(-1).answer))
    }
    report.turns.push(facts)
  }
  await turn(first)
  await page.select(second.display_name, () => capture('picker'))
  await until(async () => (await page.current()).includes(second.display_name), 'Picker did not change')
  await turn(second)
  await capture('switched')
  if (!real) {
    server.status = 503
    await page.submit('Prompt during catalog outage')
    await page.waitError('LM Studio HTTP 503')
    await until(async () => (await page.current()).includes('Offline'), 'No offline badge')
    assert.equal(server.requests.filter(r => r.payload.tools).length, 2)
    report.outage = { status: 503, badge: 'Offline', completions: 0 }
    await capture('outage')
    const added = model('local/new', true)
    server.models.push(added)
    server.status = 200
    await page.select(added.display_name)
    await until(async () => (await page.current()).includes(added.display_name), 'New web model not selected')
    await turn(added)
    await capture('restored')
  }
  assert.equal(child.exitCode, null)
  report.passed = true
}

try {
  await run()
} finally {
  gate.resolve()
  await browser?.close()
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit')
    if (child.connected) child.disconnect()
    else child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 4000)
    await exited
    clearTimeout(timer)
  }
  await server?.stop()
  observer?.stop()
  home.dispose()
  console.log(JSON.stringify(report, null, 2))
}
