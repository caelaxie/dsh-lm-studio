import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test('npm ships one runnable ESM entry and the declared Harness patch', async () => {
  const npm = process.env.npm_execpath
  const args = ['pack', '--dry-run', '--offline', '--ignore-scripts', '--json']
  const output = execFileSync(npm ? process.execPath : 'npm', npm ? [npm, ...args] : args, {
    cwd: new URL('../', import.meta.url), encoding: 'utf8',
  })
  const [archive] = JSON.parse(output)
  assert.equal(manifest.name, '@caelaxie/dsh-lm-studio')
  assert.equal(manifest.publishConfig.access, 'public')
  assert.equal(archive.filename, 'caelaxie-dsh-lm-studio-' + manifest.version + '.tgz')
  const patch = readFileSync(new URL('../' + manifest.dsh.bundle.patch, import.meta.url), 'utf8')
  assert(patch.includes("name: '" + manifest.name + "'"))
  const files = archive.files.map((file: { path: string }) => './' + file.path)
  assert.deepEqual(files.sort(), [
    './LICENSE', './README.md', './package.json', manifest.main, manifest.dsh.bundle.patch,
  ].sort())
  assert.equal(manifest.exports['.'], manifest.main)
  assert.deepEqual(archive.bundled, [])
  assert.deepEqual(manifest.dependencies ?? {}, {})
  const plugin = await import(manifest.name)
  assert.equal(plugin.name, 'lm-studio')
  assert.deepEqual(plugin.inject, ['llm'])
  assert.equal(typeof plugin.apply, 'function')
})

test('the bundle resolves host peers and local credentials at runtime', () => {
  const js = readFileSync(new URL('../' + manifest.main, import.meta.url), 'utf8')
  assert.match(js, /from ["']@deepseek-ai\/dsh-llm["']/)
  assert.match(js, /createRequire\(import.meta.url\)\(["']@agentclientprotocol\/sdk["']\)/)
  for (const key of ['LM_API_TOKEN', 'LM_STUDIO_PORT']) assert(js.includes('process.env.' + key))
})
