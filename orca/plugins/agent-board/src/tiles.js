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

const MAX_TILES = 9
const ACTIVE_AGENTS = new Set(['working', 'waiting', 'permission'])
const LAYOUTS = [[1, 1], [2, 1], [2, 2], [2, 2], [3, 2], [3, 2], [3, 3], [3, 3], [3, 3]]
const MISSING_RECIPIENT = '送り先が利用できなくなりました。送り先を選び直してください'

/** @param {GroupedRow[]} entries */
export function splitOverall(entries) {
  const tileEntries = entries.map((entry) => entry.row.isRoot ? {
    ...entry, row: { ...entry.row, agents: [] }, summary: { ...entry.summary, agent: null }
  } : entry)
  const panels = entries.filter(({ row }) => row.isRoot && row.agents.length > 0).map((entry) => ({
    ...entry,
    row: { ...entry.row, key: JSON.stringify(['overall', entry.row.key]), taktRuns: [] },
    summary: { ...entry.summary, run: null, runCount: 0 },
    representative: overallAgent(entry.row.agents)
  }))
  return { tileEntries, panels }
}

/** @param {GroupedRow[]} entries */
export function selectTiles(entries) {
  const candidates = []
  const stopped = []
  for (const entry of entries) {
    const { row, group } = entry
    if (row.agents.some(isTiledAgent) || row.taktRuns.some(isRunning)) candidates.push(entry)
    else stopped.push({ entry, attention: group === 'attention' })
  }
  candidates.sort((a, b) => Number(b.group === 'attention') - Number(a.group === 'attention') ||
    (b.row.lastActivityAt ?? 0) - (a.row.lastActivityAt ?? 0))
  return { tiles: candidates.slice(0, MAX_TILES), overflow: candidates.slice(MAX_TILES), stopped }
}

/** @param {GroupedRow[]} entries */
export function boardLayout(entries) {
  const { tileEntries, panels } = splitOverall(entries)
  const { tiles, overflow, stopped } = selectTiles(tileEntries)
  const activeRoots = new Set(entries.filter(({ row }) => row.isRoot && row.agents.some(isTiledAgent))
    .map(({ row }) => row.key))
  return { entries, tileEntries, panels, tiles, overflow,
    stopped: stopped.filter(({ entry }) => !activeRoots.has(entry.row.key)) }
}

/** @param {ReturnType<typeof boardLayout>} layout @param {string | undefined} key */
export function detailEntry(layout, key) {
  return layout.entries.find(({ row }) => row.key === key)
}

export class TileCountError extends Error {
  /** @param {number} count */
  constructor(count) {
    super(`Expected one to ${MAX_TILES} tiles, got ${count}`)
    this.name = 'TileCountError'
  }
}

/** @param {number} count */
export function tileLayout(count) {
  if (!Number.isInteger(count) || count < 1 || count > MAX_TILES) throw new TileCountError(count)
  const [columns, rows] = LAYOUTS[count - 1]
  return { columns, rows }
}

/** @param {Agent} a @param {Agent} b */
function newestAgentFirst(a, b) {
  return (b.updatedAt ?? -Infinity) - (a.updatedAt ?? -Infinity)
}

/** @param {Agent[]} agents */
export function rootAgent(agents) {
  const roots = agents.filter(({ parentPaneKey }) => !parentPaneKey)
  roots.sort(newestAgentFirst)
  return { agent: roots[0] ?? null, others: Math.max(0, roots.length - 1) }
}

/** @param {Agent[]} agents */
export function overallAgent(agents) {
  return rootAgent(agents).agent ?? [...agents].sort(newestAgentFirst)[0] ?? null
}

/** @param {{row: Pick<TaskRow, 'agents'>} & Pick<GroupedRow, 'representative'>} entry */
export function representativeAgent({ row, representative }) {
  return representative ?? rootAgent(row.agents).agent
}

/** @param {GroupedRow} entry */
export function tileOverview(entry) {
  const { row } = entry
  const run = summarizedRun(entry)
  if (!run) return null
  const goal = row.goals.find(({ executions }) => executions.some((execution) => execution.run.key === run.key)) ?? null
  return { run, goal, otherGoals: row.goals.length - Number(goal !== null) }
}

/** @param {TaskRunSummary} entry */
function summarizedRun({ row, summary }) {
  return row.taktRuns.find(({ name }) => name === summary.run?.name)
}

/** @param {ReturnType<typeof selectTiles>} selection */
export function concurrentCount({ tiles, overflow }) {
  return tiles.length + overflow.length
}

/** @param {ReturnType<typeof selectTiles>} selection */
export function bandSummary({ stopped, overflow }) {
  return { stopped: stopped.length, cleanup: stopped.filter(({ entry }) => entry.cleanupCandidate).length, overflow: overflow.length }
}

