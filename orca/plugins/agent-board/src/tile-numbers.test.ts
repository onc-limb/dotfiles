// Fixed tile numbers: a tile keeps the number it got until it leaves, a freed number goes to the next tile, the
// number decides the slot a tile is drawn in, and the keys choose tiles by number. Also the one-line views of a tied TAKT run and of a child agent.
// Pure functions over made-up keys and rows; no Orca and no files.
import { assert, describe, test } from 'orca/testing'
import { buildRunProgress } from './model'
import type { Agent, GoalEntry, GroupedRow, TaktRun } from './protocol'
import { mainlinePosition } from './run-state.js'
import { boardShortcut, KEEP_NUMBER_MS, numberTiles as numberAt, tileNumberForKey, tileSlots } from './tiles.js'
import { childAgentLine, gitLabel, linkedRunLine, runSegments } from './tile-view.js'

const MINUTE = 60 * 1000
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0)

/** A tile candidate; only the key matters to the numbering. */
function entry(key: string): GroupedRow {
  return { row: { key }, group: 'active', summary: { agent: null, runCount: 0, goalCount: 0, run: null }, cleanupCandidate: false } as unknown as GroupedRow
}
const candidates = (...keys: string[]) => keys.map(entry)
const numbered = (numbers: ReadonlyMap<string, number>) => Object.fromEntries([...numbers].sort(([a], [b]) => a.localeCompare(b)))
const order = (entries: GroupedRow[]) => entries.map(({ row }) => row.key)
// Numbers given long enough ago that a tile which is gone no longer keeps its number.
const assigned = (pairs: Record<string, number>, seenAt = NOW - KEEP_NUMBER_MS) =>
  new Map(Object.entries(pairs).map(([key, number]) => [key, { number, seenAt }]))
type Remembered = Parameters<typeof numberAt>[0]
// Each call is a refresh a minute after the one before, so the numbers of tiles that left are free again.
let clock = NOW
const numberTiles = (previous: Remembered, entries: GroupedRow[], now = (clock += MINUTE)) => numberAt(previous, entries, now)

test('the git status of a ledger worktree distinguishes dirty, unpushed and unknown states', () => {
  assert.equal(gitLabel({ dirty: true, unpushed: 2 }), '未コミットあり · 未 push 2')
  assert.equal(gitLabel({ dirty: false, unpushed: 0 }), '変更なし · 未 push 0')
  assert.equal(gitLabel({ dirty: false, unpushed: null }), '変更なし · 未 push 不明')
  assert.equal(gitLabel(null), 'git 状態不明')
})

