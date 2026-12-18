// One tile per agent of a root workspace: which agents become tiles, their names, their children, the TAKT runs
// they started (tied through the launcher records of bin/takt), how long those runs stay, and what goes to the band.
// Pure functions over made-up rows (example-root, example-project, login-fix); no Orca and no files.
import { assert, describe, test } from 'orca/testing'
import { modelFixture } from './test-data/model-fixture'
import type {
  Agent, GroupedRow, OlsGoal, PullRequest, TaktLauncher, TaktProject, TaktTask, TaskLedger, TaskRow, Worktree
} from './protocol'
import { defaultTarget, sendAddress, targetCandidates } from './tiles.js'

const { buildTasks, groupAndSort } = modelFixture('agent-tiles')

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0)
const at = (hour: number, minute = 0) => Date.UTC(2026, 0, 15, hour, minute, 0)
const iso = (time: number) => new Date(time).toISOString()

const WORK_ROOT = '/home/example/src/example-root'
const PRIVATE_ROOT = '/home/example/src/example-home'
const PROJECT = `${WORK_ROOT}/projects/example-project`
const OTHER_PROJECT = `${WORK_ROOT}/projects/other-project`
const LOGIN = `${WORK_ROOT}/worktrees/example-project/login-fix`
const ROOTS = [
  { name: 'example-root', kind: 'work' as const, path: WORK_ROOT },
  { name: 'example-home', kind: 'private' as const, path: PRIVATE_ROOT }
]

function terminal(paneKey: string, state: Agent['state'] = 'working', extra: Partial<Agent> = {}): Agent {
  return {
    agent: 'claude', state, title: null, message: null, updatedAt: NOW - HOUR, paneKey,
    channel: 'terminal', parentPaneKey: null, terminalId: `terminal-${paneKey}`, ...extra
  }
}

function rootTree(path: string, agents: Agent[]): Worktree {
  const name = path.split('/').at(-1)!
  return { repo: name, kind: 'folder', displayName: name, path, branch: null, lastActivityAt: NOW - 2 * HOUR, agents }
}

function gitTree(path: string, agents: Agent[] = [], extra: Partial<Worktree> = {}): Worktree {
  return {
    repo: 'example-project', kind: 'git', displayName: path.split('/').at(-1)!, path, branch: 'login-fix',
    lastActivityAt: NOW - 2 * HOUR, agents, ...extra
  }
}

function ledger(paneKey: string, overrides: Partial<TaskLedger> = {}): TaskLedger {
  return {
    paneKey, terminalHandle: 'term_example', root: WORK_ROOT, project: 'example-project', slug: 'login-fix',
    name: 'Login fix', worktreePath: LOGIN, branch: 'login-fix', agent: 'claude',
    createdAt: iso(at(10)), endedAt: null, ...overrides
  }
}

function launcher(paneKey: string, startedAt: number, endedAt: number | null, overrides: Partial<TaktLauncher> = {}): TaktLauncher {
  return {
    paneKey, terminalHandle: 'term_example', projectPath: PROJECT, pid: 4242,
    startedAt: iso(startedAt), endedAt: endedAt === null ? null : iso(endedAt), ...overrides
  }
}

function task(name: string, kind: string, extra: Partial<TaktTask> = {}): TaktTask {
  return {
    name, kind, branch: `takt/${name}`, worktreePath: `/home/example/takt-clones/${name}`, prUrl: null,
    startedAt: at(10, 5), completedAt: null, runSlug: `20260115-100500-${name}-abc123`, ...extra
  }
}

function pullRequest(state: PullRequest['state'], extra: Partial<PullRequest> = {}): PullRequest {
  return {
    branch: 'takt/ols-g001-e1', url: 'https://github.com/example/example-project/pull/7', state, draft: false,
    checks: 'success', changesRequested: false, completedAt: null, ...extra
  }
}

type Inputs = Parameters<typeof buildTasks>[0]

function board(input: Partial<Inputs>, now = NOW) {
  const rows = buildTasks({
    roots: ROOTS, worktrees: [], workspaces: [], sessions: [], taktProjects: [], goals: [], ledgers: [], ...input
  })
  return groupAndSort(rows, now, 7)
}

