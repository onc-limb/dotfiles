import { setImmediate } from 'node:timers/promises'
import { assert, test } from 'orca/testing'
import { canOpenTaskDetail, connectBoard, focusTarget, moveSelection, visibleRows } from './board-view.js'
import { buildTasks, groupAndSort } from './model'
import type { OrcaFrameApi } from 'orca/frame'
import type { BoardSnapshot } from './protocol'
import { LAST_SNAPSHOT, REFRESH_WORKSPACE, SNAPSHOT } from './requests.js'

const NOW = 20 * 86_400_000
const WORK = '/home/example/work/example-root'
const PRIVATE = '/home/example/private/example-root'
const OLD = `${WORK}/old`
const DIRTY = `${WORK}/dirty`
const URI = 'https://github.com/example-org/sample-app/pull/1'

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
  return { ...groupAndSort(rows, NOW, 7), defaultScope: 'work', appearance: 'app', quota: null, errors: [], updatedAt: NOW }
}

test('scope and cleanup filters preserve the global attention count and drive keyboard order', () => {
  const board = snapshot(true)
  const scoped = visibleRows(board, 'work', true)
  assert.equal(scoped.attention, 2)
  assert.deepEqual(scoped.keys, [WORK, `${WORK}/sample-app`, OLD])
  assert.deepEqual(visibleRows(board, 'private', false).keys, [PRIVATE, `${PRIVATE}/sample-app`])
  assert.deepEqual(visibleRows(board, 'all', false).groups[3].rows.map(({ row }) => row.key), [DIRTY, OLD])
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
    assert.equal(visibleRows(renders.at(-1)!, 'all', false).attention, 0)
    next = snapshot(true)
    await listeners.get('agent.status.changed')?.({ workspaceId: 'work-event', workspaceListId: 'work-list' })
    assert.equal(visibleRows(renders.at(-1)!, 'all', false).attention, 2)
    next = snapshot(true, false)
    await listeners.get('workspace.removed')?.({ workspaceId: 'private-event', path: PRIVATE })
    assert.equal(visibleRows(renders.at(-1)!, 'all', false).attention, 1)
    next = snapshot(true)
    await listeners.get('workspace.created')?.({ workspaceId: 'private-event', path: PRIVATE })
    assert.equal(visibleRows(renders.at(-1)!, 'all', false).attention, 2)
    timerSnapshots.push(snapshot(false), snapshot(true, false))
    intervals.get(15_000)?.()
    intervals.get(60_000)?.()
    await setImmediate()
    assert.deepEqual(renders.slice(-2).map((value) => visibleRows(value, 'all', false).attention), [0, 1])
    await connection.refresh()
    assert.equal(visibleRows(renders.at(-1)!, 'all', false).attention, 2)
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
