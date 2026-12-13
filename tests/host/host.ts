import { execFile, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const source = fileURLToPath(new URL('../../', import.meta.url))
const policy = `(version 1)
(allow default)
(deny network-outbound)
(allow network-outbound (remote ip "localhost:*") (remote unix-socket))
(deny file-write*)
(allow file-write* (subpath (param "ROOT")) (subpath "/dev"))`

export function isolatedHome() {
  if (process.platform !== 'darwin') throw new Error('The host suite requires macOS sandbox-exec.')
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-lms-')))
  const cwd = join(root, 'project')
  mkdirSync(cwd)
  mkdirSync(join(root, 'tmp'))
  const env: NodeJS.ProcessEnv = {
    HOME: root, DSH_HOME: join(root, 'dsh'), TMPDIR: join(root, 'tmp') + '/',
    XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'), XDG_STATE_HOME: join(root, 'state'),
    USER: 'test', LOGNAME: 'test', SHELL: '/bin/zsh', LANG: 'en_US.UTF-8',
    TERM: 'xterm-256color', NO_COLOR: '1', PATH: process.env.PATH,
  }
  const jail = ['-D', 'ROOT=' + root, '-p', policy]
  const options = { env, cwd }
  const exec = (...args: string[]) => run('/usr/bin/sandbox-exec', [...jail, ...args], {
    ...options, timeout: 900_000, maxBuffer: 8 << 20,
  })
  return {
    root, cwd, env, exec,
    spawn: (...args: string[]) => spawn('/usr/bin/sandbox-exec', [...jail, ...args], options),
    async install(profile: string) {
      const { stdout } = await exec('npm', 'pack', '--ignore-scripts', '--offline', '--silent', source)
      const file = stdout.trim()
      const archive = join(root, file)
      renameSync(join(cwd, file), archive)
      await exec('dsh', 'plugin', '--profile', profile, 'add', '--offline', archive)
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
    dispose() { rmSync(root, { recursive: true, force: true, maxRetries: 3 }) },
  }
}