const project = (...tasks: TaktTask[]): TaktProject => ({ projectPath: PROJECT, tasks })
const projectTree = () => gitTree(PROJECT, [], { branch: 'main', isMainWorktree: true, displayName: 'example-project' })
const tileKeys = (tiles: GroupedRow[]) => tiles.map(({ row }) => row.key).sort()
const tileFor = (tiles: GroupedRow[], paneKey: string) => tiles.find(({ row }) => row.key === paneKey)
const bandEntries = (result: ReturnType<typeof board>) => [...result.pinned, ...result.groups.flatMap(({ rows }) => rows)]
const bandRow = (result: ReturnType<typeof board>, path: string) => bandEntries(result).find(({ row }) => row.path === path)
const panes = (row: TaskRow | undefined) => row?.agents.map(({ paneKey }) => paneKey).sort()
const runNames = (row: TaskRow | undefined) => row?.taktRuns.map(({ name }) => name).sort()

describe('one tile per agent of a root workspace', () => {
  test('every agent of the root without a parent is a tile of its own, whatever its state', () => {
    const agents = [
      terminal('tab-1:leaf-1', 'working'),
      terminal('tab-1:leaf-2', 'done', { channel: 'chat', orcaSessionId: 'sess-2' }),
      terminal('tab-1:leaf-3', 'unknown', { agent: 'codex' })
    ]
    const result = board({ worktrees: [rootTree(WORK_ROOT, agents)] })
    assert.deepEqual(tileKeys(result.tiles), ['tab-1:leaf-1', 'tab-1:leaf-2', 'tab-1:leaf-3'])
    for (const agent of agents) {
      const tile = tileFor(result.tiles, agent.paneKey!)
      assert.ok(tile, agent.paneKey)
      assert.deepEqual(tile.row.agents, [agent], 'one tile holds one agent')
      assert.deepEqual(tile.row.children, [])
      assert.equal(tile.row.tileRoot, WORK_ROOT)
      assert.equal(tile.row.kind, 'work')
      assert.equal(tile.row.isRoot, false)
    }
    // The root row stays in the band, without the agents that became tiles.
    const root = bandRow(result, WORK_ROOT)
    assert.ok(root)
    assert.deepEqual(root.row.agents, [])
    assert.equal(root.row.tileRoot, null)
  })

  test('the agents of every root become tiles, each with the kind and path of its root', () => {
    const result = board({
      worktrees: [rootTree(WORK_ROOT, [terminal('tab-1:leaf-1')]), rootTree(PRIVATE_ROOT, [terminal('tab-2:leaf-1', 'waiting')])]
    })
    assert.deepEqual(tileKeys(result.tiles), ['tab-1:leaf-1', 'tab-2:leaf-1'])
    assert.equal(tileFor(result.tiles, 'tab-2:leaf-1')?.row.tileRoot, PRIVATE_ROOT)
    assert.equal(tileFor(result.tiles, 'tab-2:leaf-1')?.row.kind, 'private')
    assert.equal(tileFor(result.tiles, 'tab-2:leaf-1')?.group, 'attention')
  })

  test('if a pane is reported twice its first entry owns the tile', () => {
    const first = terminal('tab-1:leaf-1', 'done', { title: 'First' })
    const duplicate = { ...first, state: 'permission' as const, title: 'Duplicate' }
    const result = board({ worktrees: [rootTree(WORK_ROOT, [first, duplicate])] })
    assert.deepEqual(result.tiles.map(({ row }) => row.agents), [[first]])
    assert.deepEqual(bandRow(result, WORK_ROOT)?.row.agents, [])
  })

  test('agents of other workspaces and agents without a pane stay on their rows in the band', () => {
    const noPane = terminal('tab-1:leaf-5')
    delete noPane.paneKey
    const result = board({
      worktrees: [rootTree(WORK_ROOT, [terminal('tab-1:leaf-1'), noPane]), gitTree(LOGIN, [terminal('tab-3:leaf-1')])]
    })
    assert.deepEqual(tileKeys(result.tiles), ['tab-1:leaf-1'])
    assert.deepEqual(panes(bandRow(result, LOGIN)?.row), ['tab-3:leaf-1'])
    assert.deepEqual(bandRow(result, WORK_ROOT)?.row.agents, [noPane])
  })

  test('the tile name is the title Orca gives, or エージェント without one', () => {
    const result = board({
      worktrees: [rootTree(WORK_ROOT, [terminal('tab-1:leaf-1', 'working', { title: 'Shell agent' }), terminal('tab-1:leaf-2')])]
    })
    assert.equal(tileFor(result.tiles, 'tab-1:leaf-1')?.row.name, 'Shell agent')
    assert.equal(tileFor(result.tiles, 'tab-1:leaf-2')?.row.name, 'エージェント')
  })

  test('a tile counts as attention, active or idle by its own agent only', () => {
    const result = board({
      worktrees: [rootTree(WORK_ROOT, [terminal('tab-1:leaf-1', 'permission'), terminal('tab-1:leaf-2', 'working'),
        terminal('tab-1:leaf-3', 'unknown', { updatedAt: NOW - 30 * DAY })])]
    })
    assert.equal(tileFor(result.tiles, 'tab-1:leaf-1')?.group, 'attention')
    assert.equal(tileFor(result.tiles, 'tab-1:leaf-2')?.group, 'active')
    assert.equal(tileFor(result.tiles, 'tab-1:leaf-3')?.group, 'idle')
    assert.equal(result.tiles[0].row.key, 'tab-1:leaf-1', 'attention tiles come first')
  })
})

