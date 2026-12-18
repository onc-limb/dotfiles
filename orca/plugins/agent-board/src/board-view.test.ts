import { setImmediate } from 'node:timers/promises'
import { assert, test } from 'orca/testing'
import {
  canOpenTaskDetail, connectBoard, drawerOpenAfter, drawerRows, drawerShown, escapeTarget, focusTarget, moveSelection,
  rememberTileHeadingScroll, restoreTileHeadingScroll, syncChildren, visibleRows, visibleTiles
} from './board-view.js'
import { parseBoardScope } from './board-scope.js'
import { modelFixture } from './test-data/model-fixture'
import type { OrcaFrameApi } from 'orca/frame'
import type { Agent, BoardSnapshot, Group, GroupedRow, Root, Worktree } from './protocol'
import { LAST_SNAPSHOT, REFRESH_WORKSPACE, SNAPSHOT } from './requests.js'
import { numberTiles, placeChildren, targetCandidates } from './tiles.js'

const { buildTasks, groupAndSort } = modelFixture('board-view')

const NOW = 20 * 86_400_000
const WORK = '/home/example/work/example-root'
const PRIVATE = '/home/example/private/example-root'
const OLD = `${WORK}/old`
const DIRTY = `${WORK}/dirty`
const URI = 'https://github.com/example-org/sample-app/pull/1'

test('a root board shows just that root while a scope board includes every root of its kind', () => {
  const roots = [
    { name: 'Example work', path: WORK + '/', kind: 'work' },
    { name: 'Other work', path: '/home/example/work/other-root', kind: 'work' },
    { name: 'Example private', path: PRIVATE, kind: 'private' }
  ] as const
  const settings = [...roots]
  const worktrees = roots.map(({ path, name }, index) => ({
    path, repo: name, kind: 'folder' as const, displayName: name, branch: null, lastActivityAt: null,
    agents: [{ agent: 'claude', state: 'waiting' as const, title: null, message: null, updatedAt: null, paneKey: `pane-${index}` }]
  }))
  const rows = buildTasks({ roots: settings, worktrees, workspaces: [], sessions: [], goals: [], taktProjects: [] })
  const group = groupAndSort(rows, NOW, 7)
  const keysFor = (file: string) => {
    const spec = parseBoardScope(file, settings)
    return visibleTiles(group.tiles, spec.scope ?? 'all', spec.root).map(({ row }) => row.key)
  }
  assert.deepEqual(keysFor(' Example Work '), ['pane-0'])
  assert.deepEqual(keysFor('work'), ['pane-0', 'pane-1'])
  assert.deepEqual(keysFor('private'), ['pane-2'])
  assert.deepEqual(keysFor(''), ['pane-0', 'pane-1', 'pane-2'])
})

const workRoot: Root = { name: 'Example work', path: WORK, kind: 'work' }
const otherRoot: Root = { name: 'Other work', path: '/home/example/work/other-root', kind: 'work' }
const childPath = `${WORK}/child-worktree`
const parent: Agent = {
  agent: 'claude', state: 'working', title: null, message: null, updatedAt: NOW - 1,
  paneKey: 'parent-pane', terminalId: 'parent-terminal', channel: 'terminal'
}
const child: Agent = {
  ...parent, paneKey: 'child-pane', terminalId: 'child-terminal', parentPaneKey: parent.paneKey,
  state: 'waiting', title: 'Review helper'
}

function boardWithChildren(parentRoot: Root, otherAgents: Agent[] = []): BoardSnapshot {
  const roots = [workRoot, otherRoot]
  const tree = (path: string, kind: Worktree['kind'], agents: Agent[]): Worktree =>
    ({ path, kind, agents, displayName: path, repo: 'example-project', branch: null, lastActivityAt: 0 })
  const worktrees = [tree(parentRoot.path, 'folder', [...otherAgents, parent]), tree(childPath, 'git', [child])]
  const rows = buildTasks({ roots, worktrees, workspaces: [], sessions: [], goals: [], taktProjects: [] })
  return { ...groupAndSort(rows, NOW, 7), roots, appearance: 'app', errors: [], updatedAt: NOW }
}

