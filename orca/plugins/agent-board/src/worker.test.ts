import { setImmediate } from 'node:timers/promises'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { createActivate } from './worker'
import { LAST_SNAPSHOT, REFRESH_WORKSPACE, RENAME_TILE, SAVE_TILE_NUMBERS, SNAPSHOT, TILE_MEMORY } from './requests.js'
import { listSessions, listWorkspaces } from './adapters/host'
import { listWorktrees } from './adapters/orca'
import { SOURCE_TIMEOUT } from './adapters/exec'
import { UnsafeTaktPathError } from './adapters/takt'
import type { Agent, BoardSnapshot, PullRequest, TaktProject, TaskLedger, TileMemory, TileNumberEntry, Workspace, Worktree } from './protocol'

const HOME = '/home/example'
const ROOT = `${HOME}/src/example-root`
const MAIN = `${ROOT}/sample-app`
const OTHER = `${ROOT}/sample-app-extra`
const NOW = Date.UTC(2026, 0, 15)

function worktree(path: string, state: 'waiting' | 'working' | 'done'): Worktree {
  return {
    path, repo: 'sample-app', kind: 'git', displayName: path.split('/').at(-1)!, branch: 'main',
    agents: [{ agent: 'claude', title: null, message: state, updatedAt: NOW, state }],
    lastActivityAt: NOW
  }
}

function history(id: string, title: string) {
  return {
    sessionId: id, title, workspaceId: id, agent: 'claude', hostId: 'local', branch: 'main',
    createdAt: NOW, updatedAt: NOW, messageCount: 2, totalTokens: 10, running: false
  }
}

function rows(snapshot: BoardSnapshot) {
  return snapshot.groups.flatMap(({ rows }) => rows)
}

const rootsSetting = 'example | work | ~/src/example-root'

function mountBoard(host: ReturnType<typeof mockHost>, overrides: Partial<Parameters<typeof createActivate>[0]>) {
  return mountWorker({
    default: createActivate({
      home: () => HOME, now: () => NOW, sourceTimeoutMs: SOURCE_TIMEOUT, githubTimeoutMs: SOURCE_TIMEOUT,
      listWorktrees: async () => [], listSessions, listWorkspaces,
      readTaktProject: async () => null, readPipelineRuns: async () => null, listGoals: async () => [],
      readGitHubRepository: async () => null, readGitStatus: async () => ({ dirty: false, unpushed: 0 }),
      listPullRequests: async () => [], listLedgers: async () => [], listLaunchers: async () => [],
      readLastSnapshot: async () => null, writeLastSnapshot: async () => {},
      readTileMemory: async () => ({ numbers: {}, names: {} }), writeTileMemory: async () => {}, ...overrides
    })
  }, { host })
}

function orcaRows(...entries: { path: string; branch: string | null; workspaceKind: string }[]) {
  return listWorktrees(async () => JSON.stringify({ result: { worktrees: entries.map((entry) => ({
    repo: 'sample-app', displayName: entry.path.split('/').at(-1), agents: [],
    lastActivityAt: NOW - 5 * 86_400_000, ...entry
  })) } }))
}

function pullRequest(repo: string, branch = 'main'): PullRequest {
  return {
    branch, url: `https://github.com/${repo}/pull/1`, state: 'open', draft: false, checks: 'success',
    changesRequested: false, completedAt: null
  }
}

test('shows an unsafe TAKT project error and keeps runs from other projects', async () => {
  const host = mockHost({
    settings: { roots: rootsSetting },
    results: { 'workspace.list': () => ({ workspaces: [], truncated: false }) }
  })
  const error = new UnsafeTaktPathError(`${ROOT}/.takt`)
  let unsafe = true
  const project: TaktProject = {
    projectPath: MAIN,
    tasks: [{
      name: 'ols-g001-e1', kind: 'running', branch: 'ols/g001-e1',
      worktreePath: null, prUrl: null, startedAt: NOW, completedAt: null
    }]
  }
  const worker = await mountBoard(host, {
    listWorktrees: async () => [worktree(MAIN, 'working')],
    readTaktProject: async (path) => {
      if (unsafe && path === ROOT) throw error
      return path === MAIN ? project : null
    }
  })
  try {
    const rejected = await worker.request(SNAPSHOT, { scope: 'all' })
    assert.deepEqual(rejected.errors, [{ source: 'takt', message: error.message }])
    assert.deepEqual(rows(rejected)[0].row.taktRuns.map(({ name }) => name), ['ols-g001-e1'])

    unsafe = false
    const recovered = await worker.request(SNAPSHOT, { scope: 'all' })
    assert.deepEqual(recovered.errors, [])
    assert.deepEqual(rows(recovered)[0].row.taktRuns.map(({ name }) => name), ['ols-g001-e1'])
  } finally {
    await worker.deactivate()
  }
})

test('keeps the last snapshot for a board that opens, and has none before the first refresh', async () => {
  const host = mockHost({
    settings: { roots: rootsSetting },
    results: { 'workspace.list': () => ({ workspaces: [], truncated: false }) }
  })
  const worker = await mountBoard(host, { listWorktrees: async () => [worktree(MAIN, 'working')] })
  try {
    assert.equal(await worker.request(LAST_SNAPSHOT, {}), null)
    const first = await worker.request(SNAPSHOT, { scope: 'all' })
    assert.deepEqual(await worker.request(LAST_SNAPSHOT, {}), first)
    const second = await worker.request(SNAPSHOT, { scope: 'fast' })
    assert.deepEqual(await worker.request(LAST_SNAPSHOT, {}), second)
  } finally {
    await worker.deactivate()
  }
})

