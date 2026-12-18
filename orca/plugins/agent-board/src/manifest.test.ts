// Checks the shape of orca-plugin.json that the plugin promises (execution, editor, capabilities, settings).
import { readFileSync } from 'node:fs'
import { assert, test } from 'orca/testing'

type Manifest = {
  version?: string
  execution?: string
  engines?: { orca?: string }
  capabilities?: { kind: string }[]
  contributes?: {
    customEditors?: { id?: string; title?: string; extensions?: string[]; entry?: string; frame?: string }[]
    settings?: {
      key?: string
      type?: string
      default?: unknown
      enum?: unknown[]
      multiline?: boolean
    }[]
    events?: unknown
  }
}

const manifest: Manifest = JSON.parse(
  readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8')
)

function versionAtLeast(version: string, minimum: string): boolean {
  const a = version.split('.').map(Number)
  const b = minimum.split('.').map(Number)
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
  }
  return true
}

test('runs as a trusted worker', () => {
  assert.equal(manifest.execution, 'trusted-worker')
})

test('requires Orca 1.4.259 or newer', () => {
  const range = manifest.engines?.orca ?? ''
  const match = /^>=\s*(\d+\.\d+\.\d+)$/.exec(range)
  assert.ok(match, `engines.orca should be a ">=x.y.z" range, got "${range}"`)
  assert.ok(versionAtLeast(match[1], '1.4.259'), `engines.orca ${range} is older than 1.4.259`)
})

test('contributes exactly one isolated custom editor for .agentboard files', () => {
  const editors = manifest.contributes?.customEditors ?? []
  assert.equal(editors.length, 1)
  const [editor] = editors
  assert.deepEqual(editor.extensions, ['.agentboard'])
  assert.equal(editor.frame, 'isolated')
  assert.ok(editor.id && editor.title, 'the editor needs an id and a title')
  assert.match(editor.entry ?? '', /\.html$/)
})

test('asks for the read and own-settings capabilities, plus workspace:write to open the board in a tab', () => {
  const kinds = (manifest.capabilities ?? []).map((capability) => capability.kind).sort()
  assert.deepEqual(kinds, ['agent:read', 'history:read', 'settings:own', 'workspace:read', 'workspace:write'])
})

test('raises the version above the first read-only release', () => {
  const version = manifest.version ?? ''
  assert.match(version, /^\d+\.\d+\.\d+$/)
  assert.ok(version !== '0.1.0' && versionAtLeast(version, '0.1.0'), `version ${version} should be above 0.1.0`)
})

test('does not subscribe the worker to events (the editor listens instead)', () => {
  assert.equal(manifest.contributes?.events, undefined)
})

test('raises the version above 0.4.0, the last release with the TypeScript worker', () => {
  const version = manifest.version ?? ''
  assert.ok(version !== '0.4.0' && versionAtLeast(version, '0.4.0'), `version ${version} should be above 0.4.0`)
})

test('declares the five settings: roots, cleanup days, board file, appearance and core binary, and no default scope', () => {
  const settings = manifest.contributes?.settings ?? []
  assert.deepEqual(settings.map(({ key }) => key).sort(), ['appearance', 'boardFile', 'cleanupDays', 'coreBinary', 'roots'])
  assert.ok(settings.some((setting) => setting.key === 'coreBinary' && setting.type === 'string' && setting.default === ''),
    'coreBinary is a string setting, empty by default for ~/.local/bin/agent-board-core')
  assert.ok(settings.some((setting) => setting.key === 'appearance' && setting.default === 'app' &&
    JSON.stringify(setting.enum) === JSON.stringify(['app', 'light', 'dark'])))
  assert.ok(settings.some((setting) => setting.key === 'boardFile' && setting.type === 'string' && setting.multiline === true && setting.default === ''))

  const roots = settings.filter((setting) => setting.key === 'roots' && setting.type === 'string' && setting.multiline === true)
  assert.equal(roots.length, 1, 'one multiline string setting holds the roots')

  const days = settings.filter((setting) => setting.type === 'integer')
  assert.equal(days.length, 1, 'one integer setting holds the cleanup days')
  assert.equal(days[0].default, 7)
})