describe('numberTiles', () => {
  test('a first board numbers the tiles 1, 2, 3 in the order of the candidates', () => {
    const next = numberTiles(new Map(), candidates('A', 'B', 'C'))
    assert.deepEqual(numbered(next.numbers), { A: 1, B: 2, C: 3 })
    assert.deepEqual(order(next.tiles), ['A', 'B', 'C'])
    assert.deepEqual(next.overflow, [])
  })

  test('the number of a tile that left goes to the next new tile, and tiles are in number order', () => {
    const next = numberTiles(assigned({ A: 1, B: 2, C: 3 }), candidates('B', 'C', 'D'))
    assert.deepEqual(numbered(next.numbers), { B: 2, C: 3, D: 1 })
    assert.deepEqual(order(next.tiles), ['D', 'B', 'C'])
  })

  test('a tile that needs attention moves first in the candidates but keeps its number', () => {
    const next = numberTiles(assigned({ A: 1, B: 2 }), candidates('B', 'A'))
    assert.deepEqual(numbered(next.numbers), { A: 1, B: 2 })
    assert.deepEqual(order(next.tiles), ['A', 'B'])
  })

  test('beyond seven tiles the numbered ones stay, free numbers go in candidate order and the rest overflow', () => {
    const kept = Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`K${index + 1}`, index + 1]))
    const next = numberTiles(assigned(kept), candidates('X', ...Object.keys(kept), 'Y'))
    assert.deepEqual(numbered(next.numbers), { ...kept, X: 7 })
    assert.deepEqual(order(next.tiles), [...Object.keys(kept), 'X'])
    assert.deepEqual(order(next.overflow), ['Y'])
  })

  test('with 1 to 7 taken, a new tile that needs attention takes no number from them', () => {
    const kept = Object.fromEntries(Array.from({ length: 7 }, (_, index) => [`K${index + 1}`, index + 1]))
    const next = numberTiles(assigned(kept), candidates('Z', ...Object.keys(kept)))
    assert.deepEqual(numbered(next.numbers), kept)
    assert.deepEqual(order(next.overflow), ['Z'])
    assert.equal(next.tiles.length, 7)
  })

  test('a first board with nine candidates numbers seven of them 1 to 7 and leaves the last two over', () => {
    const nine = Array.from({ length: 9 }, (_, index) => `K${index + 1}`)
    const next = numberTiles(new Map(), candidates(...nine))
    assert.deepEqual(next.tiles.map(({ number }) => number), [1, 2, 3, 4, 5, 6, 7])
    assert.deepEqual(order(next.overflow), ['K8', 'K9'])
  })

  test('each result feeds the next call: numbers survive a sequence of changes', () => {
    const first = numberTiles(new Map(), candidates('A', 'B', 'C'))
    const second = numberTiles(first.remembered, candidates('C', 'A'))
    assert.deepEqual(numbered(second.numbers), { A: 1, C: 3 })
    const third = numberTiles(second.remembered, candidates('D', 'C', 'A', 'E'))
    assert.deepEqual(numbered(third.numbers), { A: 1, C: 3, D: 2, E: 4 })
    assert.deepEqual(order(third.tiles), ['A', 'D', 'C', 'E'])
    const fourth = numberTiles(third.remembered, candidates('E', 'D', 'C', 'A'))
    assert.deepEqual(numbered(fourth.numbers), numbered(third.numbers))
  })

  test('an overflowing tile gets the first number that frees up', () => {
    const seven = Array.from({ length: 7 }, (_, index) => `K${index + 1}`)
    const full = numberTiles(new Map(), candidates(...seven, 'W'))
    assert.deepEqual(order(full.overflow), ['W'])
    const next = numberTiles(full.remembered, candidates('W', ...seven.filter((key) => key !== 'K4')))
    assert.equal(next.numbers.get('W'), 4)
    assert.deepEqual(next.overflow, [])
  })

  test('a tile that is gone for less than KEEP_NUMBER_MS gets its number back; a new tile takes that number last', () => {
    const first = numberTiles(new Map(), candidates('A', 'B', 'C'), NOW)
    const gone = numberTiles(first.remembered, candidates('A', 'C'), NOW + 5_000)
    assert.deepEqual(numbered(gone.numbers), { A: 1, C: 3 })
    assert.equal(gone.remembered.get('B')?.number, 2, 'B keeps 2 for a while')
    const back = numberTiles(gone.remembered, candidates('D', 'B', 'A', 'C'), NOW + 10_000)
    assert.deepEqual(numbered(back.numbers), { A: 1, B: 2, C: 3, D: 4 })

    const full = numberTiles(new Map(), candidates('K1', 'K2', 'K3', 'K4', 'K5', 'K6', 'K7'), NOW)
    const one = numberTiles(full.remembered, candidates('K1', 'K3', 'K4', 'K5', 'K6', 'K7'), NOW + 1_000)
    const taken = numberTiles(one.remembered, candidates('N', 'K1', 'K3', 'K4', 'K5', 'K6', 'K7'), NOW + 2_000)
    assert.equal(taken.numbers.get('N'), 2, 'with no other number free, the kept one goes')
    const later = numberTiles(one.remembered, candidates('N', 'K1', 'K3'), NOW + KEEP_NUMBER_MS + 1_000)
    assert.equal(later.numbers.get('N'), 2, 'after KEEP_NUMBER_MS the number is free as any other')
  })

  test('the previous numbers are not changed', () => {
    const previous = assigned({ A: 1, B: 2 })
    numberTiles(previous, candidates('C'))
    assert.deepEqual(Object.fromEntries([...previous].map(([key, { number }]) => [key, number])), { A: 1, B: 2 })
  })
})

