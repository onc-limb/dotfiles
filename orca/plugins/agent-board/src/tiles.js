import { classifyRow, newestRowFirst, rowSummary } from './row-state.js'

/** @typedef {import('./protocol').Agent} Agent */
/** @typedef {import('./protocol').GroupedRow} GroupedRow */
/** @typedef {import('./protocol').TaskRow} TaskRow */
/** @typedef {{row: Pick<TaskRow, 'taktRuns'>, summary: Pick<import('./protocol').RowSummary, 'run'>}} TaskRunSummary */
/** @typedef {import('./protocol').TaktRun} TaktRun */
/** @typedef {import('./protocol').SendMode} SendMode */
/** @typedef {import('./protocol').SendTarget} SendTarget */
/** @typedef {(Extract<SendTarget, {kind: 'chat'}> & {agent: Agent}) |
 * (Extract<SendTarget, {kind: 'terminal'}> & {agent: Agent}) |
 * (Extract<SendTarget, {kind: 'takt'}> & {run: TaktRun})} Target */

const MAX_TILES = 7
const GRID_COLUMNS = 3
const TILE_NUMBERS = Array.from({ length: MAX_TILES }, (_, index) => index + 1)
const DIGIT_KEYS = new Map(TILE_NUMBERS.map((number) => [String(number), number]))
const MISSING_RECIPIENT = '送り先が利用できなくなりました。送り先を選び直してください'

/** @typedef {GroupedRow & {number: number}} NumberedTile */

/** How long the number of a tile that went away stays kept for it, so a tile that drops out of one refresh, or an
 * agent that restarts in its pane, comes back to its place. A new tile takes a kept number only when no other is free. */
export const KEEP_NUMBER_MS = 30_000

/** @typedef {{number: number, seenAt: number}} RememberedNumber */

/** Gives each tile a number from 1 to 7 that stays while it is shown: a tile keeps its number, and a new one takes
 * the lowest free number. A number freed less than KEEP_NUMBER_MS ago is taken last, oldest first.
 * @param {ReadonlyMap<string, RememberedNumber>} previous @param {GroupedRow[]} candidates @param {number} now */
export function numberTiles(previous, candidates, now) {
  /** @type {Map<string, number>} */
  const numbers = new Map()
  for (const { row } of candidates) {
    const number = previous.get(row.key)?.number
    if (number !== undefined && TILE_NUMBERS.includes(number) && ![...numbers.values()].includes(number)) {
      numbers.set(row.key, number)
    }
  }
  const used = new Set(numbers.values())
  /** @type {Map<string, RememberedNumber>} */
  const kept = new Map()
  for (const [key, entry] of previous) {
    if (numbers.has(key) || used.has(entry.number) || !TILE_NUMBERS.includes(entry.number)) continue
    if (now - entry.seenAt < KEEP_NUMBER_MS && ![...kept.values()].some(({ number }) => number === entry.number)) {
      kept.set(key, entry)
    }
  }
  const keptNumbers = new Set([...kept.values()].map(({ number }) => number))
  const free = [
    ...TILE_NUMBERS.filter((number) => !used.has(number) && !keptNumbers.has(number)),
    ...[...kept.values()].sort((a, b) => a.seenAt - b.seenAt).map(({ number }) => number)
  ]
  const tiles = []
  const overflow = []
  for (const entry of candidates) {
    const { key } = entry.row
    const number = numbers.get(key) ?? free.shift()
    if (number === undefined) overflow.push(entry)
    else {
      numbers.set(key, number)
      tiles.push({ ...entry, number })
    }
  }
  tiles.sort((a, b) => a.number - b.number)
  /** @type {Map<string, RememberedNumber>} */
  const remembered = new Map([...numbers].map(([key, number]) => [key, { number, seenAt: now }]))
  const taken = new Set(numbers.values())
  for (const [key, entry] of kept) if (!taken.has(entry.number)) remembered.set(key, entry)
  return { numbers, remembered, tiles, overflow }
}

