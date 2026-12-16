// The task model and the state rules: pure functions, no Orca and no files.
// Every name and path here is made up (example-root, sample-app).
import { assert, describe, test } from 'orca/testing'
import type { Agent, PullRequest, TaskLedger, TaskRow, Worktree } from './protocol'
import {
  buildTasks,
  groupAndSort,
  isCleanupCandidate,
  observeLedgerActivity,
  parseRootsSetting
} from './model'
import { classifyRow } from './row-state.js'

const HOME = '/home/example'
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0)

const ROOT = `${HOME}/src/example-root`
const PROJECT = `${ROOT}/projects/sample-app`
const T1 = `${ROOT}/worktrees/sample-app/t1`

function makeRow(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    key: T1,
    path: T1,
    name: 't1',
    kind: 'private',
    isRoot: false,
    isMainWorktree: false,
    branch: 'feature/t1',
    workspaceStatus: null,
    agents: [],
    children: [],
    tileRoot: null,
    sessions: [],
    taktRuns: [],
    goals: [],
    pr: null,
    prKnown: true,
    git: { dirty: false, unpushed: 0 },
    lastActivityAt: NOW - 30 * DAY,
    completedAt: null,
    ...overrides
  } as TaskRow
}

describe('parseRootsSetting', () => {
  test('a well-formed line becomes a root and ~ expands to the home folder', () => {
    const result = parseRootsSetting('example | private | ~/src/example-root', HOME)
    assert.deepEqual(result.roots, [
      { name: 'example', kind: 'private', path: `${HOME}/src/example-root` }
    ])
    assert.deepEqual(result.errors, [])
  })

  test('malformed lines become errors with their line numbers and blank lines are skipped', () => {
    const text = ['a | work | ~/src/a', 'b | personal | ~/src/b', 'c | ~/src/c', ''].join('\n')
    const result = parseRootsSetting(text, HOME)
    assert.deepEqual(result.roots, [{ name: 'a', kind: 'work', path: `${HOME}/src/a` }])
    assert.deepEqual(
      result.errors.map((error) => error.line),
      [2, 3]
    )
  })

  test('an optional fourth column names the gh config folder, which must be absolute or start with ~', () => {
    const text = ['a | work | ~/src/a | ~/.config/gh-example', 'b | work | ~/src/b | relative/gh', 'c | work | ~/src/c | /x | extra'].join('\n')
    const result = parseRootsSetting(text, HOME)
    assert.deepEqual(result.roots, [{ name: 'a', kind: 'work', path: `${HOME}/src/a`, ghConfigDir: `${HOME}/.config/gh-example` }])
    assert.deepEqual(result.errors.map(({ line }) => line), [2, 3])
  })

  test('only a leading ~ expands; an absolute path stays as written', () => {
    const result = parseRootsSetting('x | work | /srv/example-root', HOME)
    assert.deepEqual(result.roots, [{ name: 'x', kind: 'work', path: '/srv/example-root' }])
  })
})