describe('tileSlots', () => {
  /** Where each tile sits: the main area, or row-column(+span) of the grid. */
  const places = ({ slots }: ReturnType<typeof tileSlots>) => slots.map((slot) =>
    [slot.number, slot.area === 'main' ? 'main' : `grid ${slot.row}-${slot.column}${slot.span > 1 ? ` span ${slot.span}` : ''}`])
  const shape = ({ main, columns, rows }: ReturnType<typeof tileSlots>) => ({ main, columns, rows })

  test('seven tiles: number 1 is the main tile and 2 to 7 fill a 3 by 2 grid from the top row, left first', () => {
    const { tiles } = numberTiles(new Map(), candidates('A', 'B', 'C', 'D', 'E', 'F', 'G'))
    const layout = tileSlots(tiles)
    assert.deepEqual(shape(layout), { main: true, columns: 3, rows: 2 })
    assert.deepEqual(places(layout), [
      [1, 'main'], [2, 'grid 1-1'], [3, 'grid 1-2'], [4, 'grid 1-3'], [5, 'grid 2-1'], [6, 'grid 2-2'], [7, 'grid 2-3']
    ])
    assert.deepEqual(layout.slots.map(({ tile }) => tile.row.key), ['A', 'B', 'C', 'D', 'E', 'F', 'G'])
  })

  test('only the tiles that exist take room, and the grid shrinks to fit them', () => {
    const layoutOf = (...keys: string[]) => tileSlots(numberTiles(new Map(), candidates(...keys)).tiles)
    assert.deepEqual([shape(layoutOf('A')), places(layoutOf('A'))], [{ main: true, columns: 0, rows: 1 }, [[1, 'main']]])
    assert.deepEqual([shape(layoutOf('A', 'B')), places(layoutOf('A', 'B'))],
      [{ main: true, columns: 1, rows: 1 }, [[1, 'main'], [2, 'grid 1-1']]])
    assert.deepEqual([shape(layoutOf('A', 'B', 'C')), places(layoutOf('A', 'B', 'C'))],
      [{ main: true, columns: 1, rows: 2 }, [[1, 'main'], [2, 'grid 1-1'], [3, 'grid 2-1']]])
    assert.deepEqual([shape(layoutOf('A', 'B', 'C', 'D')), places(layoutOf('A', 'B', 'C', 'D'))],
      [{ main: true, columns: 2, rows: 2 }, [[1, 'main'], [2, 'grid 1-1'], [3, 'grid 1-2'], [4, 'grid 2-1 span 2']]])
    assert.deepEqual(places(layoutOf('A', 'B', 'C', 'D', 'E', 'F')),
      [[1, 'main'], [2, 'grid 1-1'], [3, 'grid 1-2'], [4, 'grid 1-3'], [5, 'grid 2-1'], [6, 'grid 2-2 span 2']])
  })

  test('each number keeps its place: a number that is not shown leaves its place blank', () => {
    const { tiles } = numberTiles(assigned({ A: 1, B: 2, D: 4 }), candidates('B', 'A', 'D'))
    const layout = tileSlots(tiles)
    assert.deepEqual(shape(layout), { main: true, columns: 2, rows: 2 })
    assert.deepEqual(places(layout), [[1, 'main'], [2, 'grid 1-1'], [4, 'grid 2-1 span 2']], '3 stays blank at 1-2')

    const without = tileSlots(numberTiles(assigned({ A: 3, B: 7 }), candidates('B', 'A')).tiles)
    assert.deepEqual(shape(without), { main: true, columns: 3, rows: 2 }, 'the main place stays, blank')
    assert.deepEqual(places(without), [[3, 'grid 1-2'], [7, 'grid 2-3']])
  })

  test('when a tile leaves, the others stay in their places, and the next new tile takes the blank one', () => {
    const first = numberTiles(new Map(), candidates('A', 'B', 'C', 'D'))
    const before = places(tileSlots(first.tiles))
    const left = numberTiles(first.remembered, candidates('A', 'C', 'D'))
    assert.deepEqual(places(tileSlots(left.tiles)), before.filter(([number]) => number !== 2))
    const next = numberTiles(left.remembered, candidates('E', 'A', 'C', 'D'))
    assert.deepEqual(places(tileSlots(next.tiles)), before)
    assert.equal(next.numbers.get('E'), 2)
  })

  test('when the highest tile leaves the board shrinks without moving the others out of order', () => {
    const first = numberTiles(new Map(), candidates('A', 'B', 'C', 'D'))
    const left = numberTiles(first.remembered, candidates('A', 'B', 'C'))
    assert.deepEqual(places(tileSlots(left.tiles)), [[1, 'main'], [2, 'grid 1-1'], [3, 'grid 2-1']])
  })

  test('a board without tiles has no slots', () => {
    assert.deepEqual(tileSlots([]), { main: false, columns: 0, rows: 1, slots: [] })
  })
})