describe('tiles tied to a task ledger', () => {
  test('a tile tied to a ledger that has not ended takes its name and the PR and git state of its worktree', () => {
    const pr = pullRequest('open', { branch: 'login-fix', url: 'https://github.com/example/example-project/pull/3' })
    const result = board({
      worktrees: [rootTree(WORK_ROOT, [terminal('tab-1:leaf-1', 'working', { title: 'Shell agent' })])],
      ledgers: [ledger('tab-1:leaf-1')],
      prsByPath: new Map([[LOGIN, [pr]], [WORK_ROOT, [{ ...pr, branch: 'main', url: 'https://github.com/example/example-root/pull/1' }]]]),
      gitByPath: new Map([[LOGIN, { dirty: true, unpushed: 2 }], [WORK_ROOT, { dirty: false, unpushed: 0 }]])
    })
    const tile = tileFor(result.tiles, 'tab-1:leaf-1')
    assert.ok(tile)
    assert.equal(tile.row.name, 'Login fix')
    assert.equal(tile.row.path, LOGIN)
    assert.equal(tile.row.branch, 'login-fix')
    assert.equal(tile.row.pr?.url, pr.url)
    assert.equal(tile.row.prKnown, true)
    assert.deepEqual(tile.row.git, { dirty: true, unpushed: 2 })
  })

  test('the second agent tied to the same worktree gets （2） after the name, by ledger age', () => {
    const result = board({
      worktrees: [rootTree(WORK_ROOT, [terminal('tab-1:leaf-2'), terminal('tab-1:leaf-1')])],
      ledgers: [ledger('tab-1:leaf-2', { createdAt: iso(at(11)) }), ledger('tab-1:leaf-1', { createdAt: iso(at(10)) })]
    })
    assert.equal(tileFor(result.tiles, 'tab-1:leaf-1')?.row.name, 'Login fix')
    assert.equal(tileFor(result.tiles, 'tab-1:leaf-2')?.row.name, 'Login fix（2）')
  })

  test('the third agent gets （3）, and an ended ledger does not take a number', () => {
    const result = board({
      worktrees: [rootTree(WORK_ROOT, [terminal('tab-1:leaf-1'), terminal('tab-1:leaf-2'), terminal('tab-1:leaf-3'), terminal('tab-1:leaf-4')])],
      ledgers: [
        ledger('tab-1:leaf-4', { createdAt: iso(at(9)), endedAt: iso(at(9, 30)) }),
        ledger('tab-1:leaf-1', { createdAt: iso(at(10)) }),
        ledger('tab-1:leaf-2', { createdAt: iso(at(11)) }),
        ledger('tab-1:leaf-3', { createdAt: iso(at(11, 30)) })
      ]
    })
    assert.deepEqual(['tab-1:leaf-1', 'tab-1:leaf-2', 'tab-1:leaf-3', 'tab-1:leaf-4'].map((pane) => tileFor(result.tiles, pane)?.row.name),
      ['Login fix', 'Login fix（2）', 'Login fix（3）', 'エージェント'])
  })

  test('an ended ledger is not tied even with the same pane, and still names the task row in the band', () => {
    const result = board({
      worktrees: [rootTree(WORK_ROOT, [terminal('tab-1:leaf-1', 'working', { title: 'Shell agent' })])],
      ledgers: [ledger('tab-1:leaf-1', { endedAt: '2026-01-15T11:00:00.000Z' })]
    })
    const tile = tileFor(result.tiles, 'tab-1:leaf-1')
    assert.ok(tile)
    assert.equal(tile.row.name, 'Shell agent')
    const task = bandRow(result, LOGIN)
    assert.ok(task, 'the ended task stays in the band while its worktree is there')
    assert.equal(task.row.name, 'Login fix')
    assert.deepEqual(task.row.agents, [])
  })

  test('a ledger whose agent is gone leaves its task in the band and makes no tile', () => {
    const result = board({ worktrees: [rootTree(WORK_ROOT, [])], ledgers: [ledger('tab-1:leaf-1')] })
    assert.deepEqual(result.tiles, [])
    assert.equal(bandRow(result, LOGIN)?.row.name, 'Login fix')
  })

  test('a live tied tile makes no second row for its ledger without an Orca worktree', () => {
    const result = board({ worktrees: [rootTree(WORK_ROOT, [terminal('tab-1:leaf-1')])], ledgers: [ledger('tab-1:leaf-1')] })
    assert.deepEqual(tileKeys(result.tiles), ['tab-1:leaf-1'])
    assert.equal(bandRow(result, LOGIN), undefined)
  })

  test('an ended task sharing the live tile worktree names its band row, with or without an Orca row', () => {
    const old = NOW - 30 * DAY
    const active = ledger('tab-1:leaf-2', { name: 'Active login fix', createdAt: iso(old + 2 * HOUR) })
    const ended = ledger('tab-1:leaf-1', {
      name: 'Latest ended login fix', createdAt: iso(old + HOUR), endedAt: iso(old + HOUR + MINUTE)
    })
    const older = ledger('tab-1:leaf-3', { name: 'Older ended login fix', createdAt: iso(old), endedAt: iso(old + MINUTE) })
    const root = rootTree(WORK_ROOT, [terminal(active.paneKey)])
    for (const otherTrees of [[], [gitTree(LOGIN, [], { lastActivityAt: old })]]) {
      const show = (ledgers: TaskLedger[], caller = root) => board({
        worktrees: [caller, ...otherTrees], ledgers,
        prsByPath: new Map([[LOGIN, []]]), gitByPath: new Map([[LOGIN, { dirty: false, unpushed: 0 }]])
      })
      const result = show([active, ended, older])
      assert.equal(tileFor(result.tiles, active.paneKey)?.row.name, active.name)
      assert.equal(bandRow(result, LOGIN)?.row.name, ended.name)
      assert.equal(bandRow(result, LOGIN)?.cleanupCandidate, false)
      assert.equal(bandRow(show([active, ended, older], rootTree(WORK_ROOT, [])), LOGIN)?.cleanupCandidate, true)
      const liveOnly = bandRow(show([active, { ...ended, endedAt: null }]), LOGIN)
      assert.equal(liveOnly?.row.name, otherTrees.length ? active.name : undefined)
    }
  })

  test('the Orca worktree of a live tied tile stays in the band but is never a cleanup candidate', () => {
    const old = NOW - 30 * DAY
    const input: Partial<Inputs> = {
      ledgers: [ledger('tab-1:leaf-1', { createdAt: iso(old) })],
      prsByPath: new Map([[LOGIN, []]]), gitByPath: new Map([[LOGIN, { dirty: false, unpushed: 0 }]])
    }
    const tree = gitTree(LOGIN, [], { lastActivityAt: old })
    const live = board({ ...input, worktrees: [rootTree(WORK_ROOT, [terminal('tab-1:leaf-1', 'working', { updatedAt: old })]), tree] })
    const row = bandRow(live, LOGIN)
    assert.ok(row)
    assert.equal(row.cleanupCandidate, false)
    // Once the agent is gone the same worktree is a candidate again, as before.
    const gone = board({ ...input, worktrees: [rootTree(WORK_ROOT, []), tree] })
    assert.equal(bandRow(gone, LOGIN)?.cleanupCandidate, true)
  })
})