/** The way the board draws: number the tiles, move children, then fill the drawer with what is left. */
function renderRows(board: BoardSnapshot, root: Root, previous: Parameters<typeof numberTiles>[0] = new Map()) {
  const layout = numberTiles(previous, visibleTiles(board.tiles, root.kind, root), NOW)
  const projected = placeChildren(board, new Set(layout.numbers.keys()))
  const overflowKeys = new Set(layout.overflow.map(({ row }) => row.key))
  const overflow = projected.tiles.filter(({ row }) => overflowKeys.has(row.key))
  const drawer = drawerRows(projected, root.kind, false, overflow)
  const childRow = drawer.groups.flatMap(({ rows }) => rows).find(({ row }) => row.key === childPath)
  const parentTile = projected.tiles.find(({ row }) => row.key === parent.paneKey)
  assert.ok(childRow)
  assert.ok(parentTile)
  return { layout, drawer, childRow, parentTile }
}

test('a root filter restores the child to its band row and showing the parent moves it back once', () => {
  const board = boardWithChildren(otherRoot)
  const original = structuredClone(board)
  const hidden = renderRows(board, workRoot)
  assert.equal(hidden.layout.tiles.length, 0)
  assert.deepEqual(hidden.parentTile.row.children, [])
  assert.deepEqual(hidden.childRow.row.agents, [child])
  assert.equal(hidden.childRow.group, 'attention')
  assert.equal(hidden.childRow.summary.agent?.title, child.title)
  assert.equal(hidden.drawer.attention, 1)
  assert.equal(hidden.childRow.cleanupCandidate, false)

  const shown = renderRows(board, otherRoot, hidden.layout.remembered)
  assert.equal(shown.layout.numbers.get(parent.paneKey!), 1)
  assert.deepEqual(shown.parentTile.row.children, [{ ...child, rowKey: childPath }])
  assert.deepEqual(shown.childRow.row.agents, [])
  // The waiting child now counts on the tile of its parent, not on its own row in the drawer.
  assert.equal(shown.drawer.attention, 0)
  assert.deepEqual(targetCandidates(shown.parentTile.row, new Map()).map((target) => target.kind === 'terminal' && target.paneKey),
    [parent.paneKey])
  assert.deepEqual(board, original)
})

test('an overflowing parent loses its child to the drawer until a number becomes available', () => {
  const otherAgents = Array.from({ length: 7 }, (_, index): Agent =>
    // The occupants wait for an answer too, so the parent (with a waiting child) is still the one left over.
    ({ ...parent, paneKey: `occupant-${index}`, state: 'waiting', updatedAt: NOW }))
  const overflow = renderRows(boardWithChildren(workRoot, otherAgents), workRoot)
  assert.deepEqual(overflow.layout.overflow.map(({ row }) => row.key), [parent.paneKey])
  assert.deepEqual(overflow.parentTile.row.children, [])
  assert.deepEqual(overflow.childRow.row.agents, [child])
  assert.equal(overflow.childRow.group, 'attention')
  assert.equal(overflow.childRow.summary.agent?.paneKey, child.paneKey)
  assert.deepEqual(overflow.drawer.overflow.map(({ row }) => row.key), [parent.paneKey])
  // The waiting child on its own row; the seven waiting occupants are tiles, not drawer rows.
  assert.equal(overflow.drawer.attention, 1)

  const numbered = renderRows(boardWithChildren(workRoot, otherAgents.slice(1)), workRoot, overflow.layout.remembered)
  assert.equal(numbered.layout.numbers.get(parent.paneKey!), 1)
  assert.deepEqual(numbered.layout.overflow, [])
  assert.deepEqual(numbered.parentTile.row.children.map(({ paneKey }) => paneKey), [child.paneKey])
  assert.deepEqual(numbered.childRow.row.agents, [])
  // The parent tile now carries the waiting child, so nothing in the drawer needs attention.
  assert.equal(numbered.drawer.attention, 0)
})

test('replaced headings restore scroll positions by pane key and new panes start at zero', () => {
  const heading = (key: string, scrollTop = 0) => ({
    scrollTop,
    querySelector: (selector: string) => selector === 'button[data-key]'
      ? { getAttribute: (name: string) => name === 'data-key' ? key : null }
      : null
  })
  let headings = [heading('pane-one', 40), heading('pane-two', 15), heading('pane-removed', 65)]
  const container = { querySelectorAll: (selector: string) => selector === '.tile-heading' ? headings : [] }
  const positions = rememberTileHeadingScroll(container as unknown as HTMLElement)
  headings = [heading('pane-new'), heading('pane-two'), heading('pane-one')]
  restoreTileHeadingScroll(container as unknown as HTMLElement, positions)
  assert.deepEqual(headings.map(({ scrollTop }) => scrollTop), [0, 15, 40])
})