test('a restarted worker hands over the snapshot the previous one left, and leaves every fresh one for the next', async () => {
  const host = mockHost({
    settings: { roots: rootsSetting },
    results: { 'workspace.list': () => ({ workspaces: [], truncated: false }) }
  })
  const stored = { tiles: [], roots: [], pinned: [], groups: [], appearance: 'app', updatedAt: NOW - 600_000, errors: [] } as BoardSnapshot
  const written: BoardSnapshot[] = []
  let reads = 0
  const worker = await mountBoard(host, {
    listWorktrees: async () => [worktree(MAIN, 'working')],
    readLastSnapshot: async () => { reads += 1; return stored },
    writeLastSnapshot: async (_path, snapshot) => { written.push(snapshot) }
  })
  try {
    assert.deepEqual(await worker.request(LAST_SNAPSHOT, {}), stored)
    assert.deepEqual(await worker.request(LAST_SNAPSHOT, {}), stored)
    assert.equal(reads, 1)
    const fresh = await worker.request(SNAPSHOT, { scope: 'all' })
    await setImmediate()
    assert.deepEqual(written.at(-1), fresh)
    assert.deepEqual(await worker.request(LAST_SNAPSHOT, {}), fresh)
  } finally {
    await worker.deactivate()
  }
})

test('a snapshot that differs from the last one kept only in its time is not written again', async () => {
  const host = mockHost({
    settings: { roots: rootsSetting },
    results: { 'workspace.list': () => ({ workspaces: [], truncated: false }) }
  })
  const written: BoardSnapshot[] = []
  let state: 'working' | 'waiting' = 'working'
  let now = NOW
  const worker = await mountBoard(host, {
    now: () => now,
    listWorktrees: async () => [worktree(MAIN, state)],
    writeLastSnapshot: async (_path, snapshot) => { written.push(snapshot) }
  })
  try {
    await worker.request(SNAPSHOT, { scope: 'all' })
    await setImmediate()
    now += 15_000
    await worker.request(SNAPSHOT, { scope: 'all' })
    await setImmediate()
    assert.equal(written.length, 1)
    state = 'waiting'
    now += 15_000
    const changed = await worker.request(SNAPSHOT, { scope: 'all' })
    await setImmediate()
    assert.equal(written.length, 2)
    assert.deepEqual(written.at(-1), changed)
  } finally {
    await worker.deactivate()
  }
})

test('a snapshot that cannot be written shows as an error of its own and the board keeps working', async () => {
  const host = mockHost({
    settings: { roots: rootsSetting },
    results: { 'workspace.list': () => ({ workspaces: [], truncated: false }) }
  })
  let fail = true
  const worker = await mountBoard(host, {
    listWorktrees: async () => [worktree(MAIN, 'working')],
    writeLastSnapshot: async () => { if (fail) throw new Error('example disk full') }
  })
  try {
    await worker.request(SNAPSHOT, { scope: 'all' })
    await setImmediate()
    const failed = await worker.request(SNAPSHOT, { scope: 'all' })
    assert.equal(failed.errors.find(({ source }) => source === 'last snapshot')?.message.includes('example disk full'), true)
    assert.equal(rows(failed).length > 0, true)
    fail = false
    await setImmediate()
    await worker.request(SNAPSHOT, { scope: 'all' })
    await setImmediate()
    const recovered = await worker.request(SNAPSHOT, { scope: 'all' })
    assert.equal(recovered.errors.some(({ source }) => source === 'last snapshot'), false)
  } finally {
    await worker.deactivate()
  }
})

test('a failed TAKT read keeps its last runs, and a failed git read leaves git unknown', async () => {
  const host = mockHost({
    settings: { roots: rootsSetting },
    results: { 'workspace.list': () => ({ workspaces: [], truncated: false }) }
  })
  let failing = false
  const project: TaktProject = {
    projectPath: MAIN,
    tasks: [{
      name: 'ols-g001-e1', kind: 'running', branch: 'ols/g001-e1',
      worktreePath: null, prUrl: null, startedAt: NOW, completedAt: null
    }]
  }
  const worker = await mountBoard(host, {
    listWorktrees: async () => [worktree(MAIN, 'working')],
    readTaktProject: async (path) => {
      if (failing) throw new Error('takt list failed')
      return path === MAIN ? project : null
    },
    readGitStatus: async () => {
      if (failing) throw new Error('git failed (128)')
      return { dirty: true, unpushed: 2 }
    }
  })
  try {
    const first = await worker.request(SNAPSHOT, { scope: 'all' })
    assert.deepEqual(rows(first)[0].row.taktRuns.map(({ name }) => name), ['ols-g001-e1'])

    failing = true
    const failed = await worker.request(SNAPSHOT, { scope: 'all' })
    const row = rows(failed).find(({ row }) => row.path === MAIN)?.row
    assert.deepEqual(row?.taktRuns.map(({ name }) => name), ['ols-g001-e1'])
    assert.equal(row?.git, null)
    const sources = failed.errors.map(({ source }) => source).sort()
    assert.deepEqual(sources, ['git', 'takt'])
    assert.ok(failed.errors.find(({ source }) => source === 'git')?.message.includes(MAIN))
  } finally {
    await worker.deactivate()
  }
})

test('keeps tile numbers per view and names given on the board, writing the whole memory each time', async () => {
  const host = mockHost({ settings: { roots: rootsSetting }, results: { 'workspace.list': () => ({ workspaces: [], truncated: false }) } })
  const written: TileMemory[] = []
  let reads = 0
  const worker = await mountBoard(host, {
    readTileMemory: async () => {
      reads += 1
      return { numbers: { old: [['pane-old', 2, 1]] }, names: {} }
    },
    writeTileMemory: async (_path, memory) => { written.push(memory) }
  })
  const invalid = (error: unknown) => (error as { code?: string }).code === 'invalid_params'
  try {
    assert.deepEqual(await worker.request(TILE_MEMORY, {}), { numbers: { old: [['pane-old', 2, 1]] }, names: {} })
    const entries: TileNumberEntry[] = [['pane-a', 1, NOW], ['pane-b', 3, NOW]]
    await worker.request(SAVE_TILE_NUMBERS, { view: 'all', numbers: entries })
    assert.equal(await worker.request(RENAME_TILE, { key: 'pane-a', name: '  ログイン\n修正 ' }), 'ログイン 修正')
    const memory = await worker.request(TILE_MEMORY, {})
    assert.deepEqual(memory.numbers, { old: [['pane-old', 2, 1]], all: entries })
    assert.deepEqual(memory.names, { 'pane-a': { name: 'ログイン 修正', savedAt: NOW } })
    assert.deepEqual(written.at(-1), memory)
    assert.equal(await worker.request(RENAME_TILE, { key: 'pane-a', name: '' }), null, 'an empty name takes it away')
    assert.deepEqual(written.at(-1)?.names, {})
    assert.equal(reads, 1, 'the file is read once')

    await assert.rejects(worker.request(SAVE_TILE_NUMBERS, { view: 'all', numbers: [['pane-a', 'one', NOW]] as never }), invalid)
    await assert.rejects(worker.request(RENAME_TILE, { key: '', name: 'x' }), invalid)
    await assert.rejects(worker.request(RENAME_TILE, { key: 'pane-a', name: 3 as never }), invalid)
    assert.equal(written.length, 3)
  } finally {
    await worker.deactivate()
  }
})