describe('child agents under their caller', () => {
  const parent = terminal('tab-1:leaf-1')
  const child = terminal('tab-1:leaf-7', 'working', { agent: 'codex', title: 'Review helper', parentPaneKey: 'tab-1:leaf-1' })

  test('a child is listed under the tile of its parent and is not a tile', () => {
    const result = board({ worktrees: [rootTree(WORK_ROOT, [parent, child])] })
    assert.deepEqual(tileKeys(result.tiles), ['tab-1:leaf-1'])
    const tile = tileFor(result.tiles, 'tab-1:leaf-1')
    assert.ok(tile)
    assert.deepEqual(tile.row.agents, [parent])
    assert.deepEqual(tile.row.children, [{ ...child, rowKey: WORK_ROOT }])
    assert.deepEqual(bandRow(result, WORK_ROOT)?.row.agents, [])
  })

  test('a child whose parent is not a tile stays on the row of its workspace', () => {
    const orphan = { ...child, parentPaneKey: 'tab-9:leaf-9' }
    const result = board({ worktrees: [rootTree(WORK_ROOT, [orphan])] })
    assert.deepEqual(result.tiles, [])
    assert.deepEqual(bandRow(result, WORK_ROOT)?.row.agents, [orphan])

    // The parent works in another workspace, so it is not a tile: the child stays on the root row.
    const elsewhere = board({ worktrees: [rootTree(WORK_ROOT, [child]), gitTree(LOGIN, [parent])] })
    assert.deepEqual(elsewhere.tiles, [])
    assert.deepEqual(bandRow(elsewhere, WORK_ROOT)?.row.agents, [child])
    assert.deepEqual(bandRow(elsewhere, LOGIN)?.row.agents, [parent])
  })

  test('moving a child to its parent does not make the child’s worktree a cleanup candidate', () => {
    const old = NOW - 30 * DAY
    const other = { ...child, updatedAt: old }
    const result = board({
      worktrees: [rootTree(WORK_ROOT, [parent]), gitTree(LOGIN, [other], { lastActivityAt: old })],
      prsByPath: new Map([[LOGIN, []]]), gitByPath: new Map([[LOGIN, { dirty: false, unpushed: 0 }]])
    })
    assert.deepEqual(tileFor(result.tiles, parent.paneKey!)?.row.children, [{ ...other, rowKey: LOGIN }])
    assert.deepEqual(bandRow(result, LOGIN)?.row.agents, [])
    assert.equal(bandRow(result, LOGIN)?.cleanupCandidate, false)
  })

  test('a child that waits for permission makes the tile of its parent need attention', () => {
    const done = terminal('tab-1:leaf-1', 'done')
    const asking = { ...child, state: 'permission' as const }
    const result = board({ worktrees: [rootTree(WORK_ROOT, [done]), gitTree(LOGIN, [asking])] })
    assert.equal(tileFor(result.tiles, done.paneKey!)?.group, 'attention')
    assert.equal(bandRow(result, LOGIN)?.group === 'attention', false)
  })

  test('a child is not a recipient: the tile sends to its own agent only', () => {
    const result = board({ worktrees: [rootTree(WORK_ROOT, [parent, child])] })
    const tile = tileFor(result.tiles, 'tab-1:leaf-1')
    assert.ok(tile)
    const ids = new Map<string, string>()
    const candidates = targetCandidates(tile.row, ids)
    assert.deepEqual(candidates.map((target) => target.kind === 'takt' ? target.runSlug : target.paneKey), ['tab-1:leaf-1'])
    const target = defaultTarget(tile, ids)
    assert.ok(target)
    assert.deepEqual(sendAddress(target), { kind: 'terminal', paneKey: 'tab-1:leaf-1', terminalId: 'terminal-tab-1:leaf-1' })
  })
})

