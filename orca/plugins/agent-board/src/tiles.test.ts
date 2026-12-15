// The tile model: which tasks become tiles, how the board splits, the root agent and send targets.
// Pure functions over made-up rows (example-root, sample-app); no Orca and no files.
import { assert, describe, test } from 'orca/testing'
import { groupAndSort } from './model'
import type { Agent, GroupedRow, TaktRun, TaskRow } from './protocol'
import {
  bandRows, bandSummary, concurrentCount, defaultTarget, resolveSelection, rootAgent, selectTiles, sendModes, targetCandidates, targetKey,
  TileCountError, boardShortcut, cycleTarget, tileLayout, tileNumberForKey, tileOverview
} from './tiles.js'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0)
const ROOT = '/home/example/src/example-root'
const PROJECT = `${ROOT}/sample-app`

function agent(state: Agent['state'], updatedAt: number, extra: Partial<Agent> = {}): Agent {
  return { agent: 'claude', state, title: null, message: null, updatedAt, ...extra }
}

function run(name: string, kind: string, extra: Partial<TaktRun> = {}): TaktRun {
  return {
    name, kind, branch: `ols/${name}`, worktreePath: null, prUrl: null, startedAt: NOW - HOUR, completedAt: null,
    key: JSON.stringify([PROJECT, name]), sessions: [], pr: null, ...extra
  }
}

function row(name: string, lastActivityAt: number, overrides: Partial<TaskRow> = {}): TaskRow {
  const path = `${ROOT}/worktrees/${name}`
  return {
    key: path, path, name, kind: 'private', isRoot: false, isMainWorktree: false, branch: `feature/${name}`,
    workspaceStatus: null, agents: [], sessions: [], taktRuns: [], goals: [], pr: null, prKnown: true,
    git: { dirty: false, unpushed: 0 }, lastActivityAt, completedAt: null, ...overrides
  }
}

function grouped(rows: TaskRow[]): GroupedRow[] {
  const { pinned, groups } = groupAndSort(rows, NOW, 7)
  return [...pinned, ...groups.flatMap(({ rows }) => rows)]
}

const keys = (entries: GroupedRow[]) => entries.map(({ row }) => row.name)

