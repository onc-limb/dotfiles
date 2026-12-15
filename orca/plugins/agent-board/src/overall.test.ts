// The overall-progress panels: root agents not tied to a task ledger leave the tiles for one panel per root,
// which is chosen by click or Ctrl+Shift+0 and sends through the same targets as a tile.
// Pure functions over made-up rows (example-root, example-project, login-fix); no Orca and no files.
import { assert, describe, test } from 'orca/testing'
import { buildTasks, groupAndSort } from './model'
import type { Agent, BoardScope, BoardSnapshot, GroupedRow, TaktProject, TaskLedger, Worktree } from './protocol'
import { visibleRows } from './board-view.js'
import { createTileFeeds } from './feeds.js'
import {
  bandRows, bandSummary, boardLayout, boardShortcut, cycleTarget, detailEntry, overallAgent, resolveSelection,
  selectTiles, sendAddress, splitOverall, targetKey
} from './tiles.js'
import { selectedTargetLabel, targetLabels } from './tile-view.js'

const HOUR = 60 * 60 * 1000
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0)
const WORK_ROOT = '/home/example/src/example-root'
const PRIVATE_ROOT = '/home/example/src/example-home'
const LOGIN = `${WORK_ROOT}/worktrees/example-project/login-fix`
const ROOTS = [
  { name: 'example', kind: 'work' as const, path: WORK_ROOT },
  { name: 'home', kind: 'private' as const, path: PRIVATE_ROOT }
]
const overallKey = (path: string) => JSON.stringify(['overall', path])

function terminal(paneKey: string, state: Agent['state'] = 'working', updatedAt = NOW - HOUR): Agent {
  return {
    agent: 'claude', state, title: `agent ${paneKey}`, message: null, updatedAt, paneKey,
    channel: 'terminal', parentPaneKey: null, terminalId: `terminal-${paneKey}`
  }
}

function rootTree(path: string, agents: Agent[]): Worktree {
  return { repo: path.split('/').at(-1)!, kind: 'folder', displayName: path.split('/').at(-1)!, path, branch: null, lastActivityAt: NOW - HOUR, agents }
}

function ledger(paneKey: string, overrides: Partial<TaskLedger> = {}): TaskLedger {
  return {
    paneKey, terminalHandle: `term_${paneKey}`, root: WORK_ROOT, project: 'example-project', slug: 'login-fix',
    name: 'Login fix', worktreePath: LOGIN, branch: 'login-fix', agent: 'claude',
    createdAt: new Date(NOW - 2 * HOUR).toISOString(), ...overrides
  } as TaskLedger
}

function snapshot(worktrees: Worktree[], ledgers: TaskLedger[] = [], taktProjects: TaktProject[] = []): BoardSnapshot {
  const rows = buildTasks({ roots: ROOTS, worktrees, workspaces: [], sessions: [], taktProjects, goals: [], ledgers })
  return { ...groupAndSort(rows, NOW, 7), defaultScope: 'all', appearance: 'app', quota: null, updatedAt: NOW, errors: [] }
}

function entriesIn(board: BoardSnapshot, scope: BoardScope = 'all'): GroupedRow[] {
  const visible = visibleRows(board, scope, false)
  return [...visible.pinned, ...visible.groups.flatMap(({ rows }) => rows)]
}

const panes = (entry: GroupedRow | undefined) => entry?.row.agents.map(({ paneKey }) => paneKey).sort()
const keys = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }
const ctrlShift0 = { ...keys, key: ')', code: 'Digit0', ctrlKey: true, shiftKey: true }