describe('buildTasks', () => {
  const roots = [{ name: 'example', kind: 'private' as const, path: ROOT }]
  const worktrees = [
    { repo: 'sample-app', kind: 'git' as const, displayName: 'sample-app', path: PROJECT, branch: 'main', lastActivityAt: NOW - HOUR, agents: [] },
    { repo: 'sample-app', kind: 'git' as const, displayName: 't1', path: T1, branch: 'feature/t1', lastActivityAt: NOW - HOUR, agents: [] }
  ]
  const workspaces = [
    { id: 'ws-project', path: PROJECT, branch: 'main', name: 'sample-app' },
    { id: 'ws-t1', path: T1, branch: 'feature/t1', name: 't1' }
  ]
  function session(sessionId: string, workspaceId: string, branch: string) {
    return { sessionId, agent: 'claude', title: sessionId, workspaceId, branch, updatedAt: NOW - HOUR, running: false }
  }
  function taktTask(name: string, worktreePath: string | null) {
    return { name, kind: 'running', branch: `ols/${name.slice(4)}`, worktreePath, prUrl: null, startedAt: null, completedAt: null }
  }
  function rowAt(rows: TaskRow[], path: string): TaskRow {
    const row = rows.find((candidate) => candidate.path === path)
    assert.ok(row, `no row for ${path}`)
    return row
  }

  test('one row per Orca worktree, with the root rows pinned first', () => {
    const rows = buildTasks({ roots, worktrees, workspaces, sessions: [], taktProjects: [], goals: [] })
    assert.equal(rows[0].path, ROOT)
    assert.equal(rows[0].isRoot, true)
    assert.deepEqual(
      rows.filter((row) => !row.isRoot).map((row) => row.path).sort(),
      [PROJECT, T1].sort()
    )
  })

  test('a row takes the work or private kind of the root it sits under', () => {
    const rows = buildTasks({
      roots: [
        { name: 'a', kind: 'work' as const, path: `${HOME}/src/a` },
        { name: 'b', kind: 'private' as const, path: `${HOME}/src/a-other` }
      ],
      worktrees: [
        { repo: 'r', kind: 'git', displayName: 'r', path: `${HOME}/src/a-other/r`, branch: 'main', lastActivityAt: NOW, agents: [] }
      ],
      workspaces: [],
      sessions: [],
      taktProjects: [],
      goals: []
    })
    assert.equal(rowAt(rows, `${HOME}/src/a-other/r`).kind, 'private')
  })

  test('a conversation on ols/<eid> goes to the TAKT run of that task, others stay on the row', () => {
    const rows = buildTasks({
      roots,
      worktrees,
      workspaces,
      sessions: [session('s-ols', 'ws-project', 'ols/g001-e1'), session('s-feature', 'ws-project', 'feature/x')],
      taktProjects: [{ projectPath: PROJECT, tasks: [taktTask('ols-g001-e1', `${HOME}/takt-clones/ols-g001-e1`)] }],
      goals: []
    })
    const project = rowAt(rows, PROJECT)
    assert.deepEqual(project.sessions.map((s) => s.sessionId), ['s-feature'])
    const run = project.taktRuns.find((candidate) => candidate.name === 'ols-g001-e1')
    assert.ok(run, 'the TAKT run sits on the project row')
    assert.deepEqual(run.sessions.map((s) => s.sessionId), ['s-ols'])
  })

  test('names that only look alike are not tied together', () => {
    const rows = buildTasks({
      roots,
      worktrees,
      workspaces,
      sessions: [
        session('s-extra', 'ws-project', 'ols/g001-e1-extra'),
        session('s-xols', 'ws-project', 'xols/g001-e1')
      ],
      taktProjects: [{ projectPath: PROJECT, tasks: [taktTask('ols-g001-e10', null)] }],
      goals: [{ gid: 'g001', title: 'Sample goal', status: 'confirmed', executions: [{ eid: 'g001-e1', conclusion: null }] }]
    })
    const project = rowAt(rows, PROJECT)
    assert.deepEqual(project.sessions.map((s) => s.sessionId).sort(), ['s-extra', 's-xols'])
    const run = project.taktRuns.find((candidate) => candidate.name === 'ols-g001-e10')
    assert.ok(run)
    assert.deepEqual(run.sessions, [])
    const tiedToE10 = rows.flatMap((row) => row.goals).flatMap((goal) => goal.executions)
      .filter(({ run }) => run.name === 'ols-g001-e10')
    assert.deepEqual(tiedToE10, [], 'goal g001-e1 must not match the task ols-g001-e10')
  })

  test('keeps known TAKT conversations out of ordinary history when runs are unavailable', () => {
    const rows = buildTasks({
      roots, worktrees, workspaces,
      sessions: [
        session('s-known', 'ws-project', 'ols/g001-e1'),
        session('s-extra', 'ws-project', 'ols/g001-e1-extra'),
        session('s-feature', 'ws-project', 'feature/x')
      ],
      taktProjects: [],
      goals: [{ gid: 'g001', title: 'Sample goal', status: 'confirmed', executions: [{ eid: 'g001-e1', conclusion: null }] }]
    })
    assert.deepEqual(rowAt(rows, PROJECT).sessions.map(({ sessionId }) => sessionId), ['s-extra', 's-feature'])
  })

  test('moves an ols conversation from the root to the run on the project row', () => {
    const rows = buildTasks({
      roots, worktrees, workspaces: [...workspaces, { id: 'ws-root', path: ROOT }],
      sessions: [session('s-ols', 'ws-root', 'ols/g001-e1'), session('s-feature', 'ws-root', 'feature/x')],
      taktProjects: [{ projectPath: PROJECT, tasks: [taktTask('ols-g001-e1', null)] }],
      goals: []
    })
    assert.deepEqual(rowAt(rows, ROOT).sessions.map(({ sessionId }) => sessionId), ['s-feature'])
    assert.deepEqual(rowAt(rows, PROJECT).taktRuns[0].sessions.map(({ sessionId }) => sessionId), ['s-ols'])
  })

  test('a TAKT clone at the same path as an Orca worktree goes to that row, not the project row', () => {
    const rows = buildTasks({
      roots,
      worktrees,
      workspaces,
      sessions: [],
      taktProjects: [{ projectPath: PROJECT, tasks: [taktTask('ols-g002-e1', T1)] }],
      goals: []
    })
    assert.deepEqual(rowAt(rows, T1).taktRuns.map((run) => run.name), ['ols-g002-e1'])
    assert.deepEqual(rowAt(rows, PROJECT).taktRuns, [])
  })

  test('a clone path that only shares a prefix with a worktree stays on the project row', () => {
    const rows = buildTasks({
      roots,
      worktrees,
      workspaces,
      sessions: [],
      taktProjects: [{ projectPath: PROJECT, tasks: [taktTask('ols-g003-e1', `${T1}-old`)] }],
      goals: []
    })
    assert.deepEqual(rowAt(rows, PROJECT).taktRuns.map((run) => run.name), ['ols-g003-e1'])
    assert.deepEqual(rowAt(rows, T1).taktRuns, [])
  })

  test('an ols goal is tied to the TAKT run named ols-<eid> and sits on that run\'s row', () => {
    const rows = buildTasks({
      roots,
      worktrees,
      workspaces,
      sessions: [],
      taktProjects: [{ projectPath: PROJECT, tasks: [taktTask('ols-g004-e1', null)] }],
      goals: [{ gid: 'g004', title: 'Sample goal', status: 'confirmed', executions: [{ eid: 'g004-e1', conclusion: null }] }]
    })
    const project = rowAt(rows, PROJECT)
    assert.deepEqual(project.goals.map((goal) => goal.gid), ['g004'])
    assert.equal(project.goals[0].executions[0].run.name, 'ols-g004-e1')
    assert.deepEqual(rowAt(rows, T1).goals, [])
  })
})