test('keeps the current recipient and detail aligned during a send', () => {
  assert.equal(canOpenTaskDetail('other-tile', 'selected', true, true), false)
  assert.equal(canOpenTaskDetail('selected', 'selected', true, true), true)
  assert.equal(canOpenTaskDetail('other-tile', 'selected', true, false), true)
  assert.equal(canOpenTaskDetail('band-row', 'selected', false, true), true)
})

function snapshot(waiting: boolean, showPrivate = true): BoardSnapshot {
  const worktree = (base: string) => ({
    path: `${base}/sample-app`, repo: 'sample-app', kind: 'git' as const, displayName: 'sample-app', branch: 'main',
    lastActivityAt: NOW,
    agents: [{ agent: 'claude', state: waiting ? 'waiting' as const : 'working' as const,
      message: waiting ? 'Waiting for reply' : 'Running checks', updatedAt: NOW, title: null }]
  })
  const rows = buildTasks({
    roots: [{ name: 'example-work', path: WORK, kind: 'work' }, { name: 'example-private', path: PRIVATE, kind: 'private' }],
    worktrees: [
      worktree(WORK), ...(showPrivate ? [worktree(PRIVATE)] : []),
      { ...worktree(WORK), path: OLD, agents: [], lastActivityAt: 0 },
      { ...worktree(WORK), path: DIRTY, agents: [], lastActivityAt: 1 }
    ],
    workspaces: [], sessions: [], goals: [], taktProjects: [],
    gitByPath: new Map([[OLD, { dirty: false, unpushed: 0 }], [DIRTY, { dirty: true, unpushed: 0 }]]),
    prsByPath: new Map([[OLD, []], [DIRTY, []], [`${WORK}/sample-app`, [{
      url: URI, branch: 'main', state: 'open', draft: false, checks: 'pending', changesRequested: false, completedAt: null
    }]]])
  })
  return { ...groupAndSort(rows, NOW, 7), roots: [], appearance: 'app', errors: [], updatedAt: NOW }
}

/** How many rows and tiles of a snapshot need attention; tells the drawn snapshots apart. */
function attentionCount({ tiles, pinned, groups }: BoardSnapshot) {
  return [...tiles, ...pinned, ...groups.flatMap(({ rows }) => rows)].filter(({ group }) => group === 'attention').length
}

test('scope and cleanup filters drive the drawer rows, their attention count and keyboard order', () => {
  const board = snapshot(true)
  const scoped = drawerRows(board, 'work', true, [])
  assert.equal(scoped.attention, 1)
  assert.deepEqual(scoped.keys, [WORK, `${WORK}/sample-app`, OLD])
  assert.equal(drawerRows(board, 'all', false, []).attention, 2)
  assert.deepEqual(drawerRows(board, 'private', false, []).keys, [PRIVATE, `${PRIVATE}/sample-app`])
  assert.deepEqual(drawerRows(board, 'all', false, []).groups.find(({ group }) => group === 'idle')?.rows.map(({ row }) => row.key),
    [DIRTY, OLD])
  assert.equal(moveSelection(scoped.keys, WORK, 1), `${WORK}/sample-app`)
  assert.equal(moveSelection(scoped.keys, OLD, 1), OLD)
  assert.equal(moveSelection(scoped.keys, `${WORK}/sample-app`, -1), WORK)
  assert.equal(scoped.groups[0].rows[0].summary.agent?.message, 'Waiting for reply')
  assert.equal(scoped.groups[0].rows[0].row.pr?.url, URI)
})

