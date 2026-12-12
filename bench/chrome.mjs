import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { until } from './server.mjs'

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

export function browser(home) {
  const child = spawn(chrome, [
    '--headless', '--remote-debugging-pipe', '--user-data-dir=' + join(home.root, 'chrome'),
    '--lang=en-US', '--accept-lang=en-US', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-sync', '--disable-background-networking', '--disable-component-update',
    '--use-mock-keychain', '--password-store=basic', '--window-size=1280,900',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank',
  ], { env: home.env, cwd: home.cwd, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
  let next = 0
  let sessionId
  let buffer = ''
  let stopped = false
  const pending = new Map()
  const closed = once(child, 'close').catch(() => {})
  function stop(error) {
    stopped = true
    for (const request of pending.values()) request.reject(error)
    pending.clear()
  }
  child.once('error', stop)
  child.once('close', () => stop(Error('Chrome closed')))
  child.stdio[3].on('error', stop)
  child.stdio[4].setEncoding('utf8').on('data', text => {
    const packets = (buffer + text).split('\0')
    buffer = packets.pop()
    for (const packet of packets) {
      const { id, result, error } = JSON.parse(packet)
      const request = pending.get(id)
      if (!request) continue
      pending.delete(id)
      if (error) request.reject(Error(error.message))
      else request.resolve(result)
    }
  })
  async function send(method, params = {}) {
    if (stopped) throw Error('Chrome is unavailable')
    const id = ++next
    const request = Promise.withResolvers()
    pending.set(id, request)
    child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0')
    const timer = setTimeout(() => request.reject(Error('Timed out on ' + method)), 15_000)
    try { return await request.promise } finally { clearTimeout(timer); pending.delete(id) }
  }
  async function evaluate(expression) {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true })
    if (exceptionDetails) throw Error(exceptionDetails.text)
    return result.value
  }
  async function click(selector, label, before) {
    const matches = label ? ' && el.innerText.split("\\n")[0] === ' + JSON.stringify(label) : ''
    const target = 'Array.from(document.querySelectorAll(' + JSON.stringify(selector) + '))' +
      '.filter(el => el.getClientRects().length && !el.disabled' + matches + ').at(-1)'
    await until(() => evaluate('Boolean(' + target + ')'), 'Missing element ' + selector + ' ' + (label ?? ''), 15_000)
    if (before) await before()
    await evaluate('(' + target + ').click()')
  }
  return {
    async open(url) {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
      sessionId = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId
      await send('Network.enable')
      await send('Network.setBlockedURLs', { urls: ['https://*', 'wss://*'] })
      await send('Page.navigate', { url })
      await click('button', 'Continue')
    },
    current: () => evaluate('document.querySelector(\'button[aria-label^="Select model, current"]\')?.innerText.split("\\n") ?? []'),
    async screenshot() {
      await send('Runtime.evaluate', {
        expression: 'Promise.allSettled(document.getAnimations().filter(a => a.effect.getComputedTiming().endTime < 1000).map(a => a.finished))',
        awaitPromise: true,
      })
      return Buffer.from((await send('Page.captureScreenshot')).data, 'base64')
    },
    async select(name, before) {
      await click('button[aria-label^="Select model, current"]')
      await click('button', 'Model')
      await click('button', name, before)
    },
    async submit(text) {
      await evaluate('document.querySelector("[data-composer-input=true]").focus()')
      await send('Input.insertText', { text })
      await click('button[aria-label="Send message"]')
    },
    waitText: (text, timeout) => until(() => evaluate(
      'document.body.innerText.split("\\n").includes(' + JSON.stringify(text) + ')'),
    'Missing web answer ' + text, timeout, 100),
    waitError: text => until(() => evaluate('document.body.innerText.includes(' + JSON.stringify(text) + ')'),
      'Missing web error ' + text, 15_000, 100),
    ready: () => until(() => evaluate('Boolean(document.querySelector(\'button[aria-label="Send message"]\'))'),
      'Web reply did not finish', 90_000, 100),
    async close() {
      if (!stopped) child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 4000)
      try { await closed } finally { clearTimeout(timer) }
    },
  }
}