describe('classifyRow', () => {
  test('an agent waiting for a reply or a permission needs attention', () => {
    assert.equal(classifyRow(makeRow({ agents: [{ state: 'waiting' }] } as Partial<TaskRow>), NOW), 'attention')
    assert.equal(classifyRow(makeRow({ agents: [{ state: 'permission' }] } as Partial<TaskRow>), NOW), 'attention')
  })

  test('a failed TAKT run needs attention, also when it stopped by exceeding or failing its PR', () => {
    for (const kind of ['failed', 'exceeded', 'pr_failed']) {
      assert.equal(classifyRow(makeRow({ taktRuns: [{ kind }] } as Partial<TaskRow>), NOW), 'attention', kind)
    }
  })

  test('a PR whose CI failed or that has changes requested needs attention', () => {
    const failing = { state: 'open', checks: 'failure', changesRequested: false }
    const changes = { state: 'open', checks: 'success', changesRequested: true }
    const fine = { state: 'open', checks: 'success', changesRequested: false }
    assert.equal(classifyRow(makeRow({ pr: failing } as Partial<TaskRow>), NOW), 'attention')
    assert.equal(classifyRow(makeRow({ pr: changes } as Partial<TaskRow>), NOW), 'attention')
    assert.notEqual(classifyRow(makeRow({ pr: fine } as Partial<TaskRow>), NOW), 'attention')
  })

  test('a working agent or a running or pending TAKT run is active', () => {
    assert.equal(classifyRow(makeRow({ agents: [{ state: 'working' }] } as Partial<TaskRow>), NOW), 'active')
    assert.equal(classifyRow(makeRow({ taktRuns: [{ kind: 'running' }] } as Partial<TaskRow>), NOW), 'active')
    assert.equal(classifyRow(makeRow({ taktRuns: [{ kind: 'pending' }] } as Partial<TaskRow>), NOW), 'active')
  })

  test('attention wins over active when a row matches both', () => {
    const row = makeRow({ agents: [{ state: 'waiting' }], taktRuns: [{ kind: 'running' }] } as Partial<TaskRow>)
    assert.equal(classifyRow(row, NOW), 'attention')
  })

  test('completed exactly 24 hours ago is still recent, 1 ms later it is not', () => {
    assert.equal(classifyRow(makeRow({ completedAt: NOW - DAY }), NOW), 'recent')
    assert.equal(classifyRow(makeRow({ completedAt: NOW - DAY - 1 }), NOW), 'idle')
  })

  test('a row that matches nothing is idle', () => {
    assert.equal(classifyRow(makeRow({ agents: [{ state: 'done' }], taktRuns: [{ kind: 'completed' }] } as Partial<TaskRow>), NOW), 'idle')
  })
})