describe('selectTiles', () => {
  test('orders a pinned active row after newer and attention rows in the board input order', () => {
    const entries = grouped([
      row('pinned-old', NOW - 5 * HOUR, { isRoot: true, agents: [agent('working', NOW - 5 * HOUR)] }),
      row('working-new', NOW, { agents: [agent('working', NOW)] }),
      row('waiting', NOW - HOUR, { agents: [agent('waiting', NOW - HOUR)] })
    ])
    assert.deepEqual(keys(entries), ['pinned-old', 'waiting', 'working-new'])
    assert.deepEqual(keys(selectTiles(entries).tiles), ['waiting', 'working-new', 'pinned-old'])
  })

  test('only working, waiting or permission agents and running TAKT make tiles, attention first then newest', () => {
    const entries = grouped([
      row('working-old', NOW - 5 * HOUR, { agents: [agent('working', NOW - 5 * HOUR)] }),
      row('waiting', NOW - 4 * HOUR, { agents: [agent('waiting', NOW - 4 * HOUR)] }),
      row('working-new', NOW - HOUR, { agents: [agent('working', NOW - HOUR)] }),
      row('permission', NOW - 2 * HOUR, { agents: [agent('permission', NOW - 2 * HOUR)] }),
      row('takt-running', NOW - 3 * HOUR, { taktRuns: [run('ols-g001-e1', 'running')] }),
      row('done-only', NOW - 10 * 60_000, { agents: [agent('done', NOW - 10 * 60_000)] }),
      row('takt-pending', NOW - 20 * 60_000, { taktRuns: [run('ols-g002-e1', 'pending')] }),
      row('unknown-only', NOW - 30 * 60_000, { agents: [agent('unknown', NOW - 30 * 60_000)] })
    ])
    const selection = selectTiles(entries)
    assert.deepEqual(keys(selection.tiles), ['permission', 'waiting', 'working-new', 'takt-running', 'working-old'])
    assert.deepEqual(selection.overflow, [])
    assert.deepEqual(selection.stopped.map(({ entry }) => entry.row.name).sort(),
      ['done-only', 'takt-pending', 'unknown-only'])
  })

  test('keeps a terminal Claude as a tile whatever its state, but not a done chat, another terminal agent or a subagent', () => {
    const entries = grouped([
      row('terminal-claude-done', NOW - HOUR, { agents: [agent('done', NOW - HOUR, { channel: 'terminal' })] }),
      row('terminal-claude-unknown', NOW - 2 * HOUR, { agents: [agent('unknown', NOW - 2 * HOUR, { channel: 'terminal' })] }),
      row('chat-claude-done', NOW - 10 * 60_000, { agents: [agent('done', NOW - 10 * 60_000, { channel: 'chat' })] }),
      row('terminal-codex-done', NOW - 20 * 60_000,
        { agents: [agent('done', NOW - 20 * 60_000, { agent: 'codex', channel: 'terminal' })] }),
      row('terminal-subagent-done', NOW - 30 * 60_000,
        { agents: [agent('done', NOW - 30 * 60_000, { channel: 'terminal', parentPaneKey: 'tab-1:leaf-1' })] })
    ])
    const selection = selectTiles(entries)
    assert.deepEqual(keys(selection.tiles), ['terminal-claude-done', 'terminal-claude-unknown'])
    assert.deepEqual(selection.stopped.map(({ entry }) => entry.row.name).sort(),
      ['chat-claude-done', 'terminal-codex-done', 'terminal-subagent-done'])
  })

  test('keeps at most nine tiles and sends the tenth candidate onwards to the band instead of dropping them', () => {
    const rows = Array.from({ length: 11 }, (_, index) =>
      row(`task-${String(index).padStart(2, '0')}`, NOW - index * HOUR, { agents: [agent('working', NOW - index * HOUR)] }))
    const selection = selectTiles(grouped(rows))
    assert.equal(selection.tiles.length, 9)
    assert.deepEqual(keys(selection.tiles), rows.slice(0, 9).map(({ name }) => name))
    assert.deepEqual(keys(selection.overflow), ['task-09', 'task-10'])
    assert.equal(concurrentCount(selection), 11, 'concurrency counts every candidate, not only the nine tiles')
  })

  test('a stopped task whose TAKT run failed carries the attention mark in the band; an idle one does not', () => {
    const selection = selectTiles(grouped([
      row('failed', NOW - HOUR, { taktRuns: [run('ols-g003-e1', 'failed')] }),
      row('idle', NOW - 30 * DAY)
    ]))
    assert.deepEqual(selection.tiles, [])
    assert.deepEqual(selection.stopped.map(({ entry, attention }) => [entry.row.name, attention]).sort(),
      [['failed', true], ['idle', false]])
  })
})

describe('tileLayout', () => {
  test('splits the board by tile count', () => {
    const layouts = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((count) => {
      const { columns, rows } = tileLayout(count)
      return [count, columns, rows]
    })
    assert.deepEqual(layouts, [
      [1, 1, 1], [2, 2, 1], [3, 2, 2], [4, 2, 2], [5, 3, 2], [6, 3, 2], [7, 3, 3], [8, 3, 3], [9, 3, 3]
    ])
  })

  test('refuses a count outside one to nine with a typed error', () => {
    for (const count of [0, 10, -1, 2.5]) {
      assert.throws(() => tileLayout(count), (error: unknown) => error instanceof TileCountError)
    }
  })
})

describe('rootAgent', () => {
  test('picks the most recent agent without a parent and counts the other parentless agents only', () => {
    const agents = [
      agent('working', NOW - 3 * HOUR, { paneKey: 'pane-old', parentPaneKey: null }),
      agent('working', NOW, { paneKey: 'pane-child', parentPaneKey: 'pane-old' }),
      agent('waiting', NOW - HOUR, { paneKey: 'pane-new' }),
      agent('done', NOW - 2 * HOUR, { paneKey: 'pane-other' })
    ]
    const root = rootAgent(agents)
    assert.equal(root.agent?.paneKey, 'pane-new')
    assert.equal(root.others, 2)
  })

  test('has no root and no others when the worktree has no agents', () => {
    assert.deepEqual(rootAgent([]), { agent: null, others: 0 })
  })
})