test('one connected editor consumes replacement snapshots from three notifications, both timers, and manual refresh', async () => {
  const listeners = new Map<string, (payload: unknown) => Promise<void>>()
  const intervals = new Map<number, () => void>()
  const requests: [string, unknown][] = []
  const renders: BoardSnapshot[] = []
  const errors: unknown[] = []
  const timerSnapshots: BoardSnapshot[] = []
  let next = snapshot(false)
  const fakeFrame = {
    on(event: string, handler: (payload: unknown) => Promise<void>) {
      listeners.set(event, handler)
      return { dispose() { listeners.delete(event) } }
    },
    plugin: {
      async request(name: string, input: unknown) {
        if (name === LAST_SNAPSHOT) return null
        requests.push([name, input])
        return timerSnapshots.shift() ?? next
      }
    }
  }
  const connection = connectBoard(fakeFrame as unknown as OrcaFrameApi, (value) => renders.push(value), (error) => errors.push(error), {
    setInterval(callback, delay) {
      intervals.set(Number(delay), callback)
      return Number(delay)
    },
    clearInterval(delay) { intervals.delete(Number(delay)) }
  })
  try {
    await setImmediate()
    assert.equal(attentionCount(renders.at(-1)!), 0)
    next = snapshot(true)
    await listeners.get('agent.status.changed')?.({ workspaceId: 'work-event', workspaceListId: 'work-list' })
    assert.equal(attentionCount(renders.at(-1)!), 2)
    next = snapshot(true, false)
    await listeners.get('workspace.removed')?.({ workspaceId: 'private-event', path: PRIVATE })
    assert.equal(attentionCount(renders.at(-1)!), 1)
    next = snapshot(true)
    await listeners.get('workspace.created')?.({ workspaceId: 'private-event', path: PRIVATE })
    assert.equal(attentionCount(renders.at(-1)!), 2)
    timerSnapshots.push(snapshot(false), snapshot(true, false))
    intervals.get(15_000)?.()
    intervals.get(60_000)?.()
    await setImmediate()
    assert.deepEqual(renders.slice(-2).map(attentionCount), [0, 1])
    await connection.refresh()
    assert.equal(attentionCount(renders.at(-1)!), 2)
    assert.deepEqual(requests, [
      [SNAPSHOT, { scope: 'all' }],
      [REFRESH_WORKSPACE, { workspaceId: 'work-event', workspaceListId: 'work-list' }],
      [REFRESH_WORKSPACE, { workspaceId: 'private-event', path: PRIVATE, removed: true }],
      [REFRESH_WORKSPACE, { workspaceId: 'private-event', path: PRIVATE }],
      [SNAPSHOT, { scope: 'fast' }],
      [SNAPSHOT, { scope: 'slow' }],
      [SNAPSHOT, { scope: 'all' }]
    ])
    assert.equal(renders.length, 7)

    const target = { workspaceId: 'private-event', path: PRIVATE }
    for (const event of ['agent.status.changed', 'workspace.created']) {
      const requestCount: number = requests.length
      const refresh = connection.refresh()
      void listeners.get('workspace.removed')?.(target)
      void listeners.get(event)?.(target)
      await refresh
      assert.deepEqual(requests.slice(requestCount), [
        [SNAPSHOT, { scope: 'all' }],
        [REFRESH_WORKSPACE, event === 'agent.status.changed' ? { ...target, removed: true } : target]
      ])
    }
    assert.deepEqual(errors, [])
  } finally {
    connection.dispose()
  }
  assert.deepEqual([...intervals], [])
  assert.deepEqual([...listeners], [])
})

test('timed snapshots wait while the board is out of sight, and only a full refresh reads the conversations again', async () => {
  const intervals = new Map<number, () => void>()
  const requests: unknown[] = []
  const reloads: boolean[] = []
  let hidden = false
  let shown = () => {}
  const fakeFrame = {
    on: () => ({ dispose() {} }),
    plugin: {
      async request(name: string, input: unknown) {
        if (name === LAST_SNAPSHOT) return null
        requests.push(input)
        return snapshot(false)
      }
    }
  }
  const connection = connectBoard(fakeFrame as unknown as OrcaFrameApi, (_value, reload) => reloads.push(reload), () => {}, {
    setInterval(callback, delay) {
      intervals.set(Number(delay), callback)
      return Number(delay)
    },
    clearInterval(delay) { intervals.delete(Number(delay)) }
  }, undefined, undefined, { isHidden: () => hidden, onShown: (callback) => { shown = callback } })
  try {
    await setImmediate()
    intervals.get(15_000)?.()
    await setImmediate()
    assert.deepEqual(requests, [{ scope: 'all' }, { scope: 'fast' }])
    assert.deepEqual(reloads, [true, false])
    hidden = true
    intervals.get(15_000)?.()
    intervals.get(60_000)?.()
    intervals.get(15_000)?.()
    await setImmediate()
    assert.equal(requests.length, 2, 'nothing is read while the board is hidden')
    hidden = false
    shown()
    await setImmediate()
    await setImmediate()
    assert.deepEqual(requests.slice(2), [{ scope: 'slow' }, { scope: 'fast' }], 'each missed scope is read once')
    await connection.refresh()
    assert.equal(reloads.at(-1), true)
  } finally {
    connection.dispose()
  }
})

