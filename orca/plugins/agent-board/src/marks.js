import { runGroup } from './run-state.js'
import { AGENT_LABELS, RUN_LABELS, element } from './tile-view.js'

export const GROUP_LABELS = { attention: '要対応', active: '進行中', recent: '最近終わった（24 時間）', idle: '止まっている' }

/** @typedef {{shape: 'dot' | 'triangle' | 'bubble' | 'check' | 'dash' | 'bar',
 * tone: 'working' | 'attention' | 'done' | 'unknown' | 'takt'}} MarkStyle */
/** @typedef {MarkStyle & {label: string}} Mark */

/** @type {Record<import('./protocol').AgentState, MarkStyle>} */
const AGENT_MARKS = {
  working: { shape: 'dot', tone: 'working' },
  permission: { shape: 'triangle', tone: 'attention' },
  waiting: { shape: 'bubble', tone: 'attention' },
  done: { shape: 'check', tone: 'done' },
  unknown: { shape: 'dash', tone: 'unknown' }
}

const GROUP_MARKS = {
  attention: AGENT_MARKS.permission, active: AGENT_MARKS.working,
  recent: AGENT_MARKS.done, idle: AGENT_MARKS.unknown
}

/** @param {import('./protocol').AgentState} state @returns {Mark} */
export function agentMark(state) {
  return { ...AGENT_MARKS[state], label: AGENT_LABELS[state] }
}

/** @param {import('./protocol').Group} group @returns {Mark} */
export function groupMark(group) {
  return { ...GROUP_MARKS[group], label: GROUP_LABELS[group] }
}

/** @param {import('./protocol').TaktRun} run @returns {Mark} */
export function runMark(run) {
  const label = RUN_LABELS[run.kind] ?? run.kind
  return runGroup(run) === 'attention'
    ? { ...GROUP_MARKS.attention, label }
    : { shape: 'bar', tone: 'takt', label }
}

/** @param {Document} doc @param {Mark} mark @param {{label: string}} [options] */
export function renderMark(doc, { shape, tone, label }, options) {
  const node = element(doc, 'span', undefined, 'mark')
  node.dataset.tone = tone
  const icon = element(doc, 'span', undefined, 'mark-shape')
  icon.dataset.shape = shape
  icon.setAttribute('aria-hidden', 'true')
  node.append(icon, element(doc, 'span', options?.label ?? label))
  return node
}
