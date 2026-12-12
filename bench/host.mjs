import { execFile, execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const source = fileURLToPath(new URL('../', import.meta.url))
const desktop = '/Applications/DeepSeek Harness.app/Contents'
export const desktopExecutable = join(desktop, 'MacOS/DeepSeek Harness')
const runtime = join(desktop, 'Resources/app.asar/dsh')
const policy = `(version 1)
(allow default)
(deny network-outbound)
(allow network-outbound (remote ip "localhost:*") (remote unix-socket))
(deny file-write*)
(allow file-write* (subpath (param "ROOT")) (subpath "/dev"))`

function webPolicy() {
  const temp = realpathSync(execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim())
  if (!/^\/[a-zA-Z0-9_/-]+$/.test(temp)) throw new Error('Unexpected macOS temporary directory')
  return policy + '\n(allow file-write* (regex #"^' + temp + '/[.]org[.]chromium[.]Chromium[.][A-Za-z0-9]+$"))'
}

export function isolatedHome() {
  if (process.platform !== 'darwin') throw new Error('The real-client benchmark requires macOS sandbox-exec.')
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-lms-')))
  const cwd = join(root, 'project')
  mkdirSync(cwd)
  mkdirSync(join(root, 'tmp'))
  const env = {
    HOME: root, DSH_HOME: join(root, 'dsh'), TMPDIR: join(root, 'tmp') + '/',
    XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'), XDG_STATE_HOME: join(root, 'state'),
    USER: 'bench', LOGNAME: 'bench', SHELL: '/bin/zsh', LANG: 'en_US.UTF-8',
    TERM: 'xterm-256color', NO_COLOR: '1', PATH: process.env.PATH,
  }
  const jail = ['-D', 'ROOT=' + root, '-p', policy]
  const options = { env, cwd }
  const exec = (...args) => run('/usr/bin/sandbox-exec', [...jail, ...args], {
    ...options, timeout: 900_000, maxBuffer: 8 << 20,
  })
  return {
    root, cwd, env, exec,
    spawn: (...args) => spawn('/usr/bin/sandbox-exec', [...jail, ...args], options),
    web: port => spawn('/usr/bin/sandbox-exec', [...jail.slice(0, -1), webPolicy(),
      'dsh', 'web', '--no-open', '--port', String(port)], options),
    desktop: () => spawn('/usr/bin/sandbox-exec', [...jail.slice(0, -1), webPolicy(),
      desktopExecutable, join(runtime, 'node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js'),
      runtime, join(env.DSH_HOME, 'profiles/desktop'), join(desktop, 'Resources/runtime/primary-runtime')], {
      ...options, env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    }),
    async install(profile) {
      if (profile === 'desktop') {
        await exec('/usr/bin/env', 'ELECTRON_RUN_AS_NODE=1', desktopExecutable, '-e', `
          const req = require('node:module').createRequire(process.argv[1] + '/node_modules/@deepseek-ai/dsh/package.json')
          const boot = req('@deepseek-ai/dsh-app-boot')
          const web = req('@deepseek-ai/dsh-official-bundles').PROFILE_TEMPLATES.web
          const dir = boot.resolveProfileDir('desktop')
          require('node:assert/strict').equal(dir, process.env.DSH_HOME + '/profiles/desktop')
          boot.initProfile(dir, web.bundles)
        `, runtime)
      }
      const { stdout } = await exec('npm', 'pack', '--ignore-scripts', '--offline', '--silent', source)
      const file = stdout.trim()
      const archive = join(root, file)
      renameSync(join(cwd, file), archive)
      await exec('dsh', 'plugin', '--profile', profile, 'add', '--offline', archive)
      return createHash('sha256').update(readFileSync(archive)).digest('hex')
    },
    async verify() {
      await exec(process.execPath, '-e', `
        const fs = require('node:fs')
        try {
          fs.accessSync(process.argv[1], fs.constants.W_OK)
          process.exit(5)
        } catch (error) {
          if (error.code !== 'EPERM') throw error
        }
        const socket = require('node:net').connect(443, '192.0.2.1')
        socket.setTimeout(2000, () => process.exit(2))
        socket.on('connect', () => process.exit(3))
        socket.on('error', err => process.exit(err.code === 'EPERM' ? 0 : 4))
      `, join(source, 'package.json'))
    },
    dispose() { rmSync(root, { recursive: true, force: true }) },
  }
}