describe('splitOverall', () => {
  test('root agents left untied go to a panel for their root, and the root does not become a tile for them', () => {
    const board = snapshot([rootTree(WORK_ROOT, [terminal('tab-1:leaf-1'), terminal('tab-1:leaf-9')])], [ledger('tab-1:leaf-1')])
    const { tileEntries, panels } = splitOverall(entriesIn(board))
    assert.equal(panels.length, 1)
    assert.equal(panels[0].row.key, overallKey(WORK_ROOT))
    assert.equal(panels[0].row.name, 'example')
    assert.deepEqual(panes(panels[0]), ['tab-1:leaf-9'])
    assert.deepEqual(panels[0].row.taktRuns, [])
    assert.equal(panels[0].summary.run, null)

    const tiles = selectTiles(tileEntries).tiles
    assert.deepEqual(tiles.map(({ row }) => row.path), [LOGIN])
    assert.deepEqual(panes(tiles[0]), ['tab-1:leaf-1'])
    const root = tileEntries.find(({ row }) => row.path === WORK_ROOT)
    assert.ok(root, 'the root row stays on the board')
    assert.deepEqual(root.row.agents, [])
  })

  test('a root running TAKT stays a tile for the run while its agents go to the panel, with keys that do not collide', () => {
    const run: TaktProject = {
      projectPath: WORK_ROOT,
      tasks: [{
        name: 'ols-g001-e1', kind: 'running', branch: 'ols/g001-e1', worktreePath: '/home/example/takt-clones/ols-g001-e1',
        prUrl: null, startedAt: NOW - HOUR, completedAt: null, runSlug: '20260115-100000-ols-g001-e1-abc123'
      }]
    }
    const board = snapshot([rootTree(WORK_ROOT, [terminal('tab-1:leaf-9')])], [], [run])
    const layout = boardLayout(entriesIn(board))
    const { tiles, panels } = layout
    assert.deepEqual(tiles.map(({ row }) => row.key), [WORK_ROOT])
    assert.deepEqual(tiles[0].row.agents, [])
    assert.deepEqual(tiles[0].row.taktRuns.map(({ name }) => name), ['ols-g001-e1'])
    assert.deepEqual(panels.map(({ row }) => row.key), [overallKey(WORK_ROOT)])
    assert.notEqual(panels[0].row.key, tiles[0].row.key)
    assert.deepEqual(panes(detailEntry(layout, WORK_ROOT)), ['tab-1:leaf-9'])
  })

  test('only roots with untied agents get a panel, in the order of the roots setting', () => {
    const one = snapshot([rootTree(WORK_ROOT, [terminal('tab-1:leaf-9')]), rootTree(PRIVATE_ROOT, [])])
    assert.deepEqual(splitOverall(entriesIn(one)).panels.map(({ row }) => row.key), [overallKey(WORK_ROOT)])

    const both = snapshot([rootTree(PRIVATE_ROOT, [terminal('tab-2:leaf-1')]), rootTree(WORK_ROOT, [terminal('tab-1:leaf-9')])])
    assert.deepEqual(splitOverall(entriesIn(both)).panels.map(({ row }) => row.key), [overallKey(WORK_ROOT), overallKey(PRIVATE_ROOT)])

    const tied = snapshot([rootTree(WORK_ROOT, [terminal('tab-1:leaf-1')])], [ledger('tab-1:leaf-1')])
    assert.deepEqual(splitOverall(entriesIn(tied)).panels, [])
  })

  test('the panels follow the work or private scope of the board', () => {
    const board = snapshot([rootTree(WORK_ROOT, [terminal('tab-1:leaf-9')]), rootTree(PRIVATE_ROOT, [])])
    assert.equal(splitOverall(entriesIn(board, 'all')).panels.length, 1)
    assert.equal(splitOverall(entriesIn(board, 'work')).panels.length, 1)
    const hidden = splitOverall(entriesIn(board, 'private')).panels
    assert.equal(hidden.length, 0)
    assert.equal(boardShortcut(ctrlShift0, 3, hidden.length), null)
  })

  test('task rows pass through unchanged and the snapshot rows are not modified', () => {
    const board = snapshot([rootTree(WORK_ROOT, [terminal('tab-1:leaf-1'), terminal('tab-1:leaf-9')])], [ledger('tab-1:leaf-1')])
    const entries = entriesIn(board)
    const before = JSON.stringify(entries)
    const { tileEntries } = splitOverall(entries)
    const task = entries.find(({ row }) => row.path === LOGIN)
    assert.deepEqual(tileEntries.find(({ row }) => row.path === LOGIN), task)
    assert.equal(JSON.stringify(entries), before)
  })
})

