import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createActivate } from './worker'
import { listSessions, listWorkspaces } from './adapters/host'
import { SOURCE_TIMEOUT } from './adapters/exec'
import { parseBoardScope } from './board-scope.js'
import { OPEN_BOARD_COMMAND, openBoard } from './open-board'
import { parseRootsSetting } from './model'

const HOME = '/home/example'
const PRIVATE_ROOT = `${HOME}/src/private-root`
const WORK_ROOT = `${HOME}/src/work-root`
const EXAMPLE_ROOT = `${HOME}/src/example-root`
const ROOTS = `private | private | ${PRIVATE_ROOT}\nwork | work | ${WORK_ROOT}\nexample-root | work | ~/src/example-root`
const WORKSPACES = [
  { id: 'ws-private', kind: 'folder' as const, name: 'private-root', path: PRIVATE_ROOT, branch: null, hostId: null },
  { id: 'ws-private-app', kind: 'worktree' as const, name: 'sample-app', path: `${PRIVATE_ROOT}/projects/sample-app`, branch: 'main', hostId: null },
  { id: 'ws-work', kind: 'folder' as const, name: 'work-root', path: WORK_ROOT, branch: null, hostId: null },
  { id: 'ws-work-app', kind: 'worktree' as const, name: 'work-app', path: `${WORK_ROOT}/projects/work-app`, branch: 'main', hostId: null },
  { id: 'ws-other', kind: 'folder' as const, name: 'other', path: `${HOME}/other`, branch: null, hostId: null },
  { id: 'ws-example', kind: 'folder' as const, name: 'example-root', path: EXAMPLE_ROOT, branch: null, hostId: null },
  { id: 'ws-example-app', kind: 'worktree' as const, name: 'example-project', path: `${EXAMPLE_ROOT}/projects/example-project`, branch: 'main', hostId: null }
]
const FILES: Record<string, string> = {
  [`${PRIVATE_ROOT}/data/board.agentboard`]: 'private\n',
  [`${WORK_ROOT}/data/board.agentboard`]: 'work\n',
  [`${PRIVATE_ROOT}/all.agentboard`]: '',
  [`${WORK_ROOT}/data/example.agentboard`]: ' Example-Root \r\nnotes',
  [`${WORK_ROOT}/data/second-line.agentboard`]: '\nexample-root\n'
}
const BOTH = `~/src/private-root/data/board.agentboard\n~/src/work-root/data/board.agentboard`

function fakeHost(focused: string | null) {
  const calls: { method: string; params: unknown }[] = []
  const host = {
    call: async (method: string, params: unknown) => {
      calls.push({ method, params })
      if (method === 'workspace.list') return { workspaces: WORKSPACES, truncated: false }
      if (method === 'workspace.readContext') return focused ? { workspaceId: focused, branch: 'main', displayName: '', terminals: [] } : null
      return { opened: true }
    }
  } as unknown as OrcaWorkerApi['host']
  return { host, calls, opened: () => calls.filter(({ method }) => method !== 'workspace.list' && method !== 'workspace.readContext') }
}

async function open(focused: string | null, boardFile: string) {
  const fake = fakeHost(focused)
  const result = await openBoard(fake.host, { boardFile, roots: ROOTS }, HOME, (path) => FILES[path] ?? null)
  return { result, opened: fake.opened() }
}

const parsedRoots = parseRootsSetting(ROOTS, HOME).roots
const exampleRoot = parsedRoots.find(({ name }) => name === 'example-root')!

test('the first line of a board file names its scope, or nothing for every task', () => {
  assert.deepEqual(parseBoardScope('work\n', parsedRoots), { scope: 'work', root: null, unmatched: null })
  assert.deepEqual(parseBoardScope(' Private \nnotes', parsedRoots), { scope: 'private', root: null, unmatched: null })
  assert.deepEqual(parseBoardScope('', parsedRoots), { scope: undefined, root: null, unmatched: null })
  assert.deepEqual(parseBoardScope('  \r\n', parsedRoots), { scope: undefined, root: null, unmatched: null })
})

test('a root name on the first line makes the board of that root, matched without case or surrounding spaces', () => {
  assert.deepEqual(parseBoardScope(' Example-Root \r\nnotes', parsedRoots), { scope: 'work', root: exampleRoot, unmatched: null })
  assert.deepEqual(parseBoardScope('EXAMPLE-ROOT', parsedRoots), { scope: 'work', root: exampleRoot, unmatched: null })
  const home = { name: 'example-home', kind: 'private' as const, path: `${HOME}/src/example-home` }
  assert.deepEqual(parseBoardScope('example-home\n', [home]), { scope: 'private', root: home, unmatched: null })
})

test('work and private stay scopes even when a root has that name', () => {
  const named = { name: 'work', kind: 'private' as const, path: `${HOME}/src/example-home` }
  assert.deepEqual(parseBoardScope('work\n', [named]), { scope: 'work', root: null, unmatched: null })
})

test('only the first line names the board', () => {
  assert.deepEqual(parseBoardScope('\nexample-root\n', parsedRoots), { scope: undefined, root: null, unmatched: null })
})

test('a first line that names no root shows every task and keeps the name to report it', () => {
  assert.deepEqual(parseBoardScope('elsewhere', parsedRoots), { scope: undefined, root: null, unmatched: 'elsewhere' })
  assert.deepEqual(parseBoardScope(' elsewhere \nnotes', []), { scope: undefined, root: null, unmatched: 'elsewhere' })
})