describe('isCleanupCandidate', () => {
  const DAYS = 7
  const candidate = makeRow({ lastActivityAt: NOW - DAYS * DAY - 1 })

  test('a row that meets every condition is a candidate', () => {
    assert.equal(isCleanupCandidate(candidate, 'idle', NOW, DAYS), true)
    for (const state of ['merged', 'closed']) {
      const row = { ...candidate, pr: { state, checks: 'none', changesRequested: false } } as TaskRow
      assert.equal(isCleanupCandidate(row, 'idle', NOW, DAYS), true, state)
    }
  })

  test('only idle rows are candidates', () => {
    assert.equal(isCleanupCandidate(candidate, 'recent', NOW, DAYS), false)
    assert.equal(isCleanupCandidate(candidate, 'active', NOW, DAYS), false)
    assert.equal(isCleanupCandidate(candidate, 'attention', NOW, DAYS), false)
  })

  test('an open PR keeps the row', () => {
    const row = { ...candidate, pr: { state: 'open', checks: 'success', changesRequested: false } } as TaskRow
    assert.equal(isCleanupCandidate(row, 'idle', NOW, DAYS), false)
  })

  test('uncommitted changes or unpushed commits keep the row', () => {
    assert.equal(isCleanupCandidate({ ...candidate, git: { dirty: true, unpushed: 0 } } as TaskRow, 'idle', NOW, DAYS), false)
    assert.equal(isCleanupCandidate({ ...candidate, git: { dirty: false, unpushed: 1 } } as TaskRow, 'idle', NOW, DAYS), false)
  })

  test('unknown git state is not treated as clean', () => {
    assert.equal(isCleanupCandidate({ ...candidate, git: null } as TaskRow, 'idle', NOW, DAYS), false)
    assert.equal(isCleanupCandidate({ ...candidate, git: { dirty: false, unpushed: null } } as TaskRow, 'idle', NOW, DAYS), false)
  })

  test('the main checkout of a project is never a candidate', () => {
    assert.equal(isCleanupCandidate({ ...candidate, isMainWorktree: true } as TaskRow, 'idle', NOW, DAYS), false)
  })

  test('unavailable PR data is not treated as no PR', () => {
    assert.equal(isCleanupCandidate({ ...candidate, prKnown: false }, 'idle', NOW, DAYS), false)
  })

  test('a live agent keeps the row', () => {
    const row = { ...candidate, agents: [{ state: 'done' }] } as unknown as TaskRow
    assert.equal(isCleanupCandidate(row, 'idle', NOW, DAYS), false)
  })

  test('exactly the configured days is not yet a candidate, 1 ms more is', () => {
    assert.equal(isCleanupCandidate({ ...candidate, lastActivityAt: NOW - DAYS * DAY } as TaskRow, 'idle', NOW, DAYS), false)
    assert.equal(isCleanupCandidate({ ...candidate, lastActivityAt: NOW - DAYS * DAY - 1 } as TaskRow, 'idle', NOW, DAYS), true)
  })

  test('the number of days comes from the argument', () => {
    const row = { ...candidate, lastActivityAt: NOW - 3 * DAY - 1 } as TaskRow
    assert.equal(isCleanupCandidate(row, 'idle', NOW, 3), true)
    assert.equal(isCleanupCandidate(row, 'idle', NOW, 7), false)
  })
})

describe('groupAndSort', () => {
  test('pins roots first and orders groups attention, active, recent, idle, newest first inside each', () => {
    const rows = [
      makeRow({ key: 'idle-old', path: '/x/idle-old', lastActivityAt: NOW - 20 * DAY }),
      makeRow({ key: 'idle-new', path: '/x/idle-new', lastActivityAt: NOW - 10 * DAY }),
      makeRow({ key: 'active', path: '/x/active', agents: [{ state: 'working' }], lastActivityAt: NOW - HOUR } as Partial<TaskRow>),
      makeRow({ key: 'recent', path: '/x/recent', completedAt: NOW - HOUR, lastActivityAt: NOW - HOUR }),
      makeRow({ key: 'attention', path: '/x/attention', agents: [{ state: 'waiting' }], lastActivityAt: NOW - 2 * HOUR } as Partial<TaskRow>),
      makeRow({ key: 'root', path: '/x', isRoot: true, agents: [{ state: 'waiting' }], lastActivityAt: NOW } as Partial<TaskRow>)
    ]
    const result = groupAndSort(rows, NOW, 7)
    assert.deepEqual(result.pinned.map((entry) => entry.row.key), ['root'])
    assert.equal(result.pinned[0].group, 'attention')
    assert.deepEqual(
      result.groups.map((group) => group.group),
      ['attention', 'active', 'recent', 'idle']
    )
    assert.deepEqual(
      result.groups.map((group) => group.rows.map((entry) => entry.row.key)),
      [['attention'], ['active'], ['recent'], ['idle-new', 'idle-old']]
    )
    const idle = result.groups[3].rows
    assert.deepEqual(idle.map((entry) => entry.cleanupCandidate), [true, true])
  })
})