/** @param {Pick<import('./protocol').BoardSnapshot, 'pinned' | 'groups'>} visible
 * @param {ReturnType<typeof selectTiles>} selection */
export function bandRows(visible, { tiles }) {
  const tiled = new Set(tiles.map(({ row }) => row.key))
  /** @param {GroupedRow} entry */
  const inBand = ({ row }) => !tiled.has(row.key)
  return { pinned: visible.pinned.filter(inBand),
    groups: visible.groups.map(({ group, rows }) => ({ group, rows: rows.filter(inBand) })) }
}

/**
 * A terminal Claude is a conversation: it reports done after every reply while it waits for the next
 * message, so it keeps its tile whatever its state. Other agents keep a tile only while they are active.
 * @param {Agent} agent
 */
function isTiledAgent({ state, agent, channel, parentPaneKey }) {
  return ACTIVE_AGENTS.has(state) || (channel === 'terminal' && agent === 'claude' && !parentPaneKey)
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
export function defaultTarget(entry, terminalIds) {
  const { row } = entry
  const agent = representativeAgent(entry)
  if (agent) return agentTarget(agent, terminalIds)
  return preferredTaktTarget(entry) ?? row.taktRuns.map(taktTarget).find((target) => target !== null) ?? null
}

/** @param {Target} target */
export function targetKey(target) {
  if (target.kind === 'takt') return JSON.stringify([target.kind, target.projectPath, target.runSlug])
  return JSON.stringify([target.kind, target.paneKey, target.orcaSessionId])
}

/** @param {GroupedRow[]} tiles @param {string | undefined} selectedKey
 * @param {string | undefined} chosenTarget @param {ReadonlyMap<string, string>} terminalIds
 * @param {{key: string, missing?: boolean}} [draftTarget] @param {GroupedRow[]} [panels] */
export function resolveSelection(tiles, selectedKey, chosenTarget, terminalIds, draftTarget, panels = []) {
  const index = tiles.findIndex(({ row }) => row.key === selectedKey)
  const entry = index === -1 ? panels.find(({ row }) => row.key === selectedKey) : tiles[index]
  if (!entry) return { key: undefined, targetKey: undefined, number: null, row: null, target: null,
    candidates: [], missingTargetKey: draftTarget?.key, targetError: draftTarget ? MISSING_RECIPIENT : null }
  const { row } = entry
  const candidates = targetCandidates(row, terminalIds)
  // While a draft is being written, keep its recipient as long as it is still a candidate.
  const chosen = candidates.find((target) => targetKey(target) === (chosenTarget ?? draftTarget?.key))
  const missingTargetKey = draftTarget &&
    (draftTarget.missing || !candidates.some((target) => targetKey(target) === draftTarget.key)) ? draftTarget.key : undefined
  return {
    key: row.key, targetKey: chosen ? targetKey(chosen) : undefined, number: index + 1, row,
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

/** @param {{key: string, target: unknown}} event @param {number} count */
export function tileNumberForKey({ key, target }, count) {
  const tagName = /** @type {{tagName?: string} | null} */ (target)?.tagName
  if (tagName && ['TEXTAREA', 'INPUT', 'SELECT'].includes(tagName)) return null
  return /^[1-9]$/.test(key) && Number(key) <= count ? Number(key) : null
}

/** @typedef {{action: 'send'} | {action: 'panel'} | {action: 'tile', number: number} | {action: 'target', direction: -1 | 1}} Shortcut */

/** Keys that work everywhere on the board, the message field included.
 * Cmd+1..9 and Ctrl+1..9 belong to Orca and Alt+1..9 to window managers such as AeroSpace, so tiles are
 * chosen with Ctrl+Shift and the physical digit key, which Shift does not change.
 * @param {{key: string, code: string, altKey: boolean, ctrlKey: boolean, metaKey: boolean, shiftKey: boolean,
 *   isComposing?: boolean}} event @param {number} count @param {number} [panelCount] @returns {Shortcut | null} */
export function boardShortcut({ key, code, altKey, ctrlKey, metaKey, shiftKey, isComposing }, count, panelCount = 0) {
  if (isComposing) return null
  if (key === 'Enter' && (metaKey || ctrlKey) && !altKey && !shiftKey) return { action: 'send' }
  const digit = /^Digit([0-9])$/.exec(code)
  if (digit) {
    if (!ctrlKey || !shiftKey || altKey || metaKey) return null
    const number = Number(digit[1])
    if (number === 0) return panelCount > 0 ? { action: 'panel' } : null
    return number <= count ? { action: 'tile', number } : null
  }
  if (!altKey || ctrlKey || metaKey || shiftKey) return null
  if (code === 'ArrowUp') return { action: 'target', direction: -1 }
  if (code === 'ArrowDown') return { action: 'target', direction: 1 }
  return null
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