/** @param {import('./protocol').BoardSnapshot} snapshot @param {ReadonlySet<string>} shownKeys */
export function placeChildren(snapshot, shownKeys) {
  /** @type {Map<string, Agent[]>} */
  const childrenByRow = new Map()
  const tiles = snapshot.tiles.map((entry) => {
    if (shownKeys.has(entry.row.key) || !entry.row.children.length) return entry
    for (const { rowKey, ...agent } of entry.row.children) {
      const children = childrenByRow.get(rowKey) ?? []
      children.push(agent)
      childrenByRow.set(rowKey, children)
    }
    // The parent no longer carries the child's state once the child goes back to its own row.
    const row = { ...entry.row, children: [] }
    return { ...entry, row, group: classifyRow(row, snapshot.updatedAt), summary: rowSummary(row) }
  })
  if (!childrenByRow.size) return snapshot

  /** @param {GroupedRow} entry */
  function restoreChildren(entry) {
    const children = childrenByRow.get(entry.row.key)
    if (!children) return entry
    const row = { ...entry.row, agents: [...entry.row.agents, ...children] }
    return { ...entry, row, group: classifyRow(row, snapshot.updatedAt), summary: rowSummary(row) }
  }

  const pinned = snapshot.pinned.map(restoreChildren)
  const bandRows = snapshot.groups.flatMap(({ rows }) => rows.map(restoreChildren))
  const groups = snapshot.groups.map(({ group }) => ({
    group, rows: bandRows.filter((entry) => entry.group === group).sort(newestRowFirst)
  }))
  return { ...snapshot, tiles, pinned, groups }
}

/** @typedef {{number: number, area: 'main' | 'grid', row: number, column: number, span: number, tile: NumberedTile}} TileSlot */
/** @typedef {{main: boolean, columns: number, rows: number, slots: TileSlot[]}} TileLayout */

/** Each number has its own place, so a tile stays where it is while others come and go. Tile 1 is the main tile
 * on the left; numbers 2 up to the highest one shown fill a grid on its right, in order, at most 3 columns by
 * 2 rows. A number that is not shown leaves its place blank until a new tile takes it; the board grows and shrinks
 * only with the highest number. The place of the highest number takes the rest of its row.
 * @param {NumberedTile[]} tiles @returns {TileLayout} */
export function tileSlots(tiles) {
  const sorted = [...tiles].sort((a, b) => a.number - b.number)
  const highest = sorted.at(-1)?.number ?? 0
  const main = sorted[0]?.number === 1 ? sorted[0] : null
  const places = Math.max(0, highest - 1)
  const columns = places <= 1 ? places : Math.min(GRID_COLUMNS, Math.ceil(places / 2))
  const rows = places === 0 ? 1 : Math.ceil(places / columns)
  /** @type {TileSlot[]} */
  const slots = main ? [{ number: 1, area: 'main', row: 1, column: 0, span: 1, tile: main }] : []
  for (const tile of sorted) {
    if (tile.number === 1) continue
    const index = tile.number - 2
    const row = Math.floor(index / columns) + 1
    const column = index % columns + 1
    slots.push({ number: tile.number, area: 'grid', row, column, span: tile.number === highest ? columns - column + 1 : 1, tile })
  }
  return { main: highest > 0, columns, rows, slots }
}

/** @param {TaskRunSummary} entry */
function summarizedRun({ row, summary }) {
  return row.taktRuns.find(({ name }) => name === summary.run?.name)
}

/** @param {TaktRun} run */
function isRunning(run) {
  return run.kind === 'running'
}

/** @param {TaktRun} run @returns {import('./protocol').TaktRunAddress | null} */
export function runAddress(run) {
  if (!run.runSlug) return null
  const [projectPath] = JSON.parse(run.key)
  return { projectPath, runSlug: run.runSlug }
}

/** @param {Agent} agent @param {ReadonlyMap<string, string>} terminalIds @returns {Target | null} */
function agentTarget(agent, terminalIds) {
  const { channel, paneKey, orcaSessionId } = agent
  if (!paneKey) return null
  if (channel === 'chat' && orcaSessionId) return { kind: 'chat', paneKey, orcaSessionId, agent }
  if (channel === 'terminal') {
    const terminalId = terminalIds.get(paneKey) ?? agent.terminalId
    if (terminalId) return { kind: 'terminal', paneKey, terminalId, ...(orcaSessionId ? { orcaSessionId } : {}), agent }
  }
  return null
}