test('syncChildren moves only the children out of place and removes the rest', () => {
  class Node {
    children: Node[] = []
    parent: Node | null = null
    moves = 0
    insertBefore(node: Node, before: Node | null) {
      node.remove()
      node.moves += 1
      const index = before ? this.children.indexOf(before) : -1
      node.parent = this
      this.children.splice(index < 0 ? this.children.length : index, 0, node)
      return node
    }
    remove() {
      if (!this.parent) return
      this.parent.children = this.parent.children.filter((child) => child !== this)
      this.parent = null
    }
  }
  const parent = new Node()
  const [a, b, c, d] = [new Node(), new Node(), new Node(), new Node()]
  const sync = (nodes: Node[]) => syncChildren(parent as unknown as Element, nodes as unknown as Element[])
  sync([a, b, c])
  assert.deepEqual(parent.children, [a, b, c])
  for (const node of [a, b, c]) node.moves = 0
  sync([a, b, c])
  assert.deepEqual([a, b, c].map(({ moves }) => moves), [0, 0, 0], 'children in place stay in the page')
  sync([a, d, c])
  assert.deepEqual(parent.children, [a, d, c])
  assert.deepEqual([a.moves, c.moves, d.moves], [0, 0, 1])
  assert.equal(b.parent, null)
  sync([a])
  assert.deepEqual(parent.children, [a])
})

test('restores the focused row independently of selection and moves from the focused row', () => {
  const keys = ['A', 'B', 'C']
  assert.equal(focusTarget(keys, 'B', 'A'), 'B')
  assert.equal(moveSelection(keys, 'B', 1), 'C')
  assert.equal(focusTarget(['A', 'C'], 'B', 'A'), 'A')
  assert.equal(focusTarget(['C'], 'B', 'A'), 'C')
})

test('hands each agent status notification, with its pane and terminal, to the optional listener and still refreshes', async () => {
  const listeners = new Map<string, (payload: unknown) => Promise<void>>()
  const requests: string[] = []
  const statuses: unknown[] = []
  const fakeFrame = {
    on(event: string, handler: (payload: unknown) => Promise<void>) {
      listeners.set(event, handler)
      return { dispose() { listeners.delete(event) } }
    },
    plugin: {
      async request(name: string) {
        if (name === LAST_SNAPSHOT) return null
        requests.push(name)
        return snapshot(false)
      }
    }
  }
  const connection = connectBoard(fakeFrame as unknown as OrcaFrameApi, () => {}, () => {},
    { setInterval: () => 0, clearInterval() {} }, (payload) => statuses.push(payload))
  try {
    await setImmediate()
    const payload = {
      workspaceId: 'work-event', paneKey: 'tab-1:pane-2', terminalId: 'terminal-7', state: 'working', receivedAt: NOW
    }
    await listeners.get('agent.status.changed')?.(payload)
    await listeners.get('workspace.created')?.({ workspaceId: 'work-event', path: WORK })
    assert.deepEqual(statuses, [payload])
    assert.deepEqual(requests, [SNAPSHOT, REFRESH_WORKSPACE, REFRESH_WORKSPACE])
  } finally {
    connection.dispose()
  }
})