describe('tileOverview', () => {
  test('describes the most urgent TAKT run, its goal and how many other goals the task has', () => {
    const urgent = run('ols-g010-e1', 'failed', {
      progress: { status: 'failed', iteration: 4, elapsedMs: 90_000, current: null, mainline: [
        { workflow: 'agora-development-core', step: 'plan', mark: 'done', count: 1, children: [] },
        { workflow: 'agora-development-core', step: 'implement', mark: 'current', count: 1, children: [] }
      ] }
    })
    const calm = run('ols-g011-e1', 'completed', { completedAt: NOW - 10 * 60_000 })
    const [entry] = grouped([row('goal-task', NOW - HOUR, {
      taktRuns: [calm, urgent],
      goals: [
        { gid: 'g011', title: 'Calm goal', status: 'confirmed', executions: [{ eid: 'g011-e1', conclusion: null, run: calm }] },
        { gid: 'g010', title: 'Urgent goal', status: 'confirmed', executions: [{ eid: 'g010-e1', conclusion: null, run: urgent }] }
      ]
    })])
    const overview = tileOverview(entry)
    assert.equal(overview?.run.name, 'ols-g010-e1')
    assert.equal(overview?.run.progress?.iteration, 4)
    assert.equal(overview?.goal?.gid, 'g010')
    assert.equal(overview?.otherGoals, 1)
  })

  test('is empty for a task without TAKT runs', () => {
    const [entry] = grouped([row('plain', NOW, { agents: [agent('working', NOW)] })])
    assert.equal(tileOverview(entry), null)
  })
})

describe('band', () => {
  test('counts stopped tasks, cleanup candidates among them, and candidates that did not fit', () => {
    const rows = [
      ...Array.from({ length: 10 }, (_, index) =>
        row(`busy-${index}`, NOW - index * 60_000, { agents: [agent('working', NOW - index * 60_000)] })),
      row('old-clean', NOW - 30 * DAY),
      row('old-dirty', NOW - 30 * DAY, { git: { dirty: true, unpushed: 0 } })
    ]
    const entries = grouped(rows)
    const selection = selectTiles(entries)
    assert.deepEqual(bandSummary(selection), { stopped: 2, cleanup: 1, overflow: 1 })
  })

  test('the opened band lists the visible rows without the ones shown as tiles', () => {
    const rows = [
      row('busy', NOW, { agents: [agent('working', NOW)] }),
      row('idle', NOW - 30 * DAY)
    ]
    const snapshot = groupAndSort(rows, NOW, 7)
    const selection = selectTiles([...snapshot.pinned, ...snapshot.groups.flatMap(({ rows }) => rows)])
    const band = bandRows(snapshot, selection)
    const names = [...band.pinned, ...band.groups.flatMap(({ rows }) => rows)].map(({ row }) => row.name)
    assert.deepEqual(names, ['idle'])
    assert.deepEqual(band.groups.map(({ group }) => group), ['attention', 'active', 'recent', 'idle'])
  })
})