/** @param {TaktRun} run @returns {Extract<Target, {kind: 'takt'}> | null} */
function taktTarget(run) {
  const address = isRunning(run) && run.worktreePath ? runAddress(run) : null
  return address ? { kind: 'takt', ...address, run } : null
}

/** @param {TaskRunSummary} entry */
export function preferredTaktTarget(entry) {
  const run = summarizedRun(entry)
  return run ? taktTarget(run) : null
}

/** @param {TaskRow} row @param {ReadonlyMap<string, string>} terminalIds */
export function targetCandidates(row, terminalIds) {
  return [
    ...row.agents.map((agent) => agentTarget(agent, terminalIds)),
    ...row.taktRuns.map(taktTarget)
  ].filter((target) => target !== null)
}

/** @param {GroupedRow} entry @param {ReadonlyMap<string, string>} terminalIds */
export function defaultTarget({ row }, terminalIds) {
  return row.agents[0] ? agentTarget(row.agents[0], terminalIds) : null
}

/** @param {Target} target */
export function targetKey(target) {
  if (target.kind === 'takt') return JSON.stringify([target.kind, target.projectPath, target.runSlug])
  return JSON.stringify([target.kind, target.paneKey, target.orcaSessionId])
}

/** @param {NumberedTile[]} tiles @param {string | undefined} selectedKey
 * @param {string | undefined} chosenTarget @param {ReadonlyMap<string, string>} terminalIds
 * @param {{key: string, missing?: boolean}} [draftTarget] */
export function resolveSelection(tiles, selectedKey, chosenTarget, terminalIds, draftTarget) {
  const entry = tiles.find(({ row }) => row.key === selectedKey)
  if (!entry) return { key: undefined, targetKey: undefined, number: null, row: null, target: null,
    candidates: [], missingTargetKey: draftTarget?.key, targetError: draftTarget ? MISSING_RECIPIENT : null }
  const { row } = entry
  const candidates = targetCandidates(row, terminalIds)
  // While a draft is being written, keep its recipient as long as it is still a candidate.
  const chosen = candidates.find((target) => targetKey(target) === (chosenTarget ?? draftTarget?.key))
  const missingTargetKey = draftTarget &&
    (draftTarget.missing || !candidates.some((target) => targetKey(target) === draftTarget.key)) ? draftTarget.key : undefined
  return {
    key: row.key, targetKey: chosen ? targetKey(chosen) : undefined, number: entry.number, row,
    target: missingTargetKey ? null : chosen ?? defaultTarget(entry, terminalIds), candidates,
    missingTargetKey, targetError: missingTargetKey ? MISSING_RECIPIENT : null
  }
}

/** @param {Target} target @returns {SendTarget} */
export function sendAddress(target) {
  const { agent: _agent, run: _run, ...address } = { agent: undefined, run: undefined, ...target }
  return address
}

/** @param {Target | null} target @returns {SendMode[]} */
export function sendModes(target) {
  return target?.kind === 'chat' && target.agent.state === 'working' ? ['queue', 'now'] : ['queue']
}

/** @param {{key: string, target: unknown}} event @param {Pick<ReadonlySet<number>, 'has'>} numbers */
export function tileNumberForKey({ key, target }, numbers) {
  const tagName = /** @type {{tagName?: string} | null} */ (target)?.tagName
  if (tagName && ['TEXTAREA', 'INPUT', 'SELECT'].includes(tagName)) return null
  const number = DIGIT_KEYS.get(key)
  return number !== undefined && numbers.has(number) ? number : null
}

/** @typedef {'left' | 'right' | 'up' | 'down'} Direction */
/** @typedef {{action: 'send'} | {action: 'drawer'} | {action: 'message'} | {action: 'tile', number: number}
 *   | {action: 'move', direction: Direction} | {action: 'scroll', direction: -1 | 1}
 *   | {action: 'target', direction: -1 | 1}} Shortcut */