describe('boardLayout', () => {
  test('keeps active root agents out of the stopped count and available in the band and details', () => {
    for (const state of ['working', 'waiting', 'permission', 'done'] as const) {
      const board = snapshot([rootTree(WORK_ROOT, [terminal('tab-1:leaf-9', state)])])
      const layout = boardLayout(entriesIn(board))
      const { pinned } = bandRows(visibleRows(board, 'all', false), layout)

      assert.equal(layout.tiles.length, 0, state)
      assert.equal(layout.panels.length, 1, state)
      assert.equal(bandSummary(layout).stopped, 1, state)
      assert.deepEqual(layout.stopped.map(({ entry }) => entry.row.key), [PRIVATE_ROOT], state)
      assert.deepEqual(panes(pinned.find(({ row }) => row.key === WORK_ROOT)), ['tab-1:leaf-9'], state)
      assert.deepEqual(panes(detailEntry(layout, WORK_ROOT)), ['tab-1:leaf-9'], state)
    }
  })

  test('counts a root with only a completed chat and an empty root as stopped', () => {
    const chat: Agent = { ...terminal('tab-1:leaf-9', 'done'), channel: 'chat' }
    const board = snapshot([rootTree(WORK_ROOT, [chat]), rootTree(PRIVATE_ROOT, [])])
    const layout = boardLayout(entriesIn(board))

    assert.deepEqual(layout.stopped.map(({ entry }) => entry.row.key), [WORK_ROOT, PRIVATE_ROOT])
    assert.equal(bandSummary(layout).stopped, 2)
  })
})

describe('task ledger rows on the tiles and the band', () => {
  test('a task row with a working agent is a tile, and one whose agent ended is in the band', () => {
    const working = snapshot([rootTree(WORK_ROOT, [terminal('tab-1:leaf-1')])], [ledger('tab-1:leaf-1')])
    const live = selectTiles(splitOverall(entriesIn(working)).tileEntries)
    assert.deepEqual(live.tiles.map(({ row }) => row.name), ['Login fix'])

    const ended = snapshot([rootTree(WORK_ROOT, [])], [ledger('tab-1:leaf-1')])
    const stopped = selectTiles(splitOverall(entriesIn(ended)).tileEntries)
    assert.deepEqual(stopped.tiles, [])
    assert.ok(stopped.stopped.some(({ entry }) => entry.row.name === 'Login fix'))
  })
})