test('joins PRs by repository worktree and exact branch before classifying the row', () => {
  const path = T1
  const other = `${ROOT}/worktrees/other-app/t1`
  const branch = 'feature/t1'
  const makeTree = (path: string, repo: string) =>
    ({ path, repo, kind: 'git' as const, branch, displayName: repo, agents: [], lastActivityAt: NOW })
  const failedPr = {
    url: 'https://github.com/example-org/sample-app/pull/1', branch, state: 'open' as const,
    checks: 'failure' as const, changesRequested: false, completedAt: null, draft: false
  }
  const otherPr = { ...failedPr, branch: `${branch}-extra` }
  const rows = buildTasks({
    roots: [{ name: 'example', kind: 'work', path: ROOT }],
    worktrees: [makeTree(path, 'sample-app'), makeTree(other, 'other-app')],
    workspaces: [], sessions: [], taktProjects: [], goals: [],
    prsByPath: new Map([[path, [failedPr]], [other, [otherPr]]])
  })
  const grouped = groupAndSort(rows, NOW, 7)
  assert.equal(grouped.groups[0].rows[0].row.pr?.url, failedPr.url)
  assert.deepEqual(grouped.groups[3].rows.map(({ row }) => [row.path, row.pr]), [[other, null]])
})

test('uses the execution PR URL independently of the row and execution branches', () => {
  const rowPr: PullRequest = {
    url: 'https://github.com/example-org/sample-app/pull/1', branch: 'main', state: 'open',
    checks: 'none', changesRequested: false, completedAt: null, draft: false
  }
  const runPr: PullRequest = {
    ...rowPr, url: 'https://github.com/example-org/sample-app/pull/2', branch: 'feature/example',
    state: 'merged', completedAt: NOW
  }
  const branchOnly: PullRequest = { ...rowPr, url: 'https://github.com/example-org/sample-app/pull/3', branch: 'ols/g001-e1' }
  const [row] = buildTasks({
    roots: [],
    worktrees: [{ path: PROJECT, repo: 'sample-app', kind: 'git', displayName: 'sample-app',
      branch: rowPr.branch, lastActivityAt: NOW, agents: [] }],
    workspaces: [], sessions: [], goals: [],
    taktProjects: [{ projectPath: PROJECT, tasks: [{
      name: 'ols-g001-e1', kind: 'completed', branch: branchOnly.branch, worktreePath: null,
      prUrl: runPr.url, startedAt: NOW - HOUR, completedAt: NOW
    }] }],
    prsByPath: new Map([[PROJECT, [rowPr, branchOnly, runPr]]])
  })

  assert.deepEqual(row.pr, rowPr)
  assert.deepEqual(row.taktRuns[0].pr, runPr)
})