test('keeps a request error across view changes and clears it on the next successful request', async () => {
  const error = new Error('Refresh unavailable')
  const renders: BoardSnapshot[] = []
  const seenErrors: unknown[] = []
  let shouldFail = false
  const fakeFrame = {
    on() { return { dispose() {} } },
    plugin: {
      async request(name: string) {
        if (name === LAST_SNAPSHOT) return null
        if (shouldFail) throw error
        return snapshot(true)
      }
    }
  }
  const connection = connectBoard(fakeFrame as unknown as OrcaFrameApi, (value) => renders.push(value),
    () => seenErrors.push(connection.currentError()), { setInterval: () => 0, clearInterval() {} })
  try {
    await setImmediate()
    shouldFail = true
    await connection.refresh()
    assert.deepEqual(seenErrors, [error])
    visibleRows(renders[0], 'work', false)
    assert.equal(connection.currentError(), error)
    visibleRows(renders[0], 'work', true)
    assert.equal(connection.currentError(), error)
    shouldFail = false
    await connection.refresh()
    assert.equal(connection.currentError(), undefined)
    assert.equal(renders.length, 2)
  } finally {
    connection.dispose()
  }
})

test('draws the last snapshot the worker kept at once, then the fresh one without reloading conversations twice', async () => {
  const renders: [string, boolean][] = []
  let finish: (value: BoardSnapshot) => void = () => {}
  const fresh = new Promise<BoardSnapshot>((resolve) => { finish = resolve })
  const last = { ...snapshot(false), updatedAt: NOW - 1 }
  const fakeFrame = {
    on() { return { dispose() {} } },
    plugin: { async request(name: string) { return name === LAST_SNAPSHOT ? last : fresh } }
  }
  const connection = connectBoard(fakeFrame as unknown as OrcaFrameApi,
    (value, reload) => renders.push([value === last ? 'last' : 'fresh', reload]), () => {},
    { setInterval: () => 0, clearInterval() {} })
  try {
    await setImmediate()
    assert.deepEqual(renders, [['last', false]])
    finish(snapshot(true))
    await setImmediate()
    assert.deepEqual(renders, [['last', false], ['fresh', false]])
    await connection.refresh()
    assert.deepEqual(renders.at(-1), ['fresh', true])
  } finally {
    connection.dispose()
  }
})

test('ignores a last snapshot that arrives after the fresh one', async () => {
  const renders: string[] = []
  let finish: (value: BoardSnapshot | null) => void = () => {}
  const late = new Promise<BoardSnapshot | null>((resolve) => { finish = resolve })
  const fakeFrame = {
    on() { return { dispose() {} } },
    plugin: { async request(name: string) { return name === LAST_SNAPSHOT ? late : snapshot(true) } }
  }
  const connection = connectBoard(fakeFrame as unknown as OrcaFrameApi, () => renders.push('render'), () => {},
    { setInterval: () => 0, clearInterval() {} })
  try {
    await setImmediate()
    finish(snapshot(false))
    await setImmediate()
    assert.deepEqual(renders, ['render'])
  } finally {
    connection.dispose()
  }
})

test('a last snapshot that fails to draw is skipped, and the fresh one still draws', async () => {
  const renders: string[] = []
  const fakeFrame = {
    on() { return { dispose() {} } },
    plugin: { async request(name: string) { return name === LAST_SNAPSHOT ? { broken: true } : snapshot(true) } }
  }
  const connection = connectBoard(fakeFrame as unknown as OrcaFrameApi, (value) => {
    if (!('groups' in value)) throw new TypeError('example old snapshot')
    renders.push('fresh')
  }, () => {}, { setInterval: () => 0, clearInterval() {} })
  try {
    await setImmediate()
    await setImmediate()
    assert.deepEqual(renders, ['fresh'])
  } finally {
    connection.dispose()
  }
})

/** A drawer row; only the key, the kind, the group and the cleanup mark matter to the drawer. */
function drawerEntry(key: string, group: Group, kind: 'work' | 'private', cleanupCandidate = false): GroupedRow {
  return { row: { key, kind }, group, summary: { agent: null, runCount: 0, goalCount: 0, run: null }, cleanupCandidate } as unknown as GroupedRow
}