describe('TAKT runs tied to the agent that started them', () => {
  const agents = [terminal('tab-1:leaf-1'), terminal('tab-1:leaf-2')]
  const base = () => ({ worktrees: [rootTree(WORK_ROOT, agents), projectTree()] })

  test('the run is tied to the newest launcher record that covers its start', () => {
    const result = board({
      ...base(), taktProjects: [project(task('ols-g001-e1', 'running', { startedAt: at(10, 5) }))],
      launchers: { records: [launcher('tab-1:leaf-1', at(10), null), launcher('tab-1:leaf-2', at(10, 3), at(10, 30))], now: NOW }
    })
    assert.deepEqual(runNames(tileFor(result.tiles, 'tab-1:leaf-2')?.row), ['ols-g001-e1'])
    assert.deepEqual(runNames(tileFor(result.tiles, 'tab-1:leaf-1')?.row), [])
    assert.deepEqual(runNames(bandRow(result, PROJECT)?.row), [], 'a tied run leaves the project row')
  })

  test('the bounds are inclusive: a record started or ended at the same moment as the run covers it', () => {
    for (const record of [launcher('tab-1:leaf-1', at(10, 5), null), launcher('tab-1:leaf-1', at(10), at(10, 5))]) {
      const result = board({
        ...base(), taktProjects: [project(task('ols-g001-e1', 'running'))], launchers: { records: [record], now: NOW }
      })
      assert.deepEqual(runNames(tileFor(result.tiles, 'tab-1:leaf-1')?.row), ['ols-g001-e1'], record.startedAt)
    }
  })

  test('a record that ended before the run, one of another project, one started after it, and a run without a start are not tied', () => {
    const cases: [string, TaktLauncher, Partial<TaktTask>][] = [
      ['ended before', launcher('tab-1:leaf-1', at(10), at(10, 4)), {}],
      ['other project', launcher('tab-1:leaf-1', at(10), null, { projectPath: OTHER_PROJECT }), {}],
      ['started after', launcher('tab-1:leaf-1', at(10, 6), null), {}],
      ['no start', launcher('tab-1:leaf-1', at(10), null), { startedAt: null }]
    ]
    for (const [label, record, extra] of cases) {
      const result = board({
        ...base(), taktProjects: [project(task('ols-g001-e1', 'running', extra))], launchers: { records: [record], now: NOW }
      })
      assert.ok(result.tiles.every(({ row }) => row.taktRuns.length === 0), label)
      assert.deepEqual(runNames(bandRow(result, PROJECT)?.row), ['ols-g001-e1'], label)
    }
  })

  test('a takt-wt pipeline run of a worktree is tied by the worktree the record names, or by its main checkout in an older record', () => {
    const pipeline: TaktProject = {
      projectPath: LOGIN, tasks: [task('20260115-login-fix', 'running', { worktreePath: LOGIN, branch: 'login-fix' })],
      pipeline: { checkoutPath: PROJECT }
    }
    const worktrees = [...base().worktrees, gitTree(LOGIN)]
    const cases: [string, TaktLauncher, string | null][] = [
      ['same worktree', launcher('tab-1:leaf-2', at(10), null, { worktreePath: LOGIN }), 'tab-1:leaf-2'],
      ['older record of the main checkout', launcher('tab-1:leaf-2', at(10), null), 'tab-1:leaf-2'],
      ['another worktree', launcher('tab-1:leaf-2', at(10), null, { worktreePath: `${LOGIN}-other` }), null]
    ]
    for (const [label, record, tile] of cases) {
      const result = board({ worktrees, taktProjects: [pipeline], launchers: { records: [record], now: NOW } })
      assert.deepEqual(runNames(tileFor(result.tiles, 'tab-1:leaf-2')?.row), tile ? ['20260115-login-fix'] : [], label)
      assert.deepEqual(runNames(bandRow(result, LOGIN)?.row), tile ? [] : ['20260115-login-fix'], label)
    }
  })

  test('the record of a pipeline worktree does not take a run of the project tasks.yaml', () => {
    const pipeline: TaktProject = {
      projectPath: LOGIN, tasks: [task('20260115-login-fix', 'running', { worktreePath: LOGIN })], pipeline: { checkoutPath: PROJECT }
    }
    const result = board({
      worktrees: [...base().worktrees, gitTree(LOGIN)], taktProjects: [project(task('ols-g001-e1', 'running')), pipeline],
      launchers: { records: [launcher('tab-1:leaf-2', at(10), null, { worktreePath: LOGIN })], now: NOW }
    })
    assert.deepEqual(runNames(tileFor(result.tiles, 'tab-1:leaf-2')?.row), ['20260115-login-fix'])
    assert.deepEqual(runNames(bandRow(result, PROJECT)?.row), ['ols-g001-e1'])
  })

  test('a run whose caller is not on the board goes back to the project row', () => {
    const result = board({
      ...base(), taktProjects: [project(task('ols-g001-e1', 'running'))],
      launchers: { records: [launcher('tab-1:leaf-8', at(10), null)], now: NOW }
    })
    assert.ok(result.tiles.every(({ row }) => row.taktRuns.length === 0))
    assert.deepEqual(runNames(bandRow(result, PROJECT)?.row), ['ols-g001-e1'])
  })

  test('linking a running clone protects its worktree and preserves its conversation even with duplicate execution names', () => {
    const old = NOW - 30 * DAY
    const run = task('ols-g001-e1', 'running', { worktreePath: LOGIN, startedAt: old })
    const result = board({
      worktrees: [...base().worktrees, gitTree(OTHER_PROJECT), gitTree(LOGIN, [], { lastActivityAt: old })],
      workspaces: [{ id: 'example-clone', path: LOGIN }],
      sessions: [{
        sessionId: 'example-session', agent: 'claude', title: 'Clone conversation', workspaceId: 'example-clone',
        branch: 'ols/g001-e1', updatedAt: old, running: true
      }],
      taktProjects: [project(run), { projectPath: OTHER_PROJECT, tasks: [{ ...run, worktreePath: null }] }],
      launchers: { records: [launcher('tab-1:leaf-1', old, null)], now: NOW },
      prsByPath: new Map([[LOGIN, []]]), gitByPath: new Map([[LOGIN, { dirty: false, unpushed: 0 }]])
    })
    const tile = tileFor(result.tiles, 'tab-1:leaf-1')
    assert.deepEqual(tile?.row.taktRuns[0]?.sessions.map(({ sessionId }) => sessionId), ['example-session'])
    assert.deepEqual(bandRow(result, OTHER_PROJECT)?.row.taktRuns[0]?.sessions, [])
    assert.deepEqual(bandRow(result, LOGIN)?.row.taktRuns, [])
    assert.equal(bandRow(result, LOGIN)?.cleanupCandidate, false)
  })

  test('without launcher records every run stays on its project row, as before', () => {
    const result = board({ ...base(), taktProjects: [project(task('ols-g001-e1', 'running'))] })
    assert.deepEqual(runNames(bandRow(result, PROJECT)?.row), ['ols-g001-e1'])
  })

  test('the tied run brings its ols goal and sessions to the tile', () => {
    const goal: OlsGoal = { gid: 'g001', title: 'Example goal', status: 'confirmed', executions: [{ eid: 'g001-e1', conclusion: null }] }
    const result = board({
      ...base(), taktProjects: [project(task('ols-g001-e1', 'running'))], goals: [goal],
      launchers: { records: [launcher('tab-1:leaf-1', at(10), null)], now: NOW }
    })
    const tile = tileFor(result.tiles, 'tab-1:leaf-1')
    assert.deepEqual(tile?.row.goals.map(({ gid, executions }) => [gid, executions.map(({ run }) => run.name)]), [['g001', ['ols-g001-e1']]])
    assert.deepEqual(bandRow(result, PROJECT)?.row.goals, [])
  })

  test('a running tied run is a recipient of the tile, while the agent stays the default recipient', () => {
    const result = board({
      ...base(), taktProjects: [project(task('ols-g001-e1', 'running'), task('ols-g002-e1', 'completed', { completedAt: at(11) }))],
      launchers: { records: [launcher('tab-1:leaf-1', at(10), null)], now: NOW }
    })
    const tile = tileFor(result.tiles, 'tab-1:leaf-1')
    assert.ok(tile)
    const ids = new Map<string, string>()
    const candidates = targetCandidates(tile.row, ids)
    assert.deepEqual(candidates.map((target) => target.kind), ['terminal', 'takt'])
    const takt = candidates[1]
    assert.ok(takt.kind === 'takt')
    assert.deepEqual(sendAddress(takt), { kind: 'takt', projectPath: PROJECT, runSlug: '20260115-100500-ols-g001-e1-abc123' })
    const target = defaultTarget(tile, ids)
    assert.ok(target?.kind === 'terminal')
    assert.equal(target.paneKey, 'tab-1:leaf-1')
  })
})