test('groups repeated ols executions and summarizes the most urgent run with its current step', () => {
  const running = {
    name: 'ols-g001-e2', kind: 'running', branch: 'ols/g001-e2', worktreePath: null, prUrl: null,
    startedAt: NOW, completedAt: null,
    progress: {
      mainline: [
        { workflow: 'example-workflow', step: 'plan', mark: 'done' as const, count: 1, children: [] },
        { workflow: 'example-workflow', step: 'verify', mark: 'current' as const, count: 1, children: [] }
      ],
      current: { workflow: 'example-workflow', step: 'verify' },
      status: 'running', iteration: 2, elapsedMs: 10
    }
  }
  const complete = {
    ...running, name: 'ols-g001-e1', branch: 'ols/g001-e1', kind: 'completed',
    completedAt: NOW - HOUR, progress: undefined
  }
  const rows = buildTasks({
    roots: [],
    worktrees: [{ path: PROJECT, repo: 'sample-app', kind: 'git', displayName: 'sample-app', branch: 'main', agents: [], lastActivityAt: NOW }],
    workspaces: [], sessions: [],
    taktProjects: [{ projectPath: PROJECT, tasks: [complete, running] }],
    goals: [{ gid: 'g001', title: 'Example goal', status: 'confirmed',
      executions: [{ eid: 'g001-e1', conclusion: 'not_achieved' }, { eid: 'g001-e2', conclusion: null }] }]
  })
  const { row, summary } = groupAndSort(rows, NOW, 7).groups[1].rows[0]
  assert.deepEqual(row.goals.map((goal) => ({ title: goal.title, executions: goal.executions.map(({ eid }) => eid) })),
    [{ title: 'Example goal', executions: ['g001-e1', 'g001-e2'] }])
  assert.deepEqual(summary, { agent: null, runCount: 2, goalCount: 1,
    run: { name: 'ols-g001-e2', kind: 'running', step: 'verify', position: 2, total: 2 } })
})