function drawerBoard(): BoardSnapshot {
  return {
    tiles: [], roots: [], appearance: 'app', errors: [], updatedAt: NOW,
    pinned: [drawerEntry('pinned-root', 'attention', 'work')],
    groups: [
      { group: 'attention', rows: [drawerEntry('waiting-task', 'attention', 'work')] },
      { group: 'active', rows: [] },
      { group: 'recent', rows: [drawerEntry('private-done', 'recent', 'private')] },
      { group: 'idle', rows: [drawerEntry('old-clean', 'idle', 'work', true), drawerEntry('old-dirty', 'idle', 'work')] }
    ]
  }
}
const leftOver = [drawerEntry('left-over-failed', 'attention', 'work'), drawerEntry('left-over-idle', 'idle', 'work')]
const groupKeys = (drawer: ReturnType<typeof drawerRows>) =>
  drawer.groups.map(({ group, rows }) => [group, rows.map(({ row }) => row.key)])

test('the drawer lists the tiles that did not fit first, then the pinned rows, then each group that has rows', () => {
  const drawer = drawerRows(drawerBoard(), 'all', false, leftOver)
  assert.deepEqual(drawer.overflow.map(({ row }) => row.key), ['left-over-failed', 'left-over-idle'])
  assert.deepEqual(drawer.pinned.map(({ row }) => row.key), ['pinned-root'])
  assert.deepEqual(groupKeys(drawer), [
    ['attention', ['waiting-task']], ['recent', ['private-done']], ['idle', ['old-clean', 'old-dirty']]
  ])
  assert.deepEqual(drawer.keys,
    ['left-over-failed', 'left-over-idle', 'pinned-root', 'waiting-task', 'private-done', 'old-clean', 'old-dirty'])
  // The left-over tile, the pinned row and the grouped row that need attention.
  assert.equal(drawer.attention, 3)
  assert.equal(drawer.cleanupCount, 1)
})

test('showing only cleanup candidates drops the other idle rows, left-over tiles included, and keeps everything else', () => {
  const drawer = drawerRows(drawerBoard(), 'all', true, leftOver)
  assert.deepEqual(drawer.overflow.map(({ row }) => row.key), ['left-over-failed'])
  assert.deepEqual(drawer.pinned.map(({ row }) => row.key), ['pinned-root'])
  assert.deepEqual(groupKeys(drawer), [['attention', ['waiting-task']], ['recent', ['private-done']], ['idle', ['old-clean']]])
  assert.deepEqual(drawer.keys, ['left-over-failed', 'pinned-root', 'waiting-task', 'private-done', 'old-clean'])
  assert.equal(drawer.attention, 3)
})

test('the drawer follows the scope, and a scope without rows leaves the drawer empty with nothing to count', () => {
  const work = drawerRows(drawerBoard(), 'work', false, [])
  assert.deepEqual(groupKeys(work), [['attention', ['waiting-task']], ['idle', ['old-clean', 'old-dirty']]])
  assert.equal(work.attention, 2)
  const empty = drawerRows({ ...drawerBoard(), pinned: [], groups: drawerBoard().groups.map(({ group }) => ({ group, rows: [] })) },
    'all', false, [])
  assert.deepEqual(empty.keys, [])
  assert.deepEqual(empty.groups, [])
  assert.equal(empty.attention, 0)
  assert.equal(empty.cleanupCount, 0)
})

test('the menu button and Ctrl+Shift+B toggle the drawer, and Esc or the close button only close it', () => {
  assert.equal(drawerOpenAfter(false, 'toggle'), true)
  assert.equal(drawerOpenAfter(true, 'toggle'), false)
  assert.equal(drawerOpenAfter(true, 'close'), false)
  assert.equal(drawerOpenAfter(false, 'close'), false)
})

test('toggling the drawer while a detail is shown always opens it, since the detail hides it', () => {
  assert.equal(drawerOpenAfter(true, 'toggle', true), true)
  assert.equal(drawerOpenAfter(false, 'toggle', true), true)
  assert.equal(drawerOpenAfter(true, 'close', true), false)
})

test('Esc closes the open detail first, then the drawer, and otherwise does nothing', () => {
  assert.equal(escapeTarget(true, true), 'detail')
  assert.equal(escapeTarget(true, false), 'detail')
  assert.equal(escapeTarget(false, true), 'drawer')
  assert.equal(escapeTarget(false, false), null)
})

test('the drawer is shown only when it is open and no detail is displayed', () => {
  assert.equal(drawerShown(false, false), false)
  assert.equal(drawerShown(false, true), false)
  assert.equal(drawerShown(true, false), true)
  assert.equal(drawerShown(true, true), false)
})