describe('choosing a tile by its number', () => {
  const keys = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }
  const ctrlShift = (digit: number) => ({ ...keys, key: '!', code: `Digit${digit}`, ctrlKey: true, shiftKey: true })

  test('Ctrl+Shift+digit chooses the tile with that number, not the tile at that position', () => {
    const { numbers } = numberTiles(assigned({ A: 1, C: 3 }), candidates('A', 'C'))
    const taken = new Set(numbers.values())
    assert.deepEqual(boardShortcut(ctrlShift(3), taken), { action: 'tile', number: 3 })
    assert.equal(boardShortcut(ctrlShift(2), taken), null)
    assert.deepEqual(boardShortcut(ctrlShift(1), taken), { action: 'tile', number: 1 })
  })

  test('Ctrl+Shift+8 and Ctrl+Shift+9 do nothing now that the numbers end at 7', () => {
    const taken = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9])
    assert.deepEqual(boardShortcut(ctrlShift(7), taken), { action: 'tile', number: 7 })
    assert.equal(boardShortcut(ctrlShift(8), taken), null)
    assert.equal(boardShortcut(ctrlShift(9), taken), null)
  })

  test('Ctrl+Shift+0 does nothing: the overall-progress panel is gone', () => {
    assert.equal(boardShortcut(ctrlShift(0), new Set([1, 2, 3])), null)
    assert.equal(boardShortcut({ ...keys, key: '0', code: 'Digit0', ctrlKey: true }, new Set([1])), null)
  })

  test('a digit key outside a text field chooses only a number that is in use', () => {
    const taken = new Set([1, 3])
    assert.equal(tileNumberForKey({ key: '3', target: null }, taken), 3)
    assert.equal(tileNumberForKey({ key: '2', target: null }, taken), null)
    assert.equal(tileNumberForKey({ key: '0', target: null }, taken), null)
    assert.equal(tileNumberForKey({ key: '3', target: { tagName: 'TEXTAREA' } }, taken), null)
  })
})