/** @type {ReadonlyMap<string, Direction>} */
const ARROW_DIRECTIONS = new Map([['ArrowLeft', 'left'], ['ArrowRight', 'right'], ['ArrowUp', 'up'], ['ArrowDown', 'down']])

/** Keys that work everywhere on the board, the message field included.
 * Cmd+1..9 and Ctrl+1..9 belong to Orca and Alt+1..9 to window managers such as AeroSpace, so tiles are
 * chosen with Ctrl+Shift and the physical digit key, which Shift does not change.
 * @param {{key: string, code: string, altKey: boolean, ctrlKey: boolean, metaKey: boolean, shiftKey: boolean,
 *   isComposing?: boolean}} event @param {Pick<ReadonlySet<number>, 'has'>} numbers @returns {Shortcut | null} */
export function boardShortcut({ key, code, altKey, ctrlKey, metaKey, shiftKey, isComposing }, numbers) {
  if (isComposing) return null
  if (ctrlKey && shiftKey && !altKey && !metaKey) {
    if (code === 'KeyB') return { action: 'drawer' }
    if (code === 'KeyM') return { action: 'message' }
    if (code === 'KeyJ') return { action: 'scroll', direction: 1 }
    if (code === 'KeyK') return { action: 'scroll', direction: -1 }
    const direction = ARROW_DIRECTIONS.get(code)
    if (direction) return { action: 'move', direction }
    const number = code.startsWith('Digit') ? DIGIT_KEYS.get(code.slice('Digit'.length)) : undefined
    return number !== undefined && numbers.has(number) ? { action: 'tile', number } : null
  }
  if (key === 'Enter' && (metaKey || ctrlKey) && !altKey && !shiftKey) return { action: 'send' }
  if (!altKey || ctrlKey || metaKey || shiftKey) return null
  if (code === 'ArrowUp') return { action: 'target', direction: -1 }
  if (code === 'ArrowDown') return { action: 'target', direction: 1 }
  return null
}

/** The tile next to the selected one in a direction, by where the tiles are drawn: the nearest tile lying wholly past
 * that edge of it, a tile in line counting before one off to the side. With nothing selected, the first tile.
 * @param {{key: string, left: number, top: number, right: number, bottom: number}[]} boxes
 * @param {string | undefined} key @param {Direction} direction @returns {string | undefined} */
export function neighborTile(boxes, key, direction) {
  const from = boxes.find((box) => box.key === key)
  if (!from) return boxes[0]?.key
  const horizontal = direction === 'left' || direction === 'right'
  const middle = (/** @type {typeof from} */ box) => horizontal ? (box.top + box.bottom) / 2 : (box.left + box.right) / 2
  let best
  let bestScore = Infinity
  for (const box of boxes) {
    if (box.key === key) continue
    const gap = direction === 'left' ? from.left - box.right : direction === 'right' ? box.left - from.right
      : direction === 'up' ? from.top - box.bottom : box.top - from.bottom
    if (gap < -1) continue
    const overlaps = horizontal ? box.top < from.bottom && box.bottom > from.top : box.left < from.right && box.right > from.left
    const score = (overlaps ? 0 : 1e6) + Math.max(0, gap) + Math.abs(middle(box) - middle(from)) * 2
    if (score < bestScore) { best = box.key; bestScore = score }
  }
  return best
}

/** The recipient next to the current one among the selected tile's candidates, wrapping around.
 * @param {{target: Target | null, candidates: Target[]}} selection @param {-1 | 1} direction
 * @returns {string | undefined} */
export function cycleTarget({ target, candidates }, direction) {
  if (!candidates.length) return undefined
  const index = target ? candidates.findIndex((candidate) => targetKey(candidate) === targetKey(target)) : -1
  const next = index === -1 ? (direction === 1 ? 0 : candidates.length - 1)
    : (index + direction + candidates.length) % candidates.length
  return targetKey(candidates[next])
}