describe('buildTasks with task ledgers', () => {
  // Agents started with bin/agent-task in the root workspace's terminal tabs: Orca lists them on the root,
  // and the ledger ties each pane to the task's worktree.
  const LOGIN = `${ROOT}/worktrees/example-project/login-fix`
  const roots = [{ name: 'example', kind: 'private' as const, path: ROOT }]

  function terminal(paneKey: string, state: Agent['state'] = 'working'): Agent {
    return { agent: 'claude', state, title: null, message: null, updatedAt: NOW - HOUR, paneKey, channel: 'terminal', parentPaneKey: null }
  }
  function rootTree(agents: Agent[]): Worktree {
    return { repo: 'example-root', kind: 'folder', displayName: 'example-root', path: ROOT, branch: null, lastActivityAt: NOW - HOUR, agents }
  }
  function ledger(paneKey: string, overrides: Partial<TaskLedger> = {}): TaskLedger {
    return {
      paneKey, terminalHandle: `term_${paneKey}`, root: ROOT, project: 'example-project', slug: 'login-fix',
      name: 'Login fix', worktreePath: LOGIN, branch: 'login-fix', agent: 'claude',
      createdAt: new Date(NOW - 2 * HOUR).toISOString(), endedAt: null, ...overrides
    }
  }
  function build(worktrees: Worktree[], ledgers: TaskLedger[], extra: Partial<Parameters<typeof buildTasks>[0]> = {}) {
    return buildTasks({ roots, worktrees, workspaces: [], sessions: [], taktProjects: [], goals: [], ledgers, ...extra })
  }
  const panes = (row: TaskRow | undefined) => row?.agents.map(({ paneKey }) => paneKey).sort()
  const rowAt = (rows: TaskRow[], path: string) => rows.filter((row) => row.path === path)

  test('ties only the matching root agent to the ledger worktree', () => {
    const tree = rootTree([terminal('tab-1:leaf-1'), terminal('tab-1:leaf-9')])
    const rows = build([tree], [ledger('tab-1:leaf-1')])
    const [task] = rowAt(rows, LOGIN)
    assert.ok(task, 'the ledger makes a row at its worktree path')
    assert.equal(task.key, 'tab-1:leaf-1')
    assert.equal(task.name, 'Login fix')
    assert.equal(task.kind, 'private')
    assert.equal(task.isRoot, false)
    assert.equal(task.isMainWorktree, false)
    assert.equal(task.branch, 'login-fix')
    assert.deepEqual(panes(task), ['tab-1:leaf-1'])
    assert.deepEqual(panes(rows.find(({ key }) => key === 'tab-1:leaf-9')), ['tab-1:leaf-9'])
    assert.deepEqual(panes(rows.find(({ isRoot }) => isRoot)), [])
    // The list Orca returned is left as it was.
    assert.deepEqual(tree.agents.map(({ paneKey }) => paneKey), ['tab-1:leaf-1', 'tab-1:leaf-9'])
  })

  test('the task row takes the work or private kind of its root from the roots setting', () => {
    const workRoot = `${HOME}/src/example-work`
    const path = `${workRoot}/worktrees/example-project/login-fix`
    const rows = buildTasks({
      roots: [...roots, { name: 'work', kind: 'work' as const, path: workRoot }],
      worktrees: [], workspaces: [], sessions: [], taktProjects: [], goals: [],
      ledgers: [ledger('tab-2:leaf-1', { root: workRoot, worktreePath: path })]
    })
    assert.equal(rowAt(rows, path)[0]?.kind, 'work')
  })

  test('two tied agents have separate tiles while the Orca worktree keeps its own agent', () => {
    const orcaTree: Worktree = {
      repo: 'example-project', kind: 'git', displayName: 'login-fix', path: LOGIN, branch: 'login-fix',
      lastActivityAt: NOW - 3 * HOUR, agents: [terminal('tab-3:leaf-5')]
    }
    const rows = build([rootTree([terminal('tab-1:leaf-1'), terminal('tab-1:leaf-2'), terminal('tab-1:leaf-9')]), orcaTree], [
      ledger('tab-1:leaf-1', { name: 'Old name', branch: 'old-login-fix', createdAt: new Date(NOW - 5 * HOUR).toISOString() }),
      ledger('tab-1:leaf-2', { name: 'New name', createdAt: new Date(NOW - HOUR).toISOString() })
    ])
    const matches = rowAt(rows, LOGIN)
    assert.equal(matches.length, 3)
    const bandRow = matches.find(({ tileRoot }) => tileRoot === null)
    assert.deepEqual(panes(bandRow), ['tab-3:leaf-5'])
    assert.equal(bandRow?.name, 'New name')
    assert.equal(bandRow?.branch, 'login-fix')
    assert.deepEqual(matches.filter(({ tileRoot }) => tileRoot !== null).map(({ key, branch }) => [key, branch]),
      [['tab-1:leaf-1', 'login-fix'], ['tab-1:leaf-2', 'login-fix']])
    assert.deepEqual(panes(rows.find(({ key }) => key === 'tab-1:leaf-9')), ['tab-1:leaf-9'])
    assert.deepEqual(panes(rows.find(({ isRoot }) => isRoot)), [])
  })

  test('a merged ledger row uses Orca’s branch for its open PR and cleanup eligibility', () => {
    const old = NOW - 30 * DAY
    const pr: PullRequest = {
      branch: 'login-fix-v2', url: 'https://github.com/example/example-project/pull/3', state: 'open', draft: false,
      checks: 'success', changesRequested: false, completedAt: null
    }
    const orcaTree: Worktree = {
      repo: 'example-project', kind: 'git', displayName: 'Orca worktree', path: LOGIN, branch: pr.branch,
      lastActivityAt: old, agents: []
    }
    const taskLedger = ledger('tab-1:leaf-1', { createdAt: new Date(old).toISOString() })
    const state = { prsByPath: new Map([[LOGIN, [pr]]]), gitByPath: new Map([[LOGIN, { dirty: false, unpushed: 0 }]]) }
    const merged = (branch: Worktree['branch']) =>
      groupAndSort(build([{ ...orcaTree, branch }], [taskLedger], state), NOW, 7)
        .groups.flatMap(({ rows }) => rows).find(({ row }) => row.path === LOGIN)

    const current = merged(pr.branch)
    assert.ok(current)
    assert.equal(current.row.name, taskLedger.name)
    assert.equal(current.row.branch, pr.branch)
    assert.deepEqual(current.row.pr, pr)
    assert.equal(current.cleanupCandidate, false)

    const oldBranch = merged(taskLedger.branch)
    assert.ok(oldBranch)
    assert.equal(oldBranch.row.pr, null)
    assert.equal(oldBranch.cleanupCandidate, true)

    const detached = merged(null)
    assert.ok(detached)
    assert.equal(detached.row.branch, null)
    assert.equal(detached.row.pr, null)
  })

  test('a ledger whose pane is absent names a band row while both other agents get their own tiles', () => {
    const rows = build([rootTree([terminal('tab-1:leaf-1'), terminal('tab-1:leaf-9')])], [ledger('tab-9:leaf-9')])
    const [task] = rowAt(rows, LOGIN)
    assert.ok(task)
    assert.equal(task.name, 'Login fix')
    assert.deepEqual(task.agents, [])
    assert.deepEqual(rows.filter(({ tileRoot }) => tileRoot === ROOT).map(({ key }) => key), ['tab-1:leaf-1', 'tab-1:leaf-9'])
  })

  test('ledger activity keeps the latest agent timestamps and drops removed ledger paths', () => {
    const done = terminal('tab-1:leaf-1', 'done')
    const working = { ...terminal('tab-1:leaf-2'), updatedAt: NOW }
    const old = NOW - 2 * HOUR
    const previous = new Map([
      [LOGIN, { lastActivityAt: old, completedAt: old }],
      [T1, { lastActivityAt: old, completedAt: old }]
    ])
    const paths = new Set([LOGIN])
    const observed = observeLedgerActivity(previous, [
      makeRow({ key: LOGIN, path: LOGIN, agents: [working, done] }), makeRow()
    ], paths)

    assert.deepEqual([...observed], [[LOGIN, { lastActivityAt: NOW, completedAt: done.updatedAt }]])
    assert.deepEqual([...observeLedgerActivity(observed, [makeRow({ key: LOGIN, path: LOGIN })], paths)], [...observed])
    assert.equal(previous.size, 2)
    assert.equal(previous.get(LOGIN)?.lastActivityAt, old)
  })

  test('a ledger at the root path itself is not a task and does not rename the root row', () => {
    const rows = build([rootTree([terminal('tab-1:leaf-1')])], [ledger('tab-1:leaf-1', { worktreePath: ROOT, name: 'Not a task' })])
    const [root, tile] = rowAt(rows, ROOT)
    assert.equal(root.name, 'example')
    assert.equal(root.isRoot, true)
    assert.equal(tile.name, 'エージェント')
  })

  test('the task row gets the PR and git state read for its path', () => {
    const pr: PullRequest = {
      branch: 'login-fix', url: 'https://github.com/example/example-project/pull/3', state: 'open', draft: false,
      checks: 'success', changesRequested: false, completedAt: null
    }
    const rows = build([rootTree([])], [ledger('tab-1:leaf-1')], {
      prsByPath: new Map([[LOGIN, [pr]]]), gitByPath: new Map([[LOGIN, { dirty: true, unpushed: 1 }]])
    })
    const [task] = rowAt(rows, LOGIN)
    assert.equal(task.pr?.url, pr.url)
    assert.equal(task.prKnown, true)
    assert.deepEqual(task.git, { dirty: true, unpushed: 1 })
  })

  test('a stopped task row follows the cleanup guards: unknown, dirty or unpushed git keeps it', () => {
    const old = new Date(NOW - 30 * DAY).toISOString()
    const candidate = (git: { dirty: boolean; unpushed: number | null } | undefined) => {
      const rows = build([rootTree([])], [ledger('tab-1:leaf-1', { createdAt: old })], {
        prsByPath: new Map([[LOGIN, []]]), gitByPath: git ? new Map([[LOGIN, git]]) : new Map()
      })
      const { groups } = groupAndSort(rows, NOW, 7)
      const entry = groups.flatMap(({ rows }) => rows).find(({ row }) => row.path === LOGIN)
      assert.ok(entry)
      return entry.cleanupCandidate
    }
    assert.equal(candidate({ dirty: false, unpushed: 0 }), true)
    assert.equal(candidate(undefined), false)
    assert.equal(candidate({ dirty: true, unpushed: 0 }), false)
    assert.equal(candidate({ dirty: false, unpushed: 2 }), false)
    assert.equal(candidate({ dirty: false, unpushed: null }), false)
  })

  test('merging a ledger into a main checkout keeps it out of the cleanup candidates', () => {
    const main: Worktree = {
      repo: 'example-project', kind: 'git', displayName: 'Example project', path: LOGIN, branch: 'login-fix',
      lastActivityAt: NOW - 30 * DAY, agents: [], isMainWorktree: true
    }
    const rows = build([main], [ledger('tab-1:leaf-1', {
      createdAt: new Date(NOW - 30 * DAY).toISOString()
    })], {
      prsByPath: new Map([[LOGIN, []]]), gitByPath: new Map([[LOGIN, { dirty: false, unpushed: 0 }]])
    })
    const entry = groupAndSort(rows, NOW, 7).groups.flatMap(({ rows }) => rows).find(({ row }) => row.path === LOGIN)
    assert.ok(entry)
    assert.equal(entry.row.name, 'Login fix')
    assert.equal(entry.cleanupCandidate, false)
  })

  test('without ledgers the rows are as before', () => {
    const tree = rootTree([terminal('tab-1:leaf-1')])
    const input = { roots, worktrees: [tree], workspaces: [], sessions: [], taktProjects: [], goals: [] }
    assert.deepEqual(buildTasks({ ...input, ledgers: [] }), buildTasks(input))
    assert.deepEqual(panes(buildTasks(input).find(({ tileRoot }) => tileRoot === ROOT)), ['tab-1:leaf-1'])
  })
})