describe('the lines under a tile', () => {
  const PROJECT = '/home/example/src/example-root/projects/example-project'
  const step = (name: string, mark: 'done' | 'current' | 'pending') =>
    ({ workflow: 'agora-development-core', step: name, count: mark === 'pending' ? 0 : 1, mark, children: [] })
  const run: TaktRun = {
    name: 'ols-g001-e1', kind: 'running', branch: 'takt/ols-g001-e1', worktreePath: '/home/example/takt-clones/ols-g001-e1',
    prUrl: null, startedAt: NOW - 90 * MINUTE, completedAt: null, runSlug: '20260115-103000-ols-g001-e1-abc123',
    key: JSON.stringify([PROJECT, 'ols-g001-e1']), sessions: [], pr: null,
    progress: {
      mainline: [step('plan', 'done'), step('plan-review', 'done'), step('implement', 'current'), step('write_tests', 'pending'),
        step('peer-review', 'pending')],
      current: { workflow: 'agora-development-core', step: 'implement' }, status: 'running', iteration: 4, elapsedMs: 90 * MINUTE
    }
  }

  test('a TAKT line has the task name, its state, the mainline position, the elapsed time and the PR state', () => {
    const line = linkedRunLine(run, [], NOW)
    for (const part of ['ols-g001-e1', '実行中', 'implement 3/5', '1 時間 30 分', 'PR —']) assert.ok(line.includes(part), `${part}: ${line}`)
  })

  test('a finished TAKT tile reports the last recorded mainline step without changing the current step summary', () => {
    const names = ['plan', 'plan-review', 'write_tests', 'implement', 'peer-review']
    const time = new Date(NOW).toISOString()
    for (const [kind, steps, position, label] of [
      ['failed', names.slice(0, 4), 'implement 4/5', '失敗'],
      ['completed', names, 'peer-review 5/5', '完了']
    ] as const) {
      const progress = buildRunProgress({
        status: kind, currentIteration: 1, startTime: time, updatedAt: time,
        stepExecutions: steps.map((name) => step(name, 'done'))
      }, NOW)
      const terminal = { ...run, kind, progress }
      assert.equal(progress.current, null)
      assert.deepEqual(mainlinePosition(terminal), { step: null, position: 0, total: 5 })
      assert.ok(linkedRunLine(terminal, [], NOW).includes(`${label} · ${position}`))
    }
  })

  test('a TAKT tile reports an unknown step when its progress has no current or finished mainline step', () => {
    const time = new Date(NOW).toISOString()
    const progress = buildRunProgress({
      status: 'failed', currentIteration: 0, startTime: time, updatedAt: time, stepExecutions: []
    }, NOW)
    assert.ok(linkedRunLine({ ...run, kind: 'failed', progress }, [], NOW).includes('ステップ不明'))
  })

  test('a TAKT line names the ols goal instead of the task when the run belongs to one', () => {
    const goal: GoalEntry = { gid: 'g001', title: 'Example goal', status: 'confirmed', executions: [{ eid: 'g001-e1', conclusion: null, run }] }
    const line = linkedRunLine(run, [goal], NOW)
    assert.ok(line.includes('g001'), line)
    assert.ok(!line.includes('ols-g001-e1'), line)
  })

  test('a TAKT line shows the PR state and, without progress, the time since the run started', () => {
    const pr = { branch: 'takt/ols-g001-e1', url: 'https://github.com/example/example-project/pull/7', state: 'open' as const,
      draft: false, checks: 'failure' as const, changesRequested: false, completedAt: null }
    const line = linkedRunLine({ ...run, kind: 'failed', progress: undefined, completedAt: NOW - 30 * MINUTE, pr, prUrl: pr.url }, [], NOW)
    for (const part of ['失敗', 'PR open', 'CI 失敗', '1 時間', 'ステップ不明']) assert.ok(line.includes(part), `${part}: ${line}`)
  })

  test('the bar of a TAKT line has one segment per mainline step, showing how far the run has come', () => {
    assert.deepEqual(runSegments(run), ['done', 'done', 'current', 'pending', 'pending'])
    assert.deepEqual(runSegments({ ...run, progress: undefined }), [])
  })

  test('a child line has the kind, the state and the name of the agent', () => {
    const child: Agent = { agent: 'codex', state: 'working', title: 'Review helper', message: null, updatedAt: NOW, paneKey: 'tab-1:leaf-7', parentPaneKey: 'tab-1:leaf-1' }
    const line = childAgentLine(child)
    for (const part of ['codex', '作業中', 'Review helper']) assert.ok(line.includes(part), `${part}: ${line}`)
  })
})
