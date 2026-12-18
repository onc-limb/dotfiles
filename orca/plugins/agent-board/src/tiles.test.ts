// Keys and recipient selection for numbered agent tiles.
// Pure functions over made-up rows (example-root, sample-app); no Orca and no files.
import { assert, describe, test } from 'orca/testing'
import { modelFixture } from './test-data/model-fixture'
import type { Agent, TaktRun, TaskRow } from './protocol'
import {
  defaultTarget, numberTiles, resolveSelection, sendModes, targetCandidates, targetKey,
  boardShortcut, cycleTarget, neighborTile, tileNumberForKey
} from './tiles.js'

const { groupAndSort } = modelFixture('tiles')

const HOUR = 60 * 60 * 1000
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
    workspaceStatus: null, agents: [], children: [], tileRoot: ROOT, sessions: [], taktRuns: [], goals: [], pr: null, prKnown: true,
    git: { dirty: false, unpushed: 0 }, lastActivityAt, completedAt: null, ...overrides
  }
}

function numbered(rows: TaskRow[], previous: Parameters<typeof numberTiles>[0] = new Map()) {
  return numberTiles(previous, groupAndSort(rows, NOW, 7).tiles, NOW)
}

describe('send targets', () => {
  const chat = agent('working', NOW - HOUR, {
    paneKey: 'structured-agent-session-1', orcaSessionId: 'sess-1', channel: 'chat'
  })
  const terminal = agent('waiting', NOW - 2 * HOUR, { paneKey: 'pane-terminal-1', channel: 'terminal' })
  const takt = run('ols-g020-e1', 'running', { runSlug: '20260115-100000-ols-g020-e1-abc123', worktreePath: `${ROOT}/clone` })
  const finished = run('ols-g021-e1', 'completed', { runSlug: '20260115-090000-ols-g021-e1-def456' })

  test('defaults to the tile agent and lists its running TAKT run as an alternative', () => {
    const task = row('send-task', NOW, { agents: [chat], children: [{ ...terminal, rowKey: ROOT }], taktRuns: [takt, finished] })
    const terminalIds = new Map([['pane-terminal-1', 'terminal-7']])
    const target = defaultTarget(numbered([task]).tiles[0], terminalIds)
    assert.equal(target?.kind, 'chat')
    assert.equal(target?.kind === 'chat' ? target.orcaSessionId : undefined, 'sess-1')

    const candidates = targetCandidates(task, terminalIds)
    assert.deepEqual(candidates.map((candidate) => candidate.kind), ['chat', 'takt'])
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

  test('a linked run without a clone cannot receive instructions', () => {
    const task = row('without-clone', NOW, { agents: [chat], taktRuns: [{ ...takt, worktreePath: null }] })
    const [entry] = numbered([task]).tiles
    assert.deepEqual(targetCandidates(task, new Map()).map(({ kind }) => kind), ['chat'])
    assert.equal(defaultTarget(entry, new Map())?.kind, 'chat')
  })

  test('offers interrupting only for a working chat; terminals and TAKT only queue', () => {
    const task = row('send-task', NOW, { agents: [chat, terminal, { ...chat, state: 'waiting', paneKey: 'structured-agent-session-2', orcaSessionId: 'sess-2' }], taktRuns: [takt] })
    const candidates = targetCandidates(task, new Map([['pane-terminal-1', 'terminal-7']]))
    assert.deepEqual(candidates.map((candidate) => [candidate.kind, sendModes(candidate)]), [
      ['chat', ['queue', 'now']], ['terminal', ['queue']], ['chat', ['queue']], ['takt', ['queue']]
    ])
  })

  test('keeps the selected pane number and explicit TAKT recipient when another agent becomes urgent', () => {
    const first = row('other', NOW - 1, { agents: [{ ...terminal, state: 'working' }] })
    const task = row('selected', NOW, { agents: [chat], taktRuns: [takt] })
    const ids = new Map<string, string>()
    const before = numbered([first, task])
    const choice = targetCandidates(task, ids).find(({ kind }) => kind === 'takt')!
    const initial = resolveSelection(before.tiles, task.key, targetKey(choice), ids)
    assert.equal(initial.number, 1)
    assert.equal(initial.target?.kind, 'takt')

    const urgent = { ...first, agents: [{ ...terminal, state: 'permission' as const }] }
    const next = numbered([urgent, task], before.remembered)
    const selection = resolveSelection(next.tiles, initial.key, initial.targetKey, ids)
    assert.equal(selection.key, task.key)
    assert.equal(selection.number, initial.number)
    assert.equal(selection.target?.kind, 'takt')

    const shownKey = targetKey(choice)
    const remaining = numbered([urgent, { ...task, taktRuns: [] }], next.remembered).tiles
    const lost = resolveSelection(remaining, selection.key, selection.targetKey, ids, { key: shownKey })
    assert.equal(lost.target, null)
    assert.equal(lost.missingTargetKey, shownKey)
    assert.match(lost.targetError ?? '', /送り先を選び直してください/)
    assert.equal(resolveSelection(remaining, lost.key, targetKey(lost.candidates[0]), ids).target?.kind, 'chat')
    assert.equal(resolveSelection(remaining, lost.key, lost.targetKey, ids).target?.kind, 'chat')
    const gone = resolveSelection(numbered([urgent], next.remembered).tiles, selection.key, selection.targetKey, ids)
    assert.equal(gone.key, undefined)
    assert.equal(gone.target, null)
  })

  test('does not redirect a draft when its recipient disappears, and keeps it while it remains', () => {
    const replacement = { ...chat, paneKey: 'structured-agent-session-2', orcaSessionId: 'sess-2', updatedAt: NOW }
    const task = row('draft', NOW, { agents: [chat] })
    const ids = new Map()
    const initial = resolveSelection(numbered([task]).tiles, task.key, undefined, ids)
    assert.ok(initial.target)
    const draft = { key: targetKey(initial.target) }
    const both = numbered([task, row('new-agent', NOW, { agents: [replacement] })]).tiles
    const replaced = numbered([{ ...task, agents: [replacement] }]).tiles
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

const assigned = (count: number) => new Set(Array.from({ length: count }, (_, index) => index + 1))

describe('tileNumberForKey', () => {
  test('digits one to seven choose a tile outside text fields', () => {
    assert.equal(tileNumberForKey({ key: '3', target: { tagName: 'DIV' } }, assigned(5)), 3)
    assert.equal(tileNumberForKey({ key: '7', target: { tagName: 'BODY' } }, assigned(7)), 7)
  })

  test('eight and nine choose no tile, even when those numbers are taken', () => {
    assert.equal(tileNumberForKey({ key: '8', target: { tagName: 'DIV' } }, assigned(9)), null)
    assert.equal(tileNumberForKey({ key: '9', target: { tagName: 'BODY' } }, assigned(9)), null)
  })

  test('ignores digits typed into the message field or another control, zero, and numbers past the last tile', () => {
    for (const tagName of ['TEXTAREA', 'INPUT', 'SELECT']) {
      assert.equal(tileNumberForKey({ key: '2', target: { tagName } }, assigned(5)), null)
    }
    assert.equal(tileNumberForKey({ key: '0', target: { tagName: 'DIV' } }, assigned(5)), null)
    assert.equal(tileNumberForKey({ key: '6', target: { tagName: 'DIV' } }, assigned(5)), null)
    assert.equal(tileNumberForKey({ key: 'a', target: { tagName: 'DIV' } }, assigned(5)), null)
  })
})

describe('boardShortcut', () => {
  const keys = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }

  test('Cmd+Enter and Ctrl+Enter send, but plain Enter and Shift+Enter stay in the message field', () => {
    assert.deepEqual(boardShortcut({ ...keys, key: 'Enter', code: 'Enter', metaKey: true }, assigned(3)), { action: 'send' })
    assert.deepEqual(boardShortcut({ ...keys, key: 'Enter', code: 'Enter', ctrlKey: true }, assigned(3)), { action: 'send' })
    assert.equal(boardShortcut({ ...keys, key: 'Enter', code: 'Enter' }, assigned(3)), null)
    assert.equal(boardShortcut({ ...keys, key: 'Enter', code: 'Enter', metaKey: true, shiftKey: true }, assigned(3)), null)
    assert.equal(boardShortcut({ ...keys, key: 'Enter', code: 'Enter', metaKey: true, isComposing: true }, assigned(3)), null)
  })

  test('Ctrl+Shift and a digit key choose a tile by the physical key, leaving Alt+digit to the window manager', () => {
    assert.deepEqual(boardShortcut({ ...keys, key: '@', code: 'Digit2', ctrlKey: true, shiftKey: true }, assigned(3)), { action: 'tile', number: 2 })
    assert.equal(boardShortcut({ ...keys, key: ')', code: 'Digit0', ctrlKey: true, shiftKey: true }, assigned(3)), null)
    assert.equal(boardShortcut({ ...keys, key: '(', code: 'Digit9', ctrlKey: true, shiftKey: true }, assigned(3)), null)
    assert.equal(boardShortcut({ ...keys, key: '™', code: 'Digit2', altKey: true }, assigned(3)), null)
    assert.equal(boardShortcut({ ...keys, key: '2', code: 'Digit2', ctrlKey: true }, assigned(3)), null)
    assert.equal(boardShortcut({ ...keys, key: '@', code: 'Digit2', ctrlKey: true, shiftKey: true, altKey: true }, assigned(3)), null)
    assert.equal(boardShortcut({ ...keys, key: '@', code: 'Digit2', metaKey: true, shiftKey: true }, assigned(3)), null)
    assert.equal(boardShortcut({ ...keys, key: '2', code: 'Digit2' }, assigned(3)), null)
  })

  test('Ctrl+Shift+7 chooses tile 7, while Ctrl+Shift+8 and Ctrl+Shift+9 choose nothing', () => {
    assert.deepEqual(boardShortcut({ ...keys, key: '&', code: 'Digit7', ctrlKey: true, shiftKey: true }, assigned(9)), { action: 'tile', number: 7 })
    assert.equal(boardShortcut({ ...keys, key: '*', code: 'Digit8', ctrlKey: true, shiftKey: true }, assigned(9)), null)
    assert.equal(boardShortcut({ ...keys, key: '(', code: 'Digit9', ctrlKey: true, shiftKey: true }, assigned(9)), null)
  })

  test('Ctrl+Shift+B opens or closes the task drawer by the physical B key, whatever character it types', () => {
    for (const key of ['B', 'b', 'ı', 'x']) {
      assert.deepEqual(boardShortcut({ ...keys, key, code: 'KeyB', ctrlKey: true, shiftKey: true }, assigned(3)), { action: 'drawer' }, key)
    }
    assert.deepEqual(boardShortcut({ ...keys, key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true }, new Set()), { action: 'drawer' })
  })

  test('the drawer key needs exactly Ctrl and Shift on KeyB and waits while text is being composed', () => {
    assert.equal(boardShortcut({ ...keys, key: 'B', code: 'KeyX', ctrlKey: true, shiftKey: true }, assigned(3)), null)
    assert.equal(boardShortcut({ ...keys, key: 'b', code: 'KeyB', ctrlKey: true }, assigned(3)), null)
    assert.equal(boardShortcut({ ...keys, key: 'B', code: 'KeyB', shiftKey: true }, assigned(3)), null)
    assert.equal(boardShortcut({ ...keys, key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true, altKey: true }, assigned(3)), null)
    assert.equal(boardShortcut({ ...keys, key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true, metaKey: true }, assigned(3)), null)
    assert.equal(boardShortcut({ ...keys, key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true, isComposing: true }, assigned(3)), null)
  })

  test('Alt and an up or down arrow move to the previous or next recipient', () => {
    assert.deepEqual(boardShortcut({ ...keys, key: 'ArrowUp', code: 'ArrowUp', altKey: true }, assigned(3)), { action: 'target', direction: -1 })
    assert.deepEqual(boardShortcut({ ...keys, key: 'ArrowDown', code: 'ArrowDown', altKey: true }, assigned(3)), { action: 'target', direction: 1 })
    assert.equal(boardShortcut({ ...keys, key: 'ArrowDown', code: 'ArrowDown' }, assigned(3)), null)
  })
})

describe('panel keys', () => {
  const keys = { altKey: false, ctrlKey: true, metaKey: false, shiftKey: true }

  test('Ctrl+Shift with an arrow moves the selection, J and K scroll, and M goes to the message field', () => {
    assert.deepEqual(boardShortcut({ ...keys, key: 'ArrowLeft', code: 'ArrowLeft' }, assigned(3)), { action: 'move', direction: 'left' })
    assert.deepEqual(boardShortcut({ ...keys, key: 'ArrowDown', code: 'ArrowDown' }, assigned(3)), { action: 'move', direction: 'down' })
    assert.deepEqual(boardShortcut({ ...keys, key: 'H', code: 'KeyH' }, assigned(3)), { action: 'move', direction: 'left' })
    assert.deepEqual(boardShortcut({ ...keys, key: 'L', code: 'KeyL' }, assigned(3)), { action: 'move', direction: 'right' })
    assert.deepEqual(boardShortcut({ ...keys, key: 'J', code: 'KeyJ' }, assigned(3)), { action: 'scroll', direction: 1 })
    assert.deepEqual(boardShortcut({ ...keys, key: 'K', code: 'KeyK' }, assigned(3)), { action: 'scroll', direction: -1 })
    assert.deepEqual(boardShortcut({ ...keys, key: 'M', code: 'KeyM' }, assigned(3)), { action: 'message' })
    assert.equal(boardShortcut({ ...keys, key: 'ArrowLeft', code: 'ArrowLeft', shiftKey: false }, assigned(3)), null)
    assert.equal(boardShortcut({ ...keys, key: 'J', code: 'KeyJ', metaKey: true }, assigned(3)), null)
    assert.equal(boardShortcut({ ...keys, key: 'M', code: 'KeyM', isComposing: true }, assigned(3)), null)
  })

  // A main tile on the left, two tiles stacked beside it, and one more below on the right.
  const boxes = [
    { key: 'main', left: 0, top: 0, right: 500, bottom: 600 },
    { key: 'a', left: 500, top: 0, right: 800, bottom: 300 },
    { key: 'b', left: 800, top: 0, right: 1100, bottom: 300 },
    { key: 'c', left: 500, top: 300, right: 800, bottom: 600 }
  ]

  test('an arrow chooses the nearest tile that way, preferring one in line', () => {
    assert.equal(neighborTile(boxes, 'main', 'right'), 'a')
    assert.equal(neighborTile(boxes, 'a', 'right'), 'b')
    assert.equal(neighborTile(boxes, 'a', 'down'), 'c')
    assert.equal(neighborTile(boxes, 'c', 'up'), 'a')
    assert.equal(neighborTile(boxes, 'c', 'left'), 'main')
    assert.equal(neighborTile(boxes, 'b', 'left'), 'a')
  })

  test('at the edge nothing is chosen, and with nothing selected the first tile is', () => {
    assert.equal(neighborTile(boxes, 'main', 'left'), undefined)
    assert.equal(neighborTile(boxes, 'b', 'up'), undefined)
    // The main tile is as tall as both rows, so nothing lies above or below it.
    assert.equal(neighborTile(boxes, 'main', 'up'), undefined)
    assert.equal(neighborTile(boxes, 'main', 'down'), undefined)
    assert.equal(neighborTile(boxes, undefined, 'down'), 'main')
    assert.equal(neighborTile([], undefined, 'down'), undefined)
  })
})