describe('how long a tied TAKT run stays on the tile', () => {
  const tied = (run: TaktTask, prs: PullRequest[] = [], now = NOW) => {
    const result = board({
      worktrees: [rootTree(WORK_ROOT, [terminal('tab-1:leaf-1', 'done', { updatedAt: at(9) })]), projectTree()],
      taktProjects: [project(run)], prsByPath: new Map([[PROJECT, prs]]),
      launchers: { records: [launcher('tab-1:leaf-1', at(10), null)], now }
    }, now)
    return { tile: tileFor(result.tiles, 'tab-1:leaf-1'), projectRow: bandRow(result, PROJECT) }
  }
  const prUrl = 'https://github.com/example/example-project/pull/7'

  test('with an open PR the run stays, also long after it completed', () => {
    const { tile } = tied(task('ols-g001-e1', 'completed', { completedAt: NOW - 10 * DAY, prUrl }), [pullRequest('open')])
    assert.deepEqual(runNames(tile?.row), ['ols-g001-e1'])
  })

  test('a running run stays even when an older PR of its branch is merged or closed', () => {
    for (const state of ['merged', 'closed'] as const) {
      const { tile } = tied(task('ols-g001-e1', 'running'), [pullRequest(state)])
      assert.deepEqual(runNames(tile?.row), ['ols-g001-e1'], state)
    }
  })

  test('a merged or closed PR removes the run from the tile and from the project row', () => {
    for (const state of ['merged', 'closed'] as const) {
      const { tile, projectRow } = tied(task('ols-g001-e1', 'completed', { completedAt: NOW - HOUR, prUrl }), [pullRequest(state)])
      assert.deepEqual(runNames(tile?.row), [], state)
      assert.deepEqual(runNames(projectRow?.row), [], state)
    }
  })

  test('without a PR, running, pending and failed runs stay however old they are', () => {
    for (const kind of ['running', 'pending', 'failed', 'exceeded', 'pr_failed']) {
      const { tile } = tied(task('ols-g001-e1', kind, { completedAt: kind === 'running' || kind === 'pending' ? null : NOW - 10 * DAY }))
      assert.deepEqual(runNames(tile?.row), ['ols-g001-e1'], kind)
    }
  })

  test('a completed run without a PR stays for 24 hours after it completed and is gone right after', () => {
    const run = task('ols-g001-e1', 'completed', { completedAt: at(11) })
    assert.deepEqual(runNames(tied(run, [], at(11) + DAY).tile?.row), ['ols-g001-e1'])
    const late = tied(run, [], at(11) + DAY + 1)
    assert.deepEqual(runNames(late.tile?.row), [])
    assert.deepEqual(runNames(late.projectRow?.row), [], 'an expired run does not go back to the project row')
  })

  test('the session of an expired linked run stays out of the band with or without goal information', () => {
    const taskSession = {
      sessionId: 'session-run', agent: 'claude', title: 'Run conversation', workspaceId: 'main-workspace',
      branch: 'ols/g001-e1', updatedAt: at(11), running: false
    }
    const ordinary = { ...taskSession, sessionId: 'session-normal', branch: 'main' }
    const completedAt = at(11)
    const caller = terminal('tab-1:leaf-1', 'done')
    const run = task('ols-g001-e1', 'completed', { completedAt })
    const goal: OlsGoal = { gid: 'g001', title: 'Example goal', status: 'confirmed', executions: [{ eid: 'g001-e1', conclusion: null }] }
    const show = (now: number, goals: OlsGoal[]) => board({
      worktrees: [rootTree(WORK_ROOT, [caller]), projectTree()],
      workspaces: [{ id: taskSession.workspaceId, path: PROJECT }], sessions: [taskSession, ordinary],
      taktProjects: [project(run)], launchers: { records: [launcher(caller.paneKey!, at(10), null)], now }, goals
    }, now)
    for (const goals of [[], [goal]]) {
      const before = show(completedAt + DAY, goals)
      assert.deepEqual(tileFor(before.tiles, caller.paneKey!)?.row.taktRuns[0].sessions, [taskSession])
      assert.deepEqual(bandRow(before, PROJECT)?.row.sessions, [ordinary])

      const after = show(completedAt + DAY + 1, goals)
      const rows = [...after.tiles, ...bandEntries(after)]
      assert.deepEqual(rows.flatMap(({ row }) => row.sessions), [ordinary])
      assert.deepEqual(rows.flatMap(({ row }) => row.taktRuns.flatMap(({ sessions }) => sessions)), [])
      assert.deepEqual(runNames(tileFor(after.tiles, caller.paneKey!)?.row), [])
    }
  })

  test('a PR whose state is not known yet keeps the run', () => {
    const { tile } = tied(task('ols-g001-e1', 'completed', { completedAt: NOW - 10 * DAY, prUrl }), [])
    assert.deepEqual(runNames(tile?.row), ['ols-g001-e1'])
  })

  test('a failed run, a PR with failing CI or with changes requested makes the tile need attention', () => {
    const cases: [string, TaktTask, PullRequest[]][] = [
      ['failed', task('ols-g001-e1', 'failed', { completedAt: NOW - HOUR }), []],
      ['CI', task('ols-g001-e1', 'completed', { completedAt: NOW - HOUR, prUrl }), [pullRequest('open', { checks: 'failure' })]],
      ['changes', task('ols-g001-e1', 'completed', { completedAt: NOW - HOUR, prUrl }), [pullRequest('open', { changesRequested: true })]]
    ]
    for (const [label, run, prs] of cases) {
      assert.equal(tied(run, prs).tile?.group, 'attention', label)
    }
    assert.notEqual(tied(task('ols-g001-e1', 'completed', { completedAt: NOW - HOUR })).tile?.group, 'attention')
  })
})