test('with a root name used twice in the setting, the first root wins', () => {
  const first = { name: 'dup', kind: 'work' as const, path: `${HOME}/src/first` }
  const second = { name: 'Dup', kind: 'private' as const, path: `${HOME}/src/second` }
  assert.deepEqual(parseBoardScope('dup', [first, second]), { scope: 'work', root: first, unmatched: null })
})

test('from a workspace of a root the command opens the board of that root before the board of its kind', async () => {
  const boards = `~/src/work-root/data/board.agentboard\n~/src/work-root/data/example.agentboard`
  for (const focused of ['ws-example', 'ws-example-app']) {
    const { result, opened } = await open(focused, boards)
    assert.equal(result, undefined)
    assert.deepEqual(opened.at(-1), { method: 'editor.open', params: { workspaceId: 'ws-work', path: 'data/example.agentboard' } }, focused)
  }
})

test('the board of another root is not taken for the focused root; its kind, then an empty board, comes first', async () => {
  // ws-work belongs to the root "work": the example-root board is not its board, the work board is.
  const boards = `~/src/work-root/data/example.agentboard\n~/src/work-root/data/board.agentboard`
  assert.deepEqual((await open('ws-work', boards)).opened.at(-1),
    { method: 'editor.open', params: { workspaceId: 'ws-work', path: 'data/board.agentboard' } })
  // ws-private has no root board and no private board here: the empty board wins over the example-root one.
  const withAll = `~/src/work-root/data/example.agentboard\n~/src/private-root/all.agentboard`
  assert.deepEqual((await open('ws-private', withAll)).opened.at(-1),
    { method: 'editor.open', params: { workspaceId: 'ws-private', path: 'all.agentboard' } })
})

test('a root name on the second line does not make a root board for the command', async () => {
  const boards = `~/src/private-root/all.agentboard\n~/src/work-root/data/second-line.agentboard`
  assert.deepEqual((await open('ws-example', boards)).opened.at(-1),
    { method: 'editor.open', params: { workspaceId: 'ws-private', path: 'all.agentboard' } })
})

test('from a work workspace the command opens the work board in its workspace', async () => {
  const { result, opened } = await open('ws-work-app', BOTH)
  assert.equal(result, undefined)
  assert.deepEqual(opened, [
    { method: 'workspace.open', params: { workspaceId: 'ws-work' } },
    { method: 'editor.open', params: { workspaceId: 'ws-work', path: 'data/board.agentboard' } }
  ])
})

test('from a private workspace the command opens the private board', async () => {
  const { opened } = await open('ws-private-app', BOTH)
  assert.deepEqual(opened.at(-1), { method: 'editor.open', params: { workspaceId: 'ws-private', path: 'data/board.agentboard' } })
})

test('outside every root, or with no focused workspace, an unscoped board wins, then the first', async () => {
  const withAll = `${BOTH}\n~/src/private-root/all.agentboard`
  assert.deepEqual((await open('ws-other', withAll)).opened.at(-1),
    { method: 'editor.open', params: { workspaceId: 'ws-private', path: 'all.agentboard' } })
  assert.deepEqual((await open(null, BOTH)).opened.at(-1),
    { method: 'editor.open', params: { workspaceId: 'ws-private', path: 'data/board.agentboard' } })
})

test('a single board file opens from anywhere, as before', async () => {
  const { opened } = await open('ws-private-app', '~/src/work-root/data/board.agentboard')
  assert.deepEqual(opened.at(-1), { method: 'editor.open', params: { workspaceId: 'ws-work', path: 'data/board.agentboard' } })
})

test('without a usable setting, or with missing files, the command says so and opens nothing', async () => {
  for (const setting of ['', 'relative/board.agentboard', '~/src/private-root/notes.md']) {
    const { result, opened } = await open('ws-work', setting)
    assert.match(String(result), /ボードのファイル/)
    assert.deepEqual(opened, [])
  }
  const missing = await open('ws-work', '~/src/missing.agentboard')
  assert.equal(missing.result, 'ボードのファイルが見つかりません')
  assert.deepEqual(missing.opened, [])
})

test('a board file outside every workspace is reported, not opened', async () => {
  const fake = fakeHost('ws-work')
  const result = await openBoard(fake.host, { boardFile: '/tmp/board.agentboard', roots: ROOTS }, HOME, () => '')
  assert.equal(result, 'ボードのファイルを含むワークスペースが Orca にありません')
  assert.deepEqual(fake.opened(), [])
})

test('the worker registers the command, which reads the settings', async () => {
  const host = mockHost({ settings: { boardFile: '', roots: ROOTS } })
  const worker = await mountWorker({
    default: createActivate({
      home: () => HOME, now: () => 0, sourceTimeoutMs: SOURCE_TIMEOUT, githubTimeoutMs: SOURCE_TIMEOUT,
      listWorktrees: async () => [], listSessions, listWorkspaces,
      readTaktProject: async () => null, readPipelineRuns: async () => null, listGoals: async () => [],
      readGitHubRepository: async () => null, readGitStatus: async () => ({ dirty: false, unpushed: 0 }),
      listPullRequests: async () => [], listLedgers: async () => [], listLaunchers: async () => [],
      readLastSnapshot: async () => null, writeLastSnapshot: async () => {},
      readTileMemory: async () => ({ numbers: {}, names: {} }), writeTileMemory: async () => {}
    })
  }, { host })
  try {
    assert.match(String(await worker.command(OPEN_BOARD_COMMAND)), /ボードのファイル/)
  } finally {
    await worker.deactivate()
  }
})
