import { mainlinePosition, needsReview, runGroup } from './run-state.js'

/** @typedef {import('./protocol').TaskRow} TaskRow */
/** @typedef {import('./protocol').Group} Group */
/** @typedef {import('./protocol').GroupedRow} GroupedRow */

export const DAY = 86_400_000
/** @type {Group[]} */
export const GROUPS = ['attention', 'active', 'recent', 'idle']
/** @type {import('./protocol').Agent['state'][]} */
const AGENT_ORDER = ['permission', 'waiting', 'working', 'done', 'unknown']

/** @param {...(number | null | undefined)} values */
export function latestTime(...values) {
  const known = values.filter((value) => value != null)
  return known.length ? Math.max(...known) : null
}

/** @param {TaskRow} row @param {number} now @returns {Group} */
export function classifyRow(row, now) {
  // A child that waits for an answer needs the user as much as the agent that started it.
  const states = [...row.agents, ...(row.children ?? [])].map(({ state }) => state)
  const runs = row.taktRuns.map(runGroup)
  if (states.some((state) => state === 'waiting' || state === 'permission') ||
      row.workspaceStatus?.state === 'permission' || runs.includes('attention') || needsReview(row.pr)) return 'attention'
  if (states.includes('working') || row.workspaceStatus?.state === 'working' || runs.includes('active')) return 'active'
  if (row.completedAt != null && now - row.completedAt >= 0 && now - row.completedAt <= DAY) return 'recent'
  return 'idle'
}

/** @param {TaskRow} row */
export function rowSummary(row) {
  const agent = [...row.agents].sort((a, b) =>
    AGENT_ORDER.indexOf(a.state) - AGENT_ORDER.indexOf(b.state) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0] ?? null
  const run = [...row.taktRuns].sort((a, b) =>
    GROUPS.indexOf(runGroup(a)) - GROUPS.indexOf(runGroup(b)) ||
    (latestTime(b.completedAt, b.startedAt) ?? 0) - (latestTime(a.completedAt, a.startedAt) ?? 0))[0]
  return {
    agent, goalCount: row.goals.length, runCount: row.taktRuns.length,
    run: run ? { name: run.name, kind: run.kind, ...mainlinePosition(run) } : null
  }
}

/** @param {GroupedRow} a @param {GroupedRow} b */
export function newestRowFirst(a, b) {
  return (b.row.lastActivityAt ?? 0) - (a.row.lastActivityAt ?? 0)
}