test('reads PRs with the root\'s gh config folder first, falls back to the other accounts, and names a repository none can read', async () => {
  const other = '/home/example/src/example-other'
  const folder = `${HOME}/.config/gh-example`
  const host = mockHost({
    settings: { roots: `${rootsSetting}\nother | work | ${other} | ~/.config/gh-example` },
    results: { 'workspace.list': () => ({ workspaces: [], truncated: false }) }
  })
  const calls: [string, string | undefined][] = []
  // Inside the work root: the root itself is a personal repository, a project is a work one, a third no account reads.
  const repoOf = new Map([[other, 'example-org/personal-app'], [`${other}/work-app`, 'example-org/work-app'],
    [`${other}/lost-app`, 'example-org/lost-app'], [MAIN, 'example-org/sample-app']])
  const readable = new Map([['example-org/personal-app', undefined], ['example-org/work-app', folder], ['example-org/sample-app', undefined]])
  const worker = await mountBoard(host, {
    listWorktrees: async () => [...repoOf.keys()].map((path) => worktree(path, 'working')),
    readGitHubRepository: async (path) => repoOf.get(path) ?? null,
    listPullRequests: async (repo, ghConfigDir) => {
      calls.push([repo, ghConfigDir])
      if (!readable.has(repo) || readable.get(repo) !== ghConfigDir) throw new Error('gh failed (1)')
      return []
    }
  })
  try {
    const first = await worker.request(SNAPSHOT, { scope: 'all' })
    const byRepo = (repo: string) => calls.filter(([name]) => name === repo).map(([, dir]) => dir)
    assert.deepEqual(byRepo('example-org/work-app'), [folder], 'the root\'s folder goes first')
    assert.deepEqual(byRepo('example-org/personal-app'), [folder, undefined], 'then the usual gh')
    assert.deepEqual(byRepo('example-org/sample-app'), [undefined])
    assert.deepEqual(byRepo('example-org/lost-app'), [folder, undefined])
    assert.deepEqual(first.errors.filter(({ source }) => source === 'github').map(({ message }) => message),
      ['example-org/lost-app: gh failed (1)'])

    calls.length = 0
    await worker.request(SNAPSHOT, { scope: 'slow' })
    assert.deepEqual(calls.filter(([name]) => name === 'example-org/personal-app').map(([, dir]) => dir), [undefined],
      'the account that worked is tried first next time')
  } finally {
    await worker.deactivate()
  }
})