describe('send targets', () => {
  const chat = agent('working', NOW - HOUR, {
    paneKey: 'structured-agent-session-1', orcaSessionId: 'sess-1', channel: 'chat'
  })
  const terminal = agent('waiting', NOW - 2 * HOUR, { paneKey: 'pane-terminal-1', channel: 'terminal' })
  const takt = run('ols-g020-e1', 'running', { runSlug: '20260115-100000-ols-g020-e1-abc123', worktreePath: `${ROOT}/clone` })
  const finished = run('ols-g021-e1', 'completed', { runSlug: '20260115-090000-ols-g021-e1-def456' })

  test('defaults to the root agent and lists every agent plus the running TAKT runs as alternatives', () => {
    const task = row('send-task', NOW, { agents: [chat, terminal], taktRuns: [takt, finished] })
    const terminalIds = new Map([['pane-terminal-1', 'terminal-7']])
    const target = defaultTarget(grouped([task])[0], terminalIds)
    assert.equal(target?.kind, 'chat')
    assert.equal(target?.kind === 'chat' ? target.orcaSessionId : undefined, 'sess-1')

    const candidates = targetCandidates(task, terminalIds)
    assert.deepEqual(candidates.map((candidate) => candidate.kind), ['chat', 'terminal', 'takt'])
    const viaTerminal = candidates.find((candidate) => candidate.kind === 'terminal')
    assert.equal(viaTerminal?.kind === 'terminal' ? viaTerminal.terminalId : undefined, 'terminal-7')
    const viaTakt = candidates.find((candidate) => candidate.kind === 'takt')
    assert.equal(viaTakt?.kind === 'takt' ? viaTakt.runSlug : undefined, takt.runSlug)
    assert.equal(viaTakt?.kind === 'takt' ? viaTakt.projectPath : undefined, PROJECT)
  })

  test('cycles the recipient through the candidates and wraps around at both ends', () => {
    const task = row('cycle-task', NOW, { agents: [chat, terminal], taktRuns: [takt] })
    const ids = new Map([['pane-terminal-1', 'terminal-7']])
    const candidates = targetCandidates(task, ids)
    const keys = candidates.map(targetKey)
    assert.equal(cycleTarget({ target: candidates[0], candidates }, 1), keys[1])
    assert.equal(cycleTarget({ target: candidates[2], candidates }, 1), keys[0])
    assert.equal(cycleTarget({ target: candidates[0], candidates }, -1), keys[2])
    assert.equal(cycleTarget({ target: null, candidates }, 1), keys[0])
    assert.equal(cycleTarget({ target: null, candidates }, -1), keys[2])
    assert.equal(cycleTarget({ target: null, candidates: [] }, 1), undefined)
  })

  test('falls back to the running TAKT run without agents, and has no target when nothing runs', () => {
    const target = defaultTarget(grouped([row('takt-only', NOW, { taktRuns: [finished, takt] })])[0], new Map())
    assert.equal(target?.kind, 'takt')
    assert.equal(target?.kind === 'takt' ? target.runSlug : undefined, takt.runSlug)
    assert.equal(defaultTarget(grouped([row('nothing', NOW, { taktRuns: [finished] })])[0], new Map()), null)
    assert.deepEqual(targetCandidates(row('nothing', NOW, { taktRuns: [finished] }), new Map()), [])
  })

  test('a running non-clone is still tiled but is neither a candidate nor the default recipient', () => {
    const task = row('without-clone', NOW, { taktRuns: [{ ...takt, worktreePath: null }] })
    const [entry] = selectTiles(grouped([task])).tiles
    assert.equal(entry.row.key, task.key)
    assert.deepEqual(targetCandidates(task, new Map()), [])
    assert.equal(defaultTarget(entry, new Map()), null)
  })

  test('prefers the summarized running task when it can receive instructions and preserves an explicit choice', () => {
    const earlier = { ...takt, startedAt: NOW - HOUR }
    const summaryRun = run('summary', 'running', { runSlug: 'summary-slug', worktreePath: `${ROOT}/summary-clone`, startedAt: NOW })
    const task = row('two-runs', NOW, { taktRuns: [earlier, summaryRun] })
    const [entry] = grouped([task])
    const ids = new Map()
    assert.equal(tileOverview(entry)?.run.runSlug, summaryRun.runSlug)
    const preferred = defaultTarget(entry, ids)
    assert.ok(preferred?.kind === 'takt')
    assert.equal(preferred.run, summaryRun)
    const first = targetCandidates(task, ids)[0]
    const chosen = resolveSelection([entry], task.key, targetKey(first), ids).target
    assert.ok(chosen?.kind === 'takt')
    assert.equal(chosen.run, earlier)

    const [withoutClone] = grouped([{ ...task, taktRuns: [earlier, { ...summaryRun, worktreePath: null }] }])
    assert.equal(tileOverview(withoutClone)?.run.runSlug, summaryRun.runSlug)
    const fallback = defaultTarget(withoutClone, ids)
    assert.ok(fallback?.kind === 'takt')
    assert.equal(fallback.run, earlier)
  })

  test('offers interrupting only for a working chat; terminals and TAKT only queue', () => {
    const task = row('send-task', NOW, { agents: [chat, terminal, { ...chat, state: 'waiting', paneKey: 'structured-agent-session-2', orcaSessionId: 'sess-2' }], taktRuns: [takt] })
    const candidates = targetCandidates(task, new Map([['pane-terminal-1', 'terminal-7']]))
    assert.deepEqual(candidates.map((candidate) => [candidate.kind, sendModes(candidate)]), [
      ['chat', ['queue', 'now']], ['terminal', ['queue']], ['chat', ['queue']], ['takt', ['queue']]
    ])
  })

  test('keeps the selected task by key, updates its recipient, and clears selection if the task leaves the tiles', () => {
    const first = row('other', NOW - 1, { agents: [chat] })
    const task = row('selected', NOW, { agents: [chat, terminal] })
    const ids = new Map<string, string>()
    let state = resolveSelection(grouped([first, task]), task.key, undefined, ids)
    assert.equal(state.target?.kind, 'chat')
    assert.equal(state.candidates.length, 1)

    ids.set(terminal.paneKey!, 'terminal-7')
    state = resolveSelection(grouped([first, task]), state.key, state.targetKey, ids)
    const choice = state.candidates.find(({ kind }) => kind === 'terminal')!
    state = resolveSelection(grouped([first, task]), state.key, targetKey(choice), ids)
    assert.equal(state.target?.kind, 'terminal')
    const before = state.number

    ids.set(terminal.paneKey!, 'terminal-8')
    const urgent = { ...first, lastActivityAt: NOW + 1, agents: [{ ...chat, state: 'permission' as const }] }
    state = resolveSelection(grouped([urgent, task]), state.key, state.targetKey, ids)
    assert.equal(state.key, task.key)
    assert.notEqual(state.number, before)
    assert.equal(state.target?.kind === 'terminal' && state.target.terminalId, 'terminal-8')

    const shownKey = state.target && targetKey(state.target)
    assert.ok(shownKey)
    const remaining = grouped([urgent, { ...task, agents: [chat] }])
    const lost = resolveSelection(remaining, state.key, state.targetKey, ids, { key: shownKey })
    assert.equal(lost.target, null)
    assert.equal(lost.missingTargetKey, shownKey)
    assert.match(lost.targetError ?? '', /送り先を選び直してください/)
    assert.ok(lost.candidates[0])
    assert.equal(resolveSelection(remaining, lost.key, targetKey(lost.candidates[0]), ids).target?.kind, 'chat')

    state = resolveSelection(remaining, state.key, state.targetKey, ids)
    assert.equal(state.target?.kind, 'chat')
    assert.equal(state.targetKey, undefined)

    state = resolveSelection(grouped([urgent]), state.key, state.targetKey, ids)
    assert.equal(state.key, undefined)
    assert.equal(state.target, null)
  })

  test('does not redirect a draft when its recipient disappears, and keeps it while it remains', () => {
    const replacement = { ...chat, paneKey: 'structured-agent-session-2', orcaSessionId: 'sess-2', updatedAt: NOW }
    const task = row('draft', NOW, { agents: [chat] })
    const ids = new Map()
    const initial = resolveSelection(grouped([task]), task.key, undefined, ids)
    assert.ok(initial.target)
    const draft = { key: targetKey(initial.target) }
    const both = grouped([{ ...task, agents: [chat, replacement] }])
    const replaced = grouped([{ ...task, agents: [replacement] }])
    // A newer agent appearing must not take over a message that is being written.
    const kept = resolveSelection(both, task.key, undefined, ids, draft).target
    assert.ok(kept?.kind === 'chat')
    assert.equal(kept.orcaSessionId, 'sess-1')
    const lost = resolveSelection(replaced, task.key, undefined, ids, draft)
    assert.equal(lost.target, null)
    assert.equal(lost.missingTargetKey, draft.key)
    assert.equal(resolveSelection(both, task.key, undefined, ids, { key: draft.key, missing: true }).target, null)
    const withoutDraft = resolveSelection(replaced, task.key, undefined, ids).target
    assert.ok(withoutDraft?.kind === 'chat')
    assert.equal(withoutDraft.orcaSessionId, 'sess-2')
    assert.equal(resolveSelection([], task.key, undefined, ids, draft).missingTargetKey, draft.key)
  })
})