describe('choosing a panel and sending to it', () => {
  const board = snapshot([
    rootTree(WORK_ROOT, [terminal('tab-1:leaf-1'), terminal('tab-1:leaf-8', 'waiting', NOW - 2 * HOUR), terminal('tab-1:leaf-9', 'working', NOW)]),
    rootTree(PRIVATE_ROOT, [terminal('tab-2:leaf-1')])
  ], [ledger('tab-1:leaf-1')])
  const { tileEntries, panels } = splitOverall(entriesIn(board))
  const tiles = selectTiles(tileEntries).tiles
  const ids = new Map<string, string>()

  test('Ctrl+Shift+0 chooses the panel, also while typing, and only when there is one', () => {
    assert.deepEqual(boardShortcut(ctrlShift0, tiles.length, panels.length), { action: 'panel' })
    assert.equal(boardShortcut(ctrlShift0, tiles.length, 0), null)
    assert.equal(boardShortcut(ctrlShift0, tiles.length), null)
    assert.equal(boardShortcut({ ...keys, key: '0', code: 'Digit0', ctrlKey: true }, tiles.length, 1), null)
    assert.equal(boardShortcut({ ...keys, key: '0', code: 'Digit0', altKey: true }, tiles.length, 1), null)
    assert.equal(boardShortcut({ ...keys, key: ')', code: 'Digit0', metaKey: true, shiftKey: true }, tiles.length, 1), null)
    assert.equal(boardShortcut({ ...ctrlShift0, altKey: true }, tiles.length, 1), null)
    assert.equal(boardShortcut({ ...ctrlShift0, isComposing: true }, tiles.length, 1), null)
    // The tile digits keep working with panels on the board.
    assert.deepEqual(boardShortcut({ ...keys, key: '@', code: 'Digit1', ctrlKey: true, shiftKey: true }, tiles.length, 1),
      { action: 'tile', number: 1 })
  })

  test('with two roots the first panel is the first root of the setting, and it is number 0', () => {
    assert.deepEqual(panels.map(({ row }) => row.key), [overallKey(WORK_ROOT), overallKey(PRIVATE_ROOT)])
    const selection = resolveSelection(tiles, panels[0].row.key, undefined, ids, undefined, panels)
    assert.equal(selection.key, overallKey(WORK_ROOT))
    assert.equal(selection.number, 0)
    assert.equal(selection.row?.name, 'example')
  })

  test('the panel sends to its agent through the same terminal target as a tile', () => {
    const selection = resolveSelection(tiles, panels[0].row.key, undefined, ids, undefined, panels)
    assert.ok(selection.target)
    assert.deepEqual(sendAddress(selection.target), { kind: 'terminal', paneKey: 'tab-1:leaf-9', terminalId: 'terminal-tab-1:leaf-9' })
    assert.deepEqual(selection.candidates.map((target) => target.kind === 'terminal' ? target.paneKey : null).sort(),
      ['tab-1:leaf-8', 'tab-1:leaf-9'])
  })

  test('a child-only panel displays, reads and addresses the same most recent child', async () => {
    const parent = terminal('tab-1:leaf-1')
    const child = { ...terminal('tab-1:leaf-3', 'working', NOW), parentPaneKey: parent.paneKey, orcaSessionId: 'sess-c' }
    const older = { ...terminal('tab-1:leaf-2'), parentPaneKey: parent.paneKey, orcaSessionId: 'sess-old' }
    const board = snapshot([rootTree(WORK_ROOT, [parent, older, child])], [ledger(parent.paneKey!)])
    const layout = boardLayout(entriesIn(board))
    const panel = layout.panels[0]
    const selection = resolveSelection(layout.tiles, panel.row.key, undefined, ids, undefined, layout.panels)
    const calls: { id: string; limit: number }[] = []
    const feeds = createTileFeeds({
      conversation: async (id, limit) => {
        calls.push({ id, limit })
        return { entries: [], items: [], limited: false, state: null }
      },
      steps: async () => []
    }, () => {})
    feeds.sync([panel], false)
    const history = feeds.get(panel.row.key)

    assert.equal(panel.representative?.paneKey, child.paneKey)
    assert.ok(selection.target?.kind === 'terminal')
    assert.deepEqual(sendAddress(selection.target),
      { kind: 'terminal', paneKey: child.paneKey, terminalId: child.terminalId, orcaSessionId: 'sess-c' })
    assert.ok(history?.kind === 'conversation')
    await history.feed.start()
    assert.deepEqual(calls, [{ id: 'sess-c', limit: 20 }])

    const root = detailEntry(layout, WORK_ROOT)
    assert.ok(root)
    assert.equal(resolveSelection([root], WORK_ROOT, undefined, ids).target, null)
    feeds.sync([root], false)
    assert.equal(feeds.get(WORK_ROOT)?.kind, 'unavailable')
    assert.equal(overallAgent([child, parent])?.paneKey, parent.paneKey)
  })

  test('Alt+arrow cycles between the panel agents', () => {
    const selection = resolveSelection(tiles, panels[0].row.key, undefined, ids, undefined, panels)
    const next = cycleTarget(selection, 1)
    assert.ok(next)
    const moved = resolveSelection(tiles, selection.key, next, ids, undefined, panels)
    assert.ok(moved.target?.kind === 'terminal')
    assert.notEqual(moved.target.paneKey, selection.target?.kind === 'terminal' ? selection.target.paneKey : undefined)
    assert.equal(moved.number, 0)
  })

  test('a tile is still chosen by its number when panels are passed', () => {
    const selection = resolveSelection(tiles, tiles[0].row.key, undefined, ids, undefined, panels)
    assert.equal(selection.number, 1)
    assert.equal(selection.row?.name, 'Login fix')
    assert.ok(selection.target?.kind === 'terminal')
    assert.equal(selection.target.paneKey, 'tab-1:leaf-1')
  })

  test('a panel that is gone clears the selection like a tile that left', () => {
    const gone = resolveSelection(tiles, overallKey('/home/example/src/elsewhere'), undefined, ids, undefined, panels)
    assert.equal(gone.key, undefined)
    assert.equal(gone.target, null)
    assert.equal(resolveSelection(tiles, panels[0].row.key, undefined, ids).key, undefined)
  })

  test('the recipient label names the overall progress panel and its root instead of a tile number', () => {
    const selection = resolveSelection(tiles, panels[0].row.key, undefined, ids, undefined, panels)
    const labels = targetLabels(selection.candidates)
    const text = selectedTargetLabel(selection, labels)
    assert.match(text, /全体の進捗/)
    assert.ok(text.includes('example'), text)
    assert.ok(selection.target && text.includes(labels.get(targetKey(selection.target))!), text)
    assert.ok(!text.includes('［0］'), text)
  })
})