test('keeps other sources, caches slow data, and updates the same worker through agent changes and workspace creation and removal', async () => {
  const repository = 'example-org/sample-app'
  let worktrees = [worktree(MAIN, 'working')]
  let workspaces: Workspace[] = [{ id: 'list-main', path: MAIN }]
  let mainTitle = 'Initial conversation'
  const host = mockHost({
    settings: { roots: rootsSetting, defaultScope: 'work', appearance: 'light' },
    results: {
      'workspace.list': () => ({
        workspaces: workspaces.map((ws) => ({ ...ws, kind: 'worktree', name: 'sample-app', branch: 'main', hostId: 'local' })),
        truncated: false
      }),
      'agent.listSessions': ({ workspaceId }: { workspaceId: string }) => {
        if (!workspaces.some(({ id }) => id === workspaceId)) throw hostError('action_failed', 'no workspace has this id')
        return { sessions: [history(workspaceId, workspaceId === 'list-other' ? 'Other conversation' : mainTitle)], truncated: false }
      }
    }
  })
  const ghCalls: string[] = []
  const gitCalls: string[] = []
  const taktCalls: string[] = []
  let dirty = false
  let pullRequests: PullRequest[] = []
  const worker = await mountBoard(host, {
    listWorktrees: async () => worktrees,
    readTaktProject: async (path) => { taktCalls.push(path); return null },
    sourceTimeoutMs: 20, listGoals: () => new Promise<never>(() => {}),
    readGitHubRepository: async () => repository,
    readGitStatus: async (path) => { gitCalls.push(path); return { dirty, unpushed: 0 } },
    listPullRequests: async (repo) => { ghCalls.push(repo); return pullRequests }
  })
  try {
    const initial = await worker.request(SNAPSHOT, { scope: 'all' })
    // A default scope left in the saved settings is no longer read into the snapshot.
    assert.equal('defaultScope' in initial, false)
    assert.equal(initial.appearance, 'light')
    assert.equal(initial.pinned[0].row.path, ROOT)
    // The quota files are no longer read.
    assert.equal('quota' in initial, false)
    assert.deepEqual(initial.errors, [{ source: 'ols', message: 'ols timed out' }])
    assert.deepEqual(host.callsOf('workspace.list'), [{ includeStatus: true }])
    assert.deepEqual(host.callsOf('agent.listSessions'), [{ workspaceId: 'list-main', limit: 200 }])
    assert.equal(rows(initial)[0].group, 'active')
    assert.equal(rows(initial)[0].row.sessions[0].title, 'Initial conversation')
    assert.deepEqual(taktCalls.sort(), [ROOT, MAIN].sort())

    // Orca's event ID can differ from the history API's workspace list ID.
    const target = { workspaceId: 'event-main', workspaceListId: 'list-main' }
    worktrees = [worktree(MAIN, 'waiting')]
    mainTitle = 'Updated conversation'
    const changed = await worker.request(REFRESH_WORKSPACE, target)
    assert.equal(rows(changed)[0].group, 'attention')
    assert.equal(rows(changed)[0].summary.agent?.message, 'waiting')
    assert.deepEqual(rows(changed)[0].row.sessions.map(({ title }) => title), ['Updated conversation'])
    assert.deepEqual(host.callsOf('agent.listSessions').at(-1), { workspaceId: 'list-main', limit: 200 })

    worktrees = [...worktrees, worktree(OTHER, 'done')]
    workspaces = [...workspaces, { id: 'list-other', path: OTHER }]
    const created = await worker.request(REFRESH_WORKSPACE, { workspaceId: 'event-other', path: OTHER })
    assert.deepEqual(rows(created).map(({ row }) => row.path), [MAIN, OTHER])
    assert.deepEqual(host.callsOf('agent.listSessions').at(-1), { workspaceId: 'list-other', limit: 200 })
    assert.equal(rows(created)[0].row.sessions[0].title, 'Updated conversation')

    workspaces = workspaces.filter(({ id }) => id !== 'list-main')
    // The host list can reflect removal before CLI worktree enumeration catches up.
    const historyCalls = host.callsOf('agent.listSessions').length
    const removed = await worker.request(REFRESH_WORKSPACE, { ...target, path: MAIN })
    assert.deepEqual(rows(removed).map(({ row }) => row.path), [OTHER])
    assert.ok(rows(removed).every(({ row }) => row.sessions.every(({ workspaceId }) => workspaceId !== 'list-main')))
    assert.equal(host.callsOf('agent.listSessions').length, historyCalls)
    assert.ok(removed.errors.every(({ source }) => source !== 'history'))
    assert.deepEqual(taktCalls.sort(), [ROOT, MAIN].sort())
    assert.deepEqual(ghCalls, [repository])
    assert.deepEqual(gitCalls, [MAIN])

    const slow = await worker.request(SNAPSHOT, { scope: 'slow' })
    assert.deepEqual(rows(slow).map(({ row }) => row.path), [OTHER])
    assert.deepEqual(gitCalls, [MAIN, OTHER])
    assert.deepEqual(taktCalls.sort(), [ROOT, MAIN].sort())
    assert.deepEqual(ghCalls, [repository, repository])

    worktrees = [worktree(OTHER, 'working'), worktree(MAIN, 'working')]
    workspaces = [...workspaces, { id: 'list-main', path: MAIN }]
    const failedPr: PullRequest = { ...pullRequest(repository), checks: 'failure' }
    dirty = true
    pullRequests = [failedPr]
    const fast = await worker.request(SNAPSHOT, { scope: 'fast' })
    assert.deepEqual(rows(fast).map(({ group }) => group), ['active', 'active'])
    const cached = rows(fast).find(({ row }) => row.path === OTHER)
    assert.equal(cached?.row.pr, null)
    assert.deepEqual(cached.row.git, { dirty: false, unpushed: 0 })
    assert.equal(ghCalls.length, 2)
    assert.equal(gitCalls.length, 2)
    const updated = await worker.request(SNAPSHOT, { scope: 'slow' })
    const refreshed = rows(updated).find(({ row }) => row.path === OTHER)
    assert.equal(refreshed?.group, 'attention')
    assert.deepEqual(refreshed.row.pr, failedPr)
    assert.deepEqual(refreshed.row.git, { dirty: true, unpushed: 0 })
    assert.equal(ghCalls.length, 3, 'two worktrees of one repository share one gh request per refresh')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('matches a short PR branch to the Orca ref before grouping, cleanup and display', async () => {
  const repo = 'example-org/sample-app'
  const basePr = pullRequest(repo, 'feature/x')
  let pr: PullRequest = { ...basePr, checks: 'failure' }
  const worker = await mountBoard(mockHost({ settings: { roots: rootsSetting, cleanupDays: 3 } }), {
    listWorktrees: () => orcaRows({ path: MAIN, branch: 'refs/heads/feature/x', workspaceKind: 'git' }),
    readGitHubRepository: async () => repo,
    listPullRequests: async () => [pr]
  })
  try {
    const [attention] = rows(await worker.request(SNAPSHOT, { scope: 'all' }))
    assert.equal(attention.row.branch, 'feature/x')
    assert.equal(attention.row.pr?.url, basePr.url)
    assert.equal(attention.group, 'attention')

    pr = basePr
    const [open] = rows(await worker.request(SNAPSHOT, { scope: 'slow' }))
    assert.equal(open.group, 'idle')
    assert.equal(open.row.pr?.state, 'open')
    assert.equal(open.cleanupCandidate, false)

    pr = { ...basePr, state: 'closed' }
    const [closed] = rows(await worker.request(SNAPSHOT, { scope: 'slow' }))
    assert.equal(closed.cleanupCandidate, true)
  } finally {
    await worker.deactivate()
  }
})

test('folder workspaces remain visible and searched for TAKT but skip git and GitHub', async () => {
  const gitCalls: string[] = []
  const githubCalls: string[] = []
  const repositories: string[] = []
  const taktCalls: string[] = []
  const worker = await mountBoard(mockHost({ settings: { roots: rootsSetting } }), {
    listWorktrees: () => orcaRows({ path: ROOT, branch: null, workspaceKind: 'folder-workspace' },
      { path: MAIN, branch: 'main', workspaceKind: 'git' }),
    readTaktProject: async (path) => { taktCalls.push(path); return null },
    readGitStatus: async (path) => {
      gitCalls.push(path)
      if (path === ROOT) throw new Error('not a git repository')
      return { dirty: false, unpushed: 0 }
    },
    readGitHubRepository: async (path) => {
      githubCalls.push(path)
      if (path === ROOT) throw new Error('not a git repository')
      return 'example-org/sample-app'
    },
    listPullRequests: async (repo) => { repositories.push(repo); return [] }
  })
  try {
    const result = await worker.request(SNAPSHOT, { scope: 'all' })
    assert.equal(result.pinned[0].row.path, ROOT)
    assert.equal(rows(result)[0].row.path, MAIN)
    assert.deepEqual(taktCalls.sort(), [ROOT, MAIN].sort())
    assert.deepEqual(gitCalls, [MAIN])
    assert.deepEqual(githubCalls, [MAIN])
    assert.deepEqual(repositories, ['example-org/sample-app'])
    assert.ok(result.errors.every(({ source }) => source !== 'git' && source !== 'github'))
  } finally {
    await worker.deactivate()
  }
})

test('history errors persist across other workspace updates and clear on recovery or removal', async () => {
  let workspaces = [
    { id: 'list-main', path: MAIN, kind: 'worktree', name: 'sample-app', branch: 'main', hostId: 'local' },
    { id: 'list-other', path: OTHER, kind: 'worktree', name: 'sample-app-extra', branch: 'main', hostId: 'local' }
  ]
  let fails = true
  const host = mockHost({
    settings: { roots: rootsSetting },
    results: {
      'workspace.list': () => ({ workspaces, truncated: false }),
      'agent.listSessions': ({ workspaceId }: { workspaceId: string }) => {
        if (!workspaces.some(({ id }) => id === workspaceId)) throw hostError('action_failed', 'no workspace has this id')
        if (workspaceId === 'list-main' && fails) throw hostError('action_failed', 'example history unavailable')
        return { sessions: [history(workspaceId, 'Example conversation')], truncated: false }
      }
    }
  })
  const worker = await mountBoard(host, { listWorktrees: async () => workspaces.map(({ path }) => worktree(path, 'working')) })
  const main = { workspaceId: 'list-main', limit: 200 }
  const other = { workspaceId: 'list-other', limit: 200 }
  const failure = { source: 'history', message: 'example history unavailable' }
  try {
    assert.deepEqual((await worker.request(SNAPSHOT, { scope: 'all' })).errors, [failure])
    const updatedOther = await worker.request(REFRESH_WORKSPACE, other)
    assert.deepEqual(updatedOther.errors, [failure])
    assert.equal(rows(updatedOther).find(({ row }) => row.path === OTHER)?.row.sessions[0].title, 'Example conversation')

    fails = false
    const recoveredMain = await worker.request(REFRESH_WORKSPACE, main)
    assert.deepEqual(recoveredMain.errors, [])
    assert.equal(rows(recoveredMain).find(({ row }) => row.path === MAIN)?.row.sessions[0].title, 'Example conversation')

    fails = true
    assert.deepEqual((await worker.request(REFRESH_WORKSPACE, main)).errors, [failure])
    const allWorkspaces = workspaces
    workspaces = workspaces.filter(({ id }) => id !== 'list-main')
    const removed = await worker.request(REFRESH_WORKSPACE, main)
    assert.deepEqual(removed.errors, [])
    assert.deepEqual(rows(removed).map(({ row }) => row.path), [OTHER])

    workspaces = allWorkspaces
    assert.deepEqual((await worker.request(SNAPSHOT, { scope: 'fast' })).errors, [failure])
    workspaces = workspaces.filter(({ id }) => id !== 'list-main')
    assert.deepEqual((await worker.request(SNAPSHOT, { scope: 'fast' })).errors, [])
  } finally {
    await worker.deactivate()
  }
})

for (const firstListFails of [false, true]) {
  test(`workspace removal is idempotent with a stale worktree list (initial list fails: ${firstListFails})`, async () => {
    const target = { workspaceId: 'event-main', workspaceListId: 'list-main', path: MAIN, removed: true } as const
    const makeWorkspace = (id: string, path: string) => ({
      id, path, kind: 'worktree', name: 'sample-app', branch: 'main', hostId: 'local'
    })
    let failNextList = firstListFails
    let deleted = false
    const host = mockHost({
      settings: { roots: rootsSetting },
      results: {
        'workspace.list': () => {
          if (failNextList) {
            failNextList = false
            throw hostError('action_failed', 'Example workspace list unavailable')
          }
          const other = makeWorkspace('list-other', OTHER)
          return { workspaces: deleted ? [other] : [makeWorkspace(target.workspaceListId, MAIN), other], truncated: false }
        },
        'agent.listSessions': ({ workspaceId }: { workspaceId: string }) => {
          if (workspaceId !== 'list-other' && (deleted || workspaceId !== target.workspaceListId)) {
            throw hostError('action_failed', 'no workspace has this id')
          }
          return { sessions: [history(workspaceId, 'Example conversation')], truncated: false }
        }
      }
    })
    const worker = await mountBoard(host, {
      listWorktrees: async () => [worktree(MAIN, 'working'), worktree(OTHER, 'working')]
    })
    try {
      const initial = await worker.request(SNAPSHOT, { scope: 'all' })
      const main = rows(initial).find(({ row }) => row.path === MAIN)
      assert.ok(main)
      assert.deepEqual(main.row.sessions.map(({ workspaceId }) => workspaceId),
        firstListFails ? [] : [target.workspaceListId])
      const historyCalls = host.callsOf('agent.listSessions').length

      deleted = true
      for (let notification = 0; notification < 2; notification += 1) {
        const result = await worker.request(REFRESH_WORKSPACE, target)
        const [other] = rows(result)
        assert.deepEqual(rows(result).map(({ row }) => row.path), [OTHER])
        assert.deepEqual(other.row.sessions.map(({ workspaceId }) => workspaceId), firstListFails ? [] : ['list-other'])
        assert.equal(host.callsOf('agent.listSessions').length, historyCalls)
        assert.deepEqual(result.errors, [])
      }
    } finally {
      await worker.deactivate()
    }
  })
}

test('uses configured cleanup days and defaults to seven days in worker snapshots', async () => {
  for (const cleanupDays of [undefined, 3]) {
    const host = mockHost({ settings: { roots: rootsSetting, ...(cleanupDays === undefined ? {} : { cleanupDays }) } })
    const worker = await mountBoard(host, {
      listWorktrees: async () => [{
        ...worktree(MAIN, 'done'), agents: [], lastActivityAt: NOW - 4 * 86_400_000
      }]
    })
    try {
      const [entry] = rows(await worker.request(SNAPSHOT, { scope: 'all' }))
      assert.equal(entry.group, 'idle')
      assert.equal(entry.cleanupCandidate, cleanupDays === 3)
    } finally {
      await worker.deactivate()
    }
  }
})

test('matches PR URLs and groups separately for two repositories on the same branch', async () => {
  const mainRepo = 'example-org/sample-app'
  const otherRepo = 'example-org/sample-app-extra'
  const failed = { ...pullRequest(mainRepo), checks: 'failure' as const }
  const passed = pullRequest(otherRepo)
  const calls: string[] = []
  const worker = await mountBoard(mockHost({ settings: { roots: rootsSetting } }), {
    listWorktrees: async () => [MAIN, OTHER].map((path) => ({ ...worktree(path, 'done'), agents: [] })),
    readGitHubRepository: async (path) => path === MAIN ? mainRepo : otherRepo,
    listPullRequests: async (repo) => { calls.push(repo); return repo === mainRepo ? [failed] : [passed] }
  })
  try {
    const snapshot = await worker.request(SNAPSHOT, { scope: 'all' })
    assert.deepEqual(calls.sort(), [mainRepo, otherRepo].sort())
    assert.deepEqual(rows(snapshot).map(({ row, group }) => [row.path, row.pr?.url, group]),
      [[MAIN, failed.url, 'attention'], [OTHER, passed.url, 'idle']])
  } finally {
    await worker.deactivate()
  }
})

test('fast refresh replaces the TAKT state and progress for the same run', async () => {
  const task = (kind: string, iteration: number): TaktProject => ({
    projectPath: MAIN,
    tasks: [{
      name: 'ols-g001-e1', kind, branch: 'ols/g001-e1', worktreePath: null, prUrl: null,
      startedAt: NOW - 60_000, completedAt: kind === 'completed' ? NOW : null,
      progress: { status: kind, iteration, current: null, elapsedMs: iteration * 1000, mainline: [] }
    }]
  })
  let next = task('running', 1)
  const worker = await mountBoard(mockHost({ settings: { roots: rootsSetting } }), {
    listWorktrees: async () => [{ ...worktree(MAIN, 'done'), agents: [] }],
    readTaktProject: async (path) => path === MAIN ? next : null
  })
  try {
    const [before] = rows(await worker.request(SNAPSHOT, { scope: 'all' }))
    next = task('completed', 2)
    const [after] = rows(await worker.request(SNAPSHOT, { scope: 'fast' }))
    assert.equal(before.group, 'active')
    assert.equal(before.row.taktRuns[0].progress?.iteration, 1)
    assert.equal(after.group, 'recent')
    assert.equal(after.row.taktRuns[0].key, before.row.taktRuns[0].key)
    assert.equal(after.row.taktRuns[0].kind, 'completed')
    assert.equal(after.row.taktRuns[0].progress?.iteration, 2)
  } finally {
    await worker.deactivate()
  }
})

// Task ledgers written by bin/agent-task for agents started in the root workspace's terminal tabs.
const LOGIN = `${ROOT}/worktrees/example-project/login-fix`

function rootPane(paneKey: string): Agent {
  return { agent: 'claude', state: 'working', title: null, message: null, updatedAt: NOW, paneKey, channel: 'terminal', parentPaneKey: null }
}

function rootWorkspace(agents: Agent[]): Worktree {
  return { path: ROOT, repo: 'example-root', kind: 'folder', displayName: 'example-root', branch: null, agents, lastActivityAt: NOW }
}

function taskLedger(paneKey: string, overrides: Partial<TaskLedger> = {}): TaskLedger {
  return {
    paneKey, terminalHandle: 'term_example', root: ROOT, project: 'example-project', slug: 'login-fix', name: 'Login fix',
    worktreePath: LOGIN, branch: 'login-fix', agent: 'claude', createdAt: new Date(NOW).toISOString(), endedAt: null, ...overrides
  }
}

const allRows = (snapshot: BoardSnapshot) => [...snapshot.pinned, ...rows(snapshot)]

function ledgerHost() {
  return mockHost({
    settings: { roots: rootsSetting },
    results: { 'workspace.list': () => ({ workspaces: [], truncated: false }) }
  })
}

test('task ledgers name agent tiles, and their worktrees are read for git and GitHub', async () => {
  const gitCalls: string[] = []
  const githubCalls: string[] = []
  const ledgerHomes: string[] = []
  const worker = await mountBoard(ledgerHost(), {
    listWorktrees: async () => [rootWorkspace([rootPane('tab-1:leaf-1'), rootPane('tab-1:leaf-9')])],
    listLedgers: async (home: string) => { ledgerHomes.push(home); return [taskLedger('tab-1:leaf-1')] },
    readGitStatus: async (path) => { gitCalls.push(path); return { dirty: true, unpushed: 1 } },
    readGitHubRepository: async (path) => { githubCalls.push(path); return path === LOGIN ? 'example-org/example-project' : null },
    listPullRequests: async () => [pullRequest('example-org/example-project', 'login-fix')]
  })
  try {
    const snapshot = await worker.request(SNAPSHOT, { scope: 'all' })
    assert.ok(ledgerHomes.length > 0 && ledgerHomes.every((home) => home === HOME))
    const task = snapshot.tiles.find(({ row }) => row.path === LOGIN)
    assert.ok(task, 'the ledger names the tile')
    assert.equal(task.row.name, 'Login fix')
    assert.equal(task.row.kind, 'work')
    assert.deepEqual(task.row.agents.map(({ paneKey }) => paneKey), ['tab-1:leaf-1'])
    assert.deepEqual(snapshot.pinned[0].row.agents, [])
    assert.ok(snapshot.tiles.some(({ row }) => row.key === 'tab-1:leaf-9'))
    assert.ok(gitCalls.includes(LOGIN))
    assert.ok(githubCalls.includes(LOGIN))
    assert.deepEqual(task.row.git, { dirty: true, unpushed: 1 })
    assert.equal(task.row.pr?.branch, 'login-fix')
    assert.deepEqual(snapshot.errors, [])
  } finally {
    await worker.deactivate()
  }
})

test('a failed ledger read is reported as its own source, keeps the last ledgers and leaves the other rows', async () => {
  let failing = false
  const worker = await mountBoard(ledgerHost(), {
    listWorktrees: async () => [rootWorkspace([rootPane('tab-1:leaf-1')]), worktree(MAIN, 'working')],
    listLedgers: async () => {
      if (failing) throw new Error('example ledger failure')
      return [taskLedger('tab-1:leaf-1')]
    }
  })
  try {
    const first = await worker.request(SNAPSHOT, { scope: 'all' })
    assert.ok(first.tiles.some(({ row }) => row.path === LOGIN))

    failing = true
    const failed = await worker.request(SNAPSHOT, { scope: 'fast' })
    assert.deepEqual(failed.errors.map(({ source }) => source), ['ledger'])
    assert.match(failed.errors[0].message, /example ledger failure/)
    assert.ok(allRows(failed).some(({ row }) => row.path === MAIN), 'the other sources still show')
    const kept = failed.tiles.find(({ row }) => row.path === LOGIN)
    assert.ok(kept, 'the last ledgers are kept')
    assert.deepEqual(kept.row.agents.map(({ paneKey }) => paneKey), ['tab-1:leaf-1'])

    failing = false
    assert.deepEqual((await worker.request(SNAPSHOT, { scope: 'fast' })).errors, [])
  } finally {
    await worker.deactivate()
  }
})

test('unreadable ledger files are named in an error while the readable ones still show', async () => {
  let skip = true
  const worker = await mountBoard(ledgerHost(), {
    listWorktrees: async () => [rootWorkspace([])],
    listLedgers: async (_home: string, _env: unknown, onSkip: (file: string, error: unknown) => void) => {
      if (skip) onSkip('bad.json', new Error('broken'))
      return [taskLedger('tab-1:leaf-1')]
    }
  })
  try {
    const snapshot = await worker.request(SNAPSHOT, { scope: 'all' })
    assert.deepEqual(snapshot.errors.map(({ source }) => source), ['ledger'])
    const [error] = snapshot.errors
    assert.ok(error, 'the skipped file is reported')
    assert.match(error.message, /bad\.json/)
    assert.ok(allRows(snapshot).some(({ row }) => row.path === LOGIN))
    skip = false
    assert.deepEqual((await worker.request(SNAPSHOT, { scope: 'fast' })).errors, [])
  } finally {
    await worker.deactivate()
  }
})

test('an agent appearing in the root is tied to its ledger when only that workspace is refreshed', async () => {
  let agents: Agent[] = []
  let ledgers: TaskLedger[] = []
  const worker = await mountBoard(mockHost({
    settings: { roots: rootsSetting },
    results: {
      'workspace.list': () => ({
        workspaces: [{ id: 'ws-root', path: ROOT, kind: 'folder', name: 'example-root', branch: null, hostId: 'local' }],
        truncated: false
      }),
      'agent.listSessions': () => ({ sessions: [], truncated: false })
    }
  }), {
    listWorktrees: async () => [rootWorkspace(agents)],
    listLedgers: async () => ledgers
  })
  try {
    await worker.request(SNAPSHOT, { scope: 'all' })
    agents = [rootPane('tab-1:leaf-1')]
    ledgers = [taskLedger('tab-1:leaf-1')]
    const refreshed = await worker.request(REFRESH_WORKSPACE, { workspaceId: 'ws-root', path: ROOT })
    const task = refreshed.tiles.find(({ row }) => row.path === LOGIN)
    assert.ok(task, 'the ledger is read again on a workspace refresh')
    assert.deepEqual(task.row.agents.map(({ paneKey }) => paneKey), ['tab-1:leaf-1'])
    assert.deepEqual(refreshed.pinned[0].row.agents, [])

    agents = []
    const stopped = await worker.request(REFRESH_WORKSPACE, { workspaceId: 'ws-root', path: ROOT })
    const remaining = rows(stopped).find(({ row }) => row.path === LOGIN)
    assert.ok(remaining, 'the worktree remains after the agent leaves')
    assert.equal(remaining.row.name, 'Login fix')
    assert.deepEqual(remaining.row.agents, [])
  } finally {
    await worker.deactivate()
  }
})

for (const state of ['working', 'done'] as const) {
  test(`a ledger task retains activity after its ${state} agent disappears from the same worker`, async () => {
    const hour = 3_600_000
    const day = 24 * hour
    const observedAt = NOW - hour
    const pane = 'tab-1:leaf-1'
    let now = NOW
    let agents: Agent[] = [{ ...rootPane(pane), state, updatedAt: observedAt }]
    const worker = await mountBoard(ledgerHost(), {
      now: () => now,
      listWorktrees: async () => [rootWorkspace(agents)],
      listLedgers: async () => [taskLedger(pane, { createdAt: new Date(NOW - 30 * day).toISOString() })],
      readGitHubRepository: async (path) => path === LOGIN ? 'example-org/example-project' : null
    })
    const task = async () => {
      const snapshot = await worker.request(SNAPSHOT, { scope: 'all' })
      const entry = [...snapshot.tiles, ...rows(snapshot)].find(({ row }) => row.path === LOGIN)
      assert.ok(entry)
      return entry
    }
    try {
      const active = await task()
      assert.deepEqual(active.row.agents.map(({ paneKey }) => paneKey), [pane])
      assert.equal(active.row.lastActivityAt, observedAt)

      agents = []
      const ended = await task()
      assert.equal(ended.row.name, 'Login fix')
      assert.deepEqual(ended.row.agents, [])
      assert.equal(ended.row.lastActivityAt, observedAt)
      assert.equal(ended.row.completedAt, state === 'done' ? observedAt : null)
      assert.equal(ended.group, state === 'done' ? 'recent' : 'idle')
      assert.equal(ended.row.prKnown, true)
      assert.deepEqual(ended.row.git, { dirty: false, unpushed: 0 })
      assert.equal(ended.cleanupCandidate, false)

      if (state === 'done') {
        now = observedAt + day
        assert.equal((await task()).group, 'recent')
        now += 1
        assert.equal((await task()).group, 'idle')
      }
      now = observedAt + 7 * day
      assert.equal((await task()).cleanupCandidate, false)
      now += 1
      assert.equal((await task()).cleanupCandidate, true)
    } finally {
      await worker.deactivate()
    }
  })
}

// The launcher records of bin/takt tie a TAKT run to the root agent that started it.
function launcherRecord(paneKey: string, startedAt: number) {
  return {
    paneKey, terminalHandle: 'term_example', projectPath: MAIN, pid: 4242,
    startedAt: new Date(startedAt).toISOString(), endedAt: null
  }
}

function launchedProject(): TaktProject {
  return {
    projectPath: MAIN,
    tasks: [{
      name: 'ols-g001-e1', kind: 'running', branch: 'ols/g001-e1', worktreePath: '/home/example/takt-clones/ols-g001-e1',
      prUrl: null, startedAt: NOW - 60_000, completedAt: null, runSlug: '20260115-000000-ols-g001-e1-abc123'
    }]
  }
}

test('a run started by a root agent is shown on that agent tile, and the snapshot carries the roots', async () => {
  const launcherHomes: string[] = []
  const worker = await mountBoard(ledgerHost(), {
    listWorktrees: async () => [rootWorkspace([rootPane('tab-1:leaf-1'), rootPane('tab-1:leaf-2')]), worktree(MAIN, 'working')],
    readTaktProject: async (path) => path === MAIN ? launchedProject() : null,
    listLaunchers: async (home: string) => { launcherHomes.push(home); return [launcherRecord('tab-1:leaf-2', NOW - 120_000)] }
  })
  try {
    const snapshot = await worker.request(SNAPSHOT, { scope: 'all' })
    assert.ok(launcherHomes.length > 0 && launcherHomes.every((home) => home === HOME))
    assert.deepEqual(snapshot.tiles.map(({ row }) => row.key).sort(), ['tab-1:leaf-1', 'tab-1:leaf-2'])
    const caller = snapshot.tiles.find(({ row }) => row.key === 'tab-1:leaf-2')
    assert.deepEqual(caller?.row.taktRuns.map(({ name }) => name), ['ols-g001-e1'])
    assert.deepEqual(allRows(snapshot).find(({ row }) => row.path === MAIN)?.row.taktRuns, [])
    assert.deepEqual(snapshot.roots, [{ name: 'example', kind: 'work', path: ROOT }])
    assert.deepEqual(snapshot.errors, [])
  } finally {
    await worker.deactivate()
  }
})

test('the same worker moves a run into the band when its caller leaves and drops it when it expires or leaves the list', async () => {
  const pane = 'tab-1:leaf-1'
  let agents = [rootPane(pane)]
  let project = launchedProject()
  let now = NOW
  const worker = await mountBoard(ledgerHost(), {
    now: () => now,
    listWorktrees: async () => [rootWorkspace(agents), worktree(MAIN, 'working')],
    readTaktProject: async (path) => path === MAIN ? project : null,
    listLaunchers: async () => [launcherRecord(pane, NOW - 120_000)]
  })
  const names = (snapshot: BoardSnapshot) =>
    allRows(snapshot).find(({ row }) => row.path === MAIN)?.row.taktRuns.map(({ name }) => name)
  try {
    const running = await worker.request(SNAPSHOT, { scope: 'all' })
    assert.deepEqual(running.tiles[0]?.row.taktRuns.map(({ name }) => name), ['ols-g001-e1'])
    assert.deepEqual(names(running), [])

    agents = []
    const absent = await worker.request(SNAPSHOT, { scope: 'fast' })
    assert.deepEqual(absent.tiles, [])
    assert.deepEqual(names(absent), ['ols-g001-e1'])

    project = { ...project, tasks: [{ ...project.tasks[0], kind: 'completed', completedAt: NOW }] }
    now += 86_400_000
    assert.deepEqual(names(await worker.request(SNAPSHOT, { scope: 'fast' })), ['ols-g001-e1'])
    now += 1
    assert.deepEqual(names(await worker.request(SNAPSHOT, { scope: 'fast' })), [])

    agents = [rootPane(pane)]
    project = launchedProject()
    assert.equal((await worker.request(SNAPSHOT, { scope: 'fast' })).tiles[0]?.row.taktRuns.length, 1)
    project = { ...project, tasks: [] }
    const removed = await worker.request(SNAPSHOT, { scope: 'fast' })
    assert.deepEqual(removed.tiles[0]?.row.taktRuns, [])
    assert.deepEqual(names(removed), [])
  } finally {
    await worker.deactivate()
  }
})

test('a failed launcher read is reported as its own source and keeps the last records', async () => {
  let failing = false
  const worker = await mountBoard(ledgerHost(), {
    listWorktrees: async () => [rootWorkspace([rootPane('tab-1:leaf-1')]), worktree(MAIN, 'working')],
    readTaktProject: async (path) => path === MAIN ? launchedProject() : null,
    listLaunchers: async () => {
      if (failing) throw new Error('example launcher failure')
      return [launcherRecord('tab-1:leaf-1', NOW - 120_000)]
    }
  })
  try {
    const first = await worker.request(SNAPSHOT, { scope: 'all' })
    assert.deepEqual(first.tiles[0]?.row.taktRuns.map(({ name }) => name), ['ols-g001-e1'])

    failing = true
    const failed = await worker.request(SNAPSHOT, { scope: 'fast' })
    assert.deepEqual(failed.errors.map(({ source }) => source), ['takt launchers'])
    assert.match(failed.errors[0].message, /example launcher failure/)
    assert.deepEqual(failed.tiles.map(({ row }) => row.key), ['tab-1:leaf-1'], 'the tiles still show')
    assert.deepEqual(failed.tiles[0].row.taktRuns.map(({ name }) => name), ['ols-g001-e1'], 'the last records are kept')

    failing = false
    assert.deepEqual((await worker.request(SNAPSHOT, { scope: 'fast' })).errors, [])
  } finally {
    await worker.deactivate()
  }
})

test('unreadable launcher records are named in an error while the readable ones still tie their runs', async () => {
  const worker = await mountBoard(ledgerHost(), {
    listWorktrees: async () => [rootWorkspace([rootPane('tab-1:leaf-1')]), worktree(MAIN, 'working')],
    readTaktProject: async (path) => path === MAIN ? launchedProject() : null,
    listLaunchers: async (_home: string, _env: unknown, onSkip: (file: string, error: unknown) => void) => {
      onSkip('bad.json', new Error('broken'))
      return [launcherRecord('tab-1:leaf-1', NOW - 120_000)]
    }
  })
  try {
    const snapshot = await worker.request(SNAPSHOT, { scope: 'all' })
    assert.deepEqual(snapshot.errors.map(({ source }) => source), ['takt launchers'])
    assert.match(snapshot.errors[0].message, /bad\.json/)
    assert.deepEqual(snapshot.tiles[0]?.row.taktRuns.map(({ name }) => name), ['ols-g001-e1'])
  } finally {
    await worker.deactivate()
  }
})