describe('tileNumberForKey', () => {
  test('digits one to nine choose a tile outside text fields', () => {
    assert.equal(tileNumberForKey({ key: '3', target: { tagName: 'DIV' } }, 5), 3)
    assert.equal(tileNumberForKey({ key: '9', target: { tagName: 'BODY' } }, 9), 9)
  })

  test('ignores digits typed into the message field or another control, zero, and numbers past the last tile', () => {
    for (const tagName of ['TEXTAREA', 'INPUT', 'SELECT']) {
      assert.equal(tileNumberForKey({ key: '2', target: { tagName } }, 5), null)
    }
    assert.equal(tileNumberForKey({ key: '0', target: { tagName: 'DIV' } }, 5), null)
    assert.equal(tileNumberForKey({ key: '6', target: { tagName: 'DIV' } }, 5), null)
    assert.equal(tileNumberForKey({ key: 'a', target: { tagName: 'DIV' } }, 5), null)
  })
})

describe('boardShortcut', () => {
  const keys = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }

  test('Cmd+Enter and Ctrl+Enter send, but plain Enter and Shift+Enter stay in the message field', () => {
    assert.deepEqual(boardShortcut({ ...keys, key: 'Enter', code: 'Enter', metaKey: true }, 3), { action: 'send' })
    assert.deepEqual(boardShortcut({ ...keys, key: 'Enter', code: 'Enter', ctrlKey: true }, 3), { action: 'send' })
    assert.equal(boardShortcut({ ...keys, key: 'Enter', code: 'Enter' }, 3), null)
    assert.equal(boardShortcut({ ...keys, key: 'Enter', code: 'Enter', metaKey: true, shiftKey: true }, 3), null)
    assert.equal(boardShortcut({ ...keys, key: 'Enter', code: 'Enter', metaKey: true, isComposing: true }, 3), null)
  })

  test('Ctrl+Shift and a digit key choose a tile by the physical key, leaving Alt+digit to the window manager', () => {
    assert.deepEqual(boardShortcut({ ...keys, key: '@', code: 'Digit2', ctrlKey: true, shiftKey: true }, 3), { action: 'tile', number: 2 })
    assert.equal(boardShortcut({ ...keys, key: ')', code: 'Digit0', ctrlKey: true, shiftKey: true }, 3), null)
    assert.equal(boardShortcut({ ...keys, key: '(', code: 'Digit9', ctrlKey: true, shiftKey: true }, 3), null)
    assert.equal(boardShortcut({ ...keys, key: '™', code: 'Digit2', altKey: true }, 3), null)
    assert.equal(boardShortcut({ ...keys, key: '2', code: 'Digit2', ctrlKey: true }, 3), null)
    assert.equal(boardShortcut({ ...keys, key: '@', code: 'Digit2', ctrlKey: true, shiftKey: true, altKey: true }, 3), null)
    assert.equal(boardShortcut({ ...keys, key: '@', code: 'Digit2', metaKey: true, shiftKey: true }, 3), null)
    assert.equal(boardShortcut({ ...keys, key: '2', code: 'Digit2' }, 3), null)
  })

  test('Alt and an up or down arrow move to the previous or next recipient', () => {
    assert.deepEqual(boardShortcut({ ...keys, key: 'ArrowUp', code: 'ArrowUp', altKey: true }, 3), { action: 'target', direction: -1 })
    assert.deepEqual(boardShortcut({ ...keys, key: 'ArrowDown', code: 'ArrowDown', altKey: true }, 3), { action: 'target', direction: 1 })
    assert.equal(boardShortcut({ ...keys, key: 'ArrowDown', code: 'ArrowDown' }, 3), null)
  })
})
