import {
  canOpenTaskDetail, connectBoard, drawerOpenAfter, drawerRows, drawerShown, escapeTarget, focusTarget,
  moveSelection, rememberTileHeadingScroll, restoreTileHeadingScroll, syncChildren, visibleRows, visibleTiles
} from './board-view.js'
import { parseBoardScope } from './board-scope.js'
import { createTileFeeds } from './feeds.js'
import { agentMark, GROUP_LABELS, groupMark, renderMark, runMark } from './marks.js'
import { ANSWER_DIALOG, CONVERSATION, READ_DIALOG, RENAME_TILE, SAVE_TILE_NUMBERS, SEND, TAKT_STEPS, TILE_MEMORY } from './requests.js'
import { createSender } from './sender.js'
import {
  boardShortcut, cycleTarget, neighborTile, numberTiles, placeChildren, resolveSelection, sendAddress, sendModes, targetKey, tileNumberForKey, tileSlots
} from './tiles.js'
import { AGENT_LABELS, RUN_LABELS, activityLines, boardTime, childAgentLine, duration, elapsedLabel, element as createElement,
  gitLabel, renderPendingSends, sentCount, stillPending, linkedRunLine, newestMessageKey, prLabel, progressFold, progressSummary, renderActivity, renderDialog, renderHistory, runSegments, selectedTargetLabel, targetLabels, thinkingLabel, tileName } from './tile-view.js'

/** @typedef {import('./protocol').BoardScope} BoardScope */
/** @typedef {import('./protocol').BoardSnapshot} BoardSnapshot */
/** @typedef {import('./protocol').GroupedRow} GroupedRow */
/** @typedef {import('./protocol').TaskRow} TaskRow */
/** @typedef {import('./protocol').TaktRun} TaktRun */

const STEP_LABELS = { done: '済', current: 'いま', pending: 'まだ' }
const NO_TASKS = '表示するワークツリーなし'

/** @template {keyof HTMLElementTagNameMap} T @param {T} tag @param {string} [text] @param {string} [className] */
function element(tag, text, className) {
  return createElement(document, tag, text, className)
}

/** @param {string} id */
function required(id) {
  const node = document.getElementById(id)
  if (!node) throw new Error(`Missing board element: ${id}`)
  return node
}

const board = required('board')
const tiles = required('tiles')
const loading = required('loading')
const menu = required('menu')
const menuAttention = required('menu-attention')
const drawer = required('drawer')
const drawerClose = required('drawer-close')
const drawerSummary = required('drawer-summary')
const cleanup = /** @type {HTMLInputElement} */ (required('cleanup-only'))
const tasks = required('tasks')
const detail = required('detail')
const detailTitle = required('detail-title')
const detailContent = required('detail-content')
const detailHistory = required('detail-history')
const back = required('back')
const errors = required('errors')
const updated = required('updated')
const scopeButtons = document.querySelectorAll('button[data-scope]')
const scopeSwitch = /** @type {HTMLFieldSetElement} */ (document.querySelector('fieldset[aria-label="表示範囲"]'))
const refreshButton = required('refresh')
const message = /** @type {HTMLTextAreaElement} */ (required('message'))
const composer = /** @type {HTMLFormElement} */ (required('composer'))
const submit = /** @type {HTMLButtonElement} */ (required('send'))
const targetLabel = required('target-label')
const chooseTarget = /** @type {HTMLButtonElement} */ (required('choose-target'))
const targets = /** @type {HTMLSelectElement} */ (required('targets'))
const taktNote = required('takt-note')
const modeLabel = required('mode-label')
const mode = /** @type {HTMLSelectElement} */ (required('send-mode'))
const sendResult = required('send-result')

/** @type {BoardSnapshot | undefined} */
let snapshot
/** @type {Map<string, number>} */
let headingScroll = new Map()
/** @type {BoardScope | undefined} */
let scope
/** @type {string | undefined} */
let documentText
/** @type {string | null} */
let unmatchedBoard = null
/** @type {Map<string, number>} */
let numbers = new Map()
// Tile numbers per view (scope and root), with when each tile was last shown, and names given on the board.
// Both come from the worker's file, so a board that opens again keeps every tile in its place.
/** @type {Map<string, Map<string, import('./tiles.js').RememberedNumber>>} */
const rememberedByView = new Map()
/** @type {Map<string, string>} */
const savedByView = new Map()
/** @type {Map<string, string>} */
const tileNames = new Map()
// The permission prompt or question each Claude Code terminal tile shows (pollDialogs). sig: the agent's state when the
// screen was read; at: when it was read.
/** @type {Map<string, {sig: string, at: number, dialog: import('./protocol').TerminalDialog | null, busy: boolean,
 * message: string | null, reading: boolean}>} */
const dialogs = new Map()
// Tiles whose folded progress lines the user opened (progress-toggle); kept while the board is open.
/** @type {Set<string>} */
const openProgress = new Set()
// The board waits for the memory before it numbers tiles, and saves only a memory it could read.
let memoryReady = false
let memoryLoaded = false
/** @type {{key: string, value: string, start: number | null, end: number | null} | null} */
let renaming = null
/** @type {Map<number, string>} */
let keysByNumber = new Map()
/** @type {ReadonlySet<number>} */
const noTileNumbers = new Set()
/** @type {string | undefined} */
let detailKey
/** The tile shown alone across the board (Enter on a tile; Esc goes back to the row), or undefined.
 * @type {string | undefined} */
let zoomKey
let focusClaimed = false
/** @type {string | undefined} */
let modeTarget
/** @type {Map<string, string>} */
const terminalIds = new Map()
let selection = resolveSelection([], undefined, undefined, terminalIds)
/** @type {import('./tiles.js').NumberedTile[]} */
let tiled = []
let drawerOpen = false
/** @type {string[]} */
let drawerKeys = []
/** @type {Set<string>} */
const expanded = new Set()
/** @type {Map<string, HTMLButtonElement>} */
const taskButtons = new Map()
/** @type {Map<string, HTMLButtonElement>} */
const selectionButtons = new Map()
const sender = createSender((input) => orca.plugin.request(SEND, input, { timeoutMs: 90_000 }))
/** @type {Map<string, ReturnType<typeof createHistoryView>>} */
const historyViews = new Map()
/** The tiles drawn (renderTile), by key, with the heading and dialog in each and what those show.
 * @type {Map<string, {article: HTMLElement, column?: number, heading?: HTMLElement, button?: HTMLButtonElement,
 *   headingSig?: string, activitySig?: string, dialog?: HTMLElement, dialogSig?: string}>} */
const tileNodes = new Map()
/** Messages sent from the board, by tile, drawn at the end of its conversation until the conversation shows them.
 * @type {Map<string, import('./tile-view.js').PendingSend[]>} */
const pendingSends = new Map()
// After a send, the agent's conversation is read at each live refresh for this long, so the answer shows soon.
const EXPECT_ANSWER_MS = 15_000
const feeds = createTileFeeds({
  conversation: (orcaSessionId, limit) => orca.plugin.request(CONVERSATION, { orcaSessionId, limit }, { timeoutMs: 15_000 }),
  steps: (address) => orca.plugin.request(TAKT_STEPS, address)
}, (key, older) => {
  historyViews.get(key)?.update(older)
  // What the agent does in the background is in its heading: draw the heading again when that changed.
  const node = tileNodes.get(key)
  if (node && node.activitySig !== JSON.stringify(tileActivity(key))) render()
})

/** @param {import('./protocol').Agent} agent */
function agentLabel(agent) {
  const message = agent.message?.trim().split('\n').filter((line) => line.trim()).join(' ')
  return `${agent.agent ?? '種類不明'} ${AGENT_LABELS[agent.state]}${message || agent.title ? `「${message || agent.title}」` : ''}`
}

/** @param {string} key @param {string} label */
function disclosure(key, label) {
  const node = element('details')
  node.dataset.key = key
  node.open = expanded.has(key)
  node.append(element('summary', label))
  return node
}

/** @param {HTMLElement} container @param {import('./protocol').Session[]} sessions */
function appendSessions(container, sessions) {
  if (!sessions.length) return
  const list = element('ul')
  for (const session of sessions) {
    list.append(element('li', `${session.agent} ${session.running ? '実行中' : '会話履歴'}「${session.title}」`))
  }
  container.append(list)
}

/** @param {HTMLElement} target @param {TaktRun} run @param {string} key */
function appendProgress(target, run, key) {
  const { progress, instructions } = run
  if (progress) {
    const bar = element('div', undefined, 'steps')
    for (const step of progress.mainline) {
      const marker = disclosure(JSON.stringify([key, step.workflow, step.step]), `${STEP_LABELS[step.mark]} ${step.step}（${step.count} 回）`)
      marker.dataset.mark = step.mark
      if (step.children.length) {
        const children = element('ul')
        for (const child of step.children) children.append(element('li', `${child.workflow}/${child.step}（${child.count} 回）`))
        marker.append(children)
      } else {
        marker.append(element('p', '入れ子のステップなし', 'empty'))
      }
      bar.append(marker)
    }
    const execution = progress.mainline.flatMap((step) => [step, ...step.children]).find((step) =>
      step.workflow === progress.current?.workflow && step.step === progress.current.step)
    const current = progress.current ? `${progress.current.workflow}/${progress.current.step}${execution ? `（${execution.count} 回目）` : ''}` : '—'
    target.append(bar, element('p', `いま: ${current} · ${progress.iteration} 周目 · ${duration(progress.elapsedMs)}`, 'progress-line'))
  } else {
    target.append(element('p', '進捗の記録なし', 'empty'))
  }
  if (instructions) {
    target.append(element('p',
      `積んだ指示: 待ち ${instructions.pending}・渡した ${instructions.delivered}・使われなかった ${instructions.unconsumed}`, 'progress-line'))
  }
  appendSessions(target, run.sessions)
}

/** @param {GroupedRow} entry */
function renderDetail(entry) {
  const { row, group } = entry
  const focused = document.activeElement?.closest('summary')?.parentElement?.dataset.key
  for (const node of detailContent.querySelectorAll('details[data-key]')) {
    if (!(node instanceof HTMLDetailsElement) || !node.dataset.key) continue
    if (node.open) expanded.add(node.dataset.key)
    else expanded.delete(node.dataset.key)
  }
  const number = numbers.get(row.key)
  detailTitle.textContent = `${number ? `${number} ` : ''}${rowTitle(row)} · ${taskStatus(entry)}`
  detailTitle.classList.toggle('attention', group === 'attention')
  detailContent.replaceChildren(element('h3', 'エージェント'))
  if (row.agents.length || row.children.length) {
    const list = element('ul')
    for (const agent of row.agents) list.append(element('li', agentLabel(agent)))
    for (const child of row.children) list.append(element('li', childAgentLine(child)))
    detailContent.append(list)
  } else {
    detailContent.append(element('p', '動いているエージェントなし', 'empty'))
  }
  appendSessions(detailContent, row.sessions)
  detailContent.append(element('h3', 'ols のゴールと TAKT の実行'))
  const goalRuns = new Set()
  for (const goal of row.goals) {
    const key = JSON.stringify([row.key, goal.gid])
    const runs = goal.executions.map(({ run, conclusion }) => {
      goalRuns.add(run.key)
      return `${conclusion ?? goal.status} / ${RUN_LABELS[run.kind] ?? run.kind} / ${prLabel(run.pr, run.prUrl)}`
    })
    const goalNode = disclosure(key, `${goal.gid} ${goal.title} · ${runs.join(' · ')}`)
    for (const { eid, conclusion, run } of goal.executions) {
      const label = `${eid} · ${conclusion ?? goal.status} · ${RUN_LABELS[run.kind] ?? run.kind} · ${prLabel(run.pr, run.prUrl)}`
      if (goal.executions.length > 1) goalNode.append(element('h3', label))
      appendProgress(goalNode, run, JSON.stringify([key, run.key]))
    }
    detailContent.append(goalNode)
  }
  for (const run of row.taktRuns.filter(({ key }) => !goalRuns.has(key))) {
    const key = JSON.stringify([row.key, run.key])
    const runNode = disclosure(key, `${run.name} · ${RUN_LABELS[run.kind] ?? run.kind} · ${prLabel(run.pr, run.prUrl)}`)
    appendProgress(runNode, run, key)
    detailContent.append(runNode)
  }
  if (!row.taktRuns.length) detailContent.append(element('p', '実行なし', 'empty'))
  if (focused) {
    const node = [...detailContent.querySelectorAll('details')].find((entry) => entry.dataset.key === focused)
    node?.querySelector('summary')?.focus({ preventScroll: true })
  }
}

/** @param {GroupedRow} entry */
function renderTask({ row, group, summary, cleanupCandidate }) {
  const button = element('button', undefined, 'task')
  button.type = 'button'
  button.dataset.key = row.key
  button.title = row.path
  const title = row.isRoot ? `★ ${rowTitle(row)}` : rowTitle(row)
  button.append(element('strong', title, 'task-name'))
  const age = snapshot && row.lastActivityAt != null ? `${duration(Math.max(0, snapshot.updatedAt - row.lastActivityAt))}前` : ''
  const meta = element('span', undefined, 'task-meta')
  const status = element('small')
  status.append(renderMark(document, groupMark(group)))
  meta.append(status, element('small', [row.kind, age].filter(Boolean).join(' · ')))
  if (cleanupCandidate) meta.append(element('small', '片付けの候補', 'cleanup-badge'))
  button.append(meta)
  const { agent, run, goalCount, runCount } = summary
  const activeStep = run?.step ? ` ${run.step}${run.position ? `（${run.position}/${run.total}）` : ''}` : ''
  const label = [agent ? agentLabel(agent) : '',
    run ? `ols ${goalCount} · TAKT ${runCount} · ${RUN_LABELS[run.kind] ?? run.kind}${activeStep}` : '',
    row.pr ? prLabel(row.pr) : ''].filter(Boolean).join(' · ')
  if (label) button.append(element('span', label, 'task-summary'))
  button.addEventListener('click', () => openDetail(row.key))
  taskButtons.set(row.key, button)
  return button
}

/** @param {TaskRow} row */
function rowTitle(row) {
  const name = tileName(row, tileNames)
  return row.branch ? `${name}（${row.branch}）` : name
}

/** @param {string} view @param {Map<string, import('./tiles.js').RememberedNumber>} remembered */
function saveNumbers(view, remembered) {
  rememberedByView.set(view, remembered)
  /** @type {import('./protocol').TileNumberEntry[]} */
  const entries = [...remembered].map(([key, { number, seenAt }]) => [key, number, seenAt])
  const signature = JSON.stringify(entries.map(([key, number]) => [key, number]).sort())
  if (!memoryLoaded || savedByView.get(view) === signature) return
  savedByView.set(view, signature)
  orca.plugin.request(SAVE_TILE_NUMBERS, { view, numbers: entries }).catch(() => savedByView.delete(view))
}

/** @param {string} key */
function startRename(key) {
  const row = tiled.find((entry) => entry.row.key === key)?.row
  if (!row) return
  renaming = { key, value: tileName(row, tileNames), start: 0, end: null }
  render()
}

/** @param {boolean} keep @param {boolean} [refocus] */
function finishRename(keep, refocus = false) {
  const current = renaming
  if (!current) return
  renaming = null
  const name = current.value.replace(/\s+/g, ' ').trim()
  const before = tileNames.get(current.key)
  const row = tiled.find((entry) => entry.row.key === current.key)?.row
  // Leaving the automatic name as it was gives no name; an empty field takes the given name away.
  const unchanged = row && !before && name === tileName(row, new Map())
  if (keep && !unchanged && name !== before) {
    if (name) tileNames.set(current.key, name)
    else tileNames.delete(current.key)
    orca.plugin.request(RENAME_TILE, { key: current.key, name: name || null }).then((saved) => {
      if (typeof saved === 'string') tileNames.set(current.key, saved)
      else tileNames.delete(current.key)
      render()
    }, () => {
      if (before) tileNames.set(current.key, before)
      else tileNames.delete(current.key)
      render()
    })
  }
  render()
  if (refocus) selectionButtons.get(current.key)?.focus({ preventScroll: true })
}

/** @param {TaskRow} row */
function renameField(row) {
  const input = element('input', undefined, 'tile-name-input')
  input.type = 'text'
  input.value = renaming?.value ?? ''
  input.maxLength = 40
  input.dataset.key = row.key
  input.setAttribute('aria-label', '名前（空にすると元の名前に戻る）')
  input.placeholder = '名前'
  const remember = () => {
    if (renaming?.key !== row.key) return
    renaming.value = input.value
    renaming.start = input.selectionStart
    renaming.end = input.selectionEnd
  }
  for (const type of ['input', 'keyup', 'mouseup', 'select']) input.addEventListener(type, remember)
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return
    if (event.key === 'Enter' || event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      finishRename(event.key === 'Enter', true)
    }
  })
  input.addEventListener('blur', () => {
    if (input.isConnected && renaming?.key === row.key) finishRename(true)
  })
  for (const type of ['click', 'dblclick']) input.addEventListener(type, (event) => event.stopPropagation())
  return input
}

/** @param {GroupedRow} entry */
function taskStatus({ row, group, summary }) {
  const label = summary.agent ? AGENT_LABELS[summary.agent.state] : ''
  const running = row.taktRuns.some(({ kind }) => kind === 'running')
  return [label, running ? `TAKT ${RUN_LABELS.running}` : ''].filter(Boolean).join(' · ') ||
    (summary.run ? `TAKT ${RUN_LABELS[summary.run.kind] ?? summary.run.kind}` : GROUP_LABELS[group])
}

/** @param {string} key */
function createHistoryView(key) {
  const node = element('div', undefined, 'history')
  const scroll = element('div', undefined, 'history-scroll')
  scroll.tabIndex = 0
  scroll.setAttribute('aria-label', 'やり取りとステップの歩み')
  node.append(scroll)

  // Older messages load when the conversation is scrolled to its top (or, while it is at the top, scrolled further up).
  function loadOlder() {
    const history = feeds.get(key)
    if (history?.kind === 'conversation' && history.feed.current().canLoadOlder) void history.feed.loadOlder()
  }
  scroll.addEventListener('scroll', () => {
    if (scroll.scrollTop === 0 && scroll.scrollHeight > scroll.clientHeight) loadOlder()
  })
  scroll.addEventListener('wheel', (event) => {
    if (event.deltaY < 0 && scroll.scrollTop === 0) loadOlder()
  }, { passive: true })

  let scrollTop = 0
  let followEnd = true
  // Whether the drawn conversation took the agent as working; a change of state alone draws it again.
  let drawnWorking = true
  // The newest message drawn (newestMessageKey); a new one scrolls to the end even when the person scrolled up.
  /** @type {string | null} */
  let drawnNewest = null
  function remember() {
    if (!scroll.clientHeight) return
    scrollTop = scroll.scrollTop
    followEnd = scroll.scrollHeight - scroll.clientHeight - scrollTop < 4
  }
  function restore() {
    if (scroll.clientHeight) scroll.scrollTop = followEnd ? scroll.scrollHeight : scrollTop
  }
  /** Scrolls the conversation by most of what it shows; up at the top loads older messages, as the wheel does.
   * @param {-1 | 1} direction */
  function page(direction) {
    if (direction < 0 && scroll.scrollTop === 0) loadOlder()
    scroll.scrollBy({ top: direction * Math.max(40, scroll.clientHeight * 0.8) })
  }
  /** @param {'scroll'} _control */
  function restoreFocus(_control) {
    scroll.focus({ preventScroll: true })
  }
  return {
    node, remember, restore, restoreFocus, page,
    get drawnWorking() { return drawnWorking },
    /** @param {Element | null} active */
    focusedControl(active) {
      if (active === scroll) return 'scroll'
    },
    /** @param {boolean} [older] @param {{remembered?: boolean, toEnd?: boolean}} [options] `remembered` when render()
     * already read the place before drawing the tiles again (a node put back in the page starts at the top, so reading
     * it then would keep the top); `toEnd` to show the end whatever the place. */
    update(older, { remembered = false, toEnd = false } = {}) {
      const history = feeds.get(key)
      const before = scroll.scrollHeight
      if (!remembered) remember()
      drawnWorking = agentWorking(key)
      const entries = history?.kind === 'conversation' ? history.feed.current().entries : []
      const waiting = stillPending(pendingSends.get(key) ?? [], entries, Date.now())
      if (waiting.length) pendingSends.set(key, waiting)
      else pendingSends.delete(key)
      const newest = newestMessageKey(entries)
      if (toEnd || (!older && newest !== drawnNewest && newest !== null)) followEnd = true
      drawnNewest = newest
      const drawn = renderHistory(document, history, drawnWorking)
      if (waiting.length) drawn.append(renderPendingSends(document, waiting))
      scroll.replaceChildren(drawn)
      if (older && scroll.clientHeight && scroll.scrollHeight > before) {
        scrollTop += scroll.scrollHeight - before
        followEnd = false
      }
      restore()
      // A conversation too short to scroll reads its older messages at once.
      if (scroll.clientHeight && scroll.scrollHeight <= scroll.clientHeight) loadOlder()
    }
  }
}

/** Whether Orca reports the agent of a tile at work; true when the board does not know it.
 * @param {string} key */
function agentWorking(key) {
  const agent = (tiled.find(({ row }) => row.key === key) ?? snapshot?.tiles.find(({ row }) => row.key === key))?.row.agents[0]
  return agent ? agent.state === 'working' : true
}

/** @param {string} key */
function historyNode(key) {
  let view = historyViews.get(key)
  if (!view) {
    view = createHistoryView(key)
    historyViews.set(key, view)
  }
  return view.node
}

/** The activity lines of a tile (activityLines), from the conversation it reads.
 * @param {string} key */
function tileActivity(key) {
  const history = feeds.get(key)
  const current = history?.kind === 'conversation' ? history.feed.current() : undefined
  return activityLines(current && 'activity' in current ? current.activity : undefined, agentWorking(key), Date.now())
}

/** What a tile's heading shows: it is drawn again only when this changes.
 * @param {TaskRow} row @param {number} number @param {number} now @param {string} activitySig */
function headingSignature(row, number, now, activitySig) {
  return JSON.stringify([
    activitySig, number, tileName(row, tileNames), row.name, row.path, row.branch, row.tileRoot, selection.key === row.key,
    renaming?.key === row.key, openProgress.has(row.key), row.agents[0].state, prLabel(row.pr), gitLabel(row.git),
    row.children.map((child) => [child.state, childAgentLine(child)]),
    row.taktRuns.map((run) => [runMark(run), linkedRunLine(run, row.goals, now), runSegments(run)])
  ])
}

/** @param {TaskRow} row @param {number} number @param {number} now
 * @param {import('./tile-view.js').ActivityLine[]} activity */
function renderHeading(row, number, now, activity) {
  const heading = element('div', undefined, 'tile-heading')
  const caption = element('div', undefined, 'slot-caption')
  caption.append(element('kbd', `⌃⇧${number}`))
  const title = tileName(row, tileNames)
  const button = element('button', title, 'tile-select')
  button.type = 'button'
  button.dataset.key = row.key
  button.title = [row.name, row.branch ? `${row.path}（${row.branch}）` : row.path].join('\n')
  button.setAttribute('aria-label', `${number} ${title}`)
  button.setAttribute('aria-pressed', String(selection.key === row.key))
  const rename = element('button', '✎', 'tile-rename')
  rename.type = 'button'
  rename.title = '名前を付ける'
  rename.setAttribute('aria-label', `${title} に名前を付ける`)
  rename.addEventListener('click', (event) => {
    event.stopPropagation()
    startRename(row.key)
  })
  rename.addEventListener('dblclick', (event) => event.stopPropagation())
  heading.append(caption, renaming?.key === row.key ? renameField(row) : button, rename)
  const meta = element('div', undefined, 'tile-meta')
  const status = renderMark(document, agentMark(row.agents[0].state))
  status.classList.add('status-badge')
  if (row.agents[0].state === 'working') status.dataset.working = 'true'
  meta.append(
    status,
    element('span', row.path === row.tileRoot ? prLabel(row.pr) : `${prLabel(row.pr)} · ${gitLabel(row.git)}`)
  )
  heading.append(meta)
  const { moving, fold } = progressFold(row.children, row.taktRuns)
  /** @type {HTMLElement[]} */
  const nodes = []
  for (const child of row.children) {
    const node = element('div', undefined, 'tile-line')
    node.append(renderMark(document, agentMark(child.state), { label: childAgentLine(child) }))
    nodes.push(node)
  }
  for (const run of row.taktRuns) {
    const node = element('div', undefined, 'tile-line')
    node.append(renderMark(document, runMark(run), { label: linkedRunLine(run, row.goals, now) }))
    const segments = runSegments(run)
    if (segments.length) {
      const progress = element('span', undefined, 'run-progress')
      progress.setAttribute('aria-hidden', 'true')
      progress.append(...segments.map((mark) => {
        const segment = element('span')
        segment.dataset.mark = mark
        return segment
      }))
      node.append(progress)
    }
    nodes.push(node)
  }
  // Many lines would push the conversation down: what has stopped (done, failed, waiting) folds into one line that
  // opens on a click (progressFold). What is moving shows first, then the work in the background, then that line.
  heading.append(...nodes.filter((_, index) => !fold || moving[index]))
  if (activity.length) heading.append(renderActivity(document, activity, Date.now()))
  if (fold) {
    const open = openProgress.has(row.key)
    const children = row.children.filter(({ state }) => state !== 'working')
    const runs = row.taktRuns.filter(({ kind }) => kind !== 'running')
    const toggle = element('button', `${open ? '▾' : '▸'} ${progressSummary(children, runs)}`, 'tile-line progress-toggle')
    toggle.type = 'button'
    toggle.setAttribute('aria-expanded', String(open))
    toggle.addEventListener('click', (event) => {
      event.stopPropagation()
      if (openProgress.has(row.key)) openProgress.delete(row.key)
      else openProgress.add(row.key)
      render()
    })
    toggle.addEventListener('dblclick', (event) => event.stopPropagation())
    heading.append(toggle)
    if (open) heading.append(...nodes.filter((_, index) => !moving[index]))
  }
  return { heading, button }
}

/** Sets a data attribute only when it changes, so a refresh that brings nothing new writes nothing in the page.
 * @param {HTMLElement} node @param {string} name @param {string} value */
function setData(node, name, value) {
  if (node.dataset[name] !== value) node.dataset[name] = value
}

/** The tile of a key, made once and kept while the tile shows, so what is in it keeps its scroll position and focus.
 * @param {string} key */
function tileNode(key) {
  let node = tileNodes.get(key)
  if (!node) {
    const article = element('article', undefined, 'tile')
    article.addEventListener('click', () => selectRow(key))
    article.addEventListener('dblclick', () => openDetail(key))
    node = { article }
    tileNodes.set(key, node)
  }
  return node
}

/** Brings a tile up to date: its heading and its dialog are drawn again only when what they show changed.
 * @param {import('./tiles.js').NumberedTile} entry @param {number} now @param {number} column */
function renderTile({ row, group, number }, now, column) {
  const node = tileNode(row.key)
  const { article } = node
  setData(article, 'group', group)
  setData(article, 'selected', String(selection.key === row.key))
  setData(article, 'zoomed', String(row.key === zoomKey))
  if (node.column !== column) {
    node.column = column
    article.style.setProperty('--slot-column', String(column))
  }
  const activity = tileActivity(row.key)
  node.activitySig = JSON.stringify(activity)
  const headingSig = headingSignature(row, number, now, node.activitySig)
  if (!node.heading || !node.button || node.headingSig !== headingSig) {
    Object.assign(node, renderHeading(row, number, now, activity), { headingSig })
  }
  if (node.button) selectionButtons.set(row.key, node.button)
  /** @type {HTMLElement[]} */
  const parts = node.heading ? [node.heading] : []
  if (detailKey !== row.key) parts.push(historyNode(row.key))
  const asked = dialogs.get(row.key)
  if (asked?.dialog && detailKey !== row.key) {
    const dialogSig = JSON.stringify([asked.dialog, asked.busy, asked.message])
    if (!node.dialog || node.dialogSig !== dialogSig) {
      node.dialog = renderDialog(document, asked.dialog, { busy: asked.busy, message: asked.message, onAnswer: (answer) => {
        void answerDialog(row.key, answer)
      } })
      node.dialogSig = dialogSig
    }
    parts.push(node.dialog)
  } else {
    node.dialog = undefined
    node.dialogSig = undefined
  }
  syncChildren(article, parts)
  return article
}

function renderSlots() {
  const updatedAt = snapshot?.updatedAt
  const layout = tileSlots(tiled)
  setData(tiles, 'zoomed', String(zoomKey !== undefined))
  tiles.style.setProperty('--grid-columns', String(Math.max(layout.columns, 1)))
  if (!layout.slots.length || updatedAt === undefined) {
    tileNodes.clear()
    tiles.replaceChildren(element('p', 'ルートで動いているエージェントはいません', 'empty tiles-empty'))
    return
  }
  const shown = new Set(layout.slots.map(({ tile }) => tile.row.key))
  for (const key of tileNodes.keys()) if (!shown.has(key)) tileNodes.delete(key)
  syncChildren(tiles, layout.slots.map(({ column, tile }) => renderTile(tile, updatedAt, column)))
}

function draftTarget() {
  if (!sender.text.length) return undefined
  if (selection.missingTargetKey) return { key: selection.missingTargetKey, missing: true }
  if (selection.target) return { key: targetKey(selection.target) }
}

function renderComposer() {
  const { target, candidates, targetError } = selection
  const identity = target ? targetKey(target) : undefined
  const labels = targetLabels(candidates)
  if (identity !== modeTarget) mode.value = 'queue'
  modeTarget = identity
  targetLabel.textContent = selectedTargetLabel(selection, labels, tileNames)
  taktNote.hidden = target?.kind !== 'takt'
  chooseTarget.hidden = candidates.length === 0 || (candidates.length === 1 && target !== null)
  if (chooseTarget.hidden) targets.hidden = true
  chooseTarget.setAttribute('aria-expanded', String(!targets.hidden))
  const choices = candidates.map((candidate) => {
    const key = targetKey(candidate)
    const option = element('option', labels.get(key))
    option.value = key
    return option
  })
  const defaultOption = element('option', targetError ? '送り先を選び直してください' : '既定の送り先')
  defaultOption.value = ''
  defaultOption.disabled = !!targetError
  targets.replaceChildren(defaultOption, ...choices)
  targets.value = selection.targetKey ?? ''
  modeLabel.hidden = !sendModes(target).includes('now')
  if (modeLabel.hidden) mode.value = 'queue'
  chooseTarget.disabled = sender.busy
  targets.disabled = sender.busy
  mode.disabled = sender.busy
  renderSendState()
}

function renderSendState() {
  message.readOnly = sender.busy
  submit.disabled = !selection.target || sender.busy || !sender.text.trim()
  submit.textContent = sender.busy ? '送信中…' : '送信'
  sendResult.textContent = sender.result
    ? (sender.result.status === 'accepted' ? ''
      : sender.result.status === 'unknown'
        ? `届いたか確認できませんでした（${sender.result.message}）。会話を確かめてから送り直してください`
        : `送信できませんでした（${sender.result.message}）`) : ''
  sendResult.classList.toggle('attention', !!sender.result && sender.result.status !== 'accepted')
}

/** @param {string | undefined} key @param {string} [target] @param {ReturnType<typeof draftTarget>} [draft] */
function resolveRecipient(key, target, draft) {
  return resolveSelection(tiled, key, target, terminalIds, draft)
}

/** @param {string} key */
function selectRow(key) {
  if (sender.busy || !selectionButtons.has(key)) return
  const previous = selection.key
  selection = resolveRecipient(key, key === previous ? selection.targetKey : undefined,
    key === previous ? draftTarget() : undefined)
  for (const [id, button] of selectionButtons) {
    const selected = id === key
    button.setAttribute('aria-pressed', String(selected))
    const card = button.closest('article')
    if (card) card.dataset.selected = String(selected)
  }
  renderComposer()
}

/** @param {string} key */
function scrollToSelectedTile(key) {
  if (selection.key !== key) return
  selectionButtons.get(key)?.closest('article')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

/** @param {string} key */
function openDetail(key) {
  // A tile opens alone across the board, laid out as it is in the row; the split detail is for the drawer's rows.
  if (selectionButtons.has(key)) {
    setZoom(zoomKey === key ? undefined : key)
    return
  }
  if (!canOpenTaskDetail(key, selection.key, selectionButtons.has(key), sender.busy)) return
  if (selectionButtons.has(key)) selectRow(key)
  else {
    // Clear the target to prevent sending a message to the previously selected tile from a drawer row.
    selection = resolveRecipient(undefined)
    renderComposer()
  }
  detailKey = key
  render()
  back.focus()
}

/** Shows one tile alone across the board, or the row again with undefined. @param {string | undefined} key */
function setZoom(key) {
  if (key !== undefined && (sender.busy || !selectionButtons.has(key))) return
  if (key !== undefined) selectRow(key)
  zoomKey = key
  render()
  const shown = key ?? selection.key
  if (shown === undefined) return
  if (document.activeElement !== message) selectionButtons.get(shown)?.focus({ preventScroll: true })
  scrollToSelectedTile(shown)
}

/** The tile before or after the one shown alone, in number order. @param {-1 | 1} direction */
function zoomNeighbor(direction) {
  const keys = [...tiled].sort((a, b) => a.number - b.number).map(({ row }) => row.key)
  const key = moveSelection(keys, zoomKey, direction)
  if (key !== undefined && key !== zoomKey) setZoom(key)
}

function closeDetail() {
  const key = detailKey
  detailKey = undefined
  render()
  if (key === undefined) return
  const returnFocus = selectionButtons.get(key) ?? (drawer.hidden ? undefined : taskButtons.get(key)) ?? menu
  returnFocus.focus({ preventScroll: true })
}

function renderErrors() {
  const requestError = connection.currentError()
  const items = (snapshot?.errors ?? []).map(({ source, message }) => element('li', `${source}: ${message}`))
  if (unmatchedBoard) items.push(element('li', `ボードのファイルの 1 行目『${unmatchedBoard}』に当たるルートがありません`))
  if (requestError !== undefined) items.push(element('li', requestError instanceof Error ? requestError.message : String(requestError)))
  errors.replaceChildren(...items)
  errors.hidden = items.length === 0
}

/** @param {'toggle' | 'close'} action */
function setDrawer(action, { focusFirst = false } = {}) {
  const detailOpen = detailKey !== undefined
  // closeDetail moves focus back to the tile; a shortcut typed in the message field must leave the field in use,
  // or the next digit would pick a tile and Cmd+Enter would send from outside the field.
  const keepMessage = !focusFirst && document.activeElement === message
  drawerOpen = drawerOpenAfter(drawerOpen, action, detailOpen)
  if (detailOpen && drawerOpen) closeDetail()
  else updateDrawerVisibility()
  if (keepMessage && document.activeElement !== message) message.focus({ preventScroll: true })
  // Opening from the menu button moves focus into the drawer, which comes after every tile in the tab order.
  // Ctrl+Shift+B keeps focus where it is, so the message field stays in use.
  if (focusFirst && drawerOpen && !drawer.hidden && !drawer.contains(document.activeElement)) {
    const first = drawerKeys.length ? taskButtons.get(drawerKeys[0]) : undefined
    first?.focus({ preventScroll: true })
  }
}

function updateDrawerVisibility() {
  const shown = drawerShown(drawerOpen, detailKey !== undefined)
  const restoreFocus = !shown && drawer.contains(document.activeElement)
  drawer.hidden = !shown
  menu.setAttribute('aria-expanded', String(shown))
  if (restoreFocus) menu.focus({ preventScroll: true })
}

/** @param {ReturnType<typeof drawerRows>} visible */
function renderDrawer({ overflow, pinned, groups, keys, attention, cleanupCount }) {
  drawerKeys = keys
  menuAttention.hidden = attention === 0
  menuAttention.textContent = String(attention)
  menuAttention.setAttribute('aria-label', `要対応 ${attention} 件`)
  drawerSummary.textContent = `${keys.length} 件（要対応 ${attention}・片付けの候補 ${cleanupCount}）`
  taskButtons.clear()
  tasks.replaceChildren()
  if (overflow.length) {
    const section = element('section', undefined, 'group')
    section.append(element('h3', `タイルに入らなかった ${overflow.length}`, 'group-title'), ...overflow.map(renderTask))
    tasks.append(section)
  }
  tasks.append(...pinned.map(renderTask))
  for (const { group, rows } of groups) {
    const section = element('section', undefined, 'group')
    const heading = element('h3', undefined, 'group-title')
    const mark = groupMark(group)
    heading.append(renderMark(document, mark, { label: `${mark.label} ${rows.length}` }))
    section.append(heading, ...rows.map(renderTask))
    tasks.append(section)
  }
  if (!keys.length) tasks.append(element('p', NO_TASKS, 'empty'))
}

/** @param {boolean} [refreshFeeds] */
function render(refreshFeeds = false) {
  if (!snapshot || !memoryReady) return
  document.documentElement.dataset.appearance = snapshot.appearance ?? 'app'
  const spec = parseBoardScope(documentText ?? '', snapshot.roots)
  unmatchedBoard = spec.unmatched
  scopeSwitch.hidden = spec.scope !== undefined
  const filter = spec.scope ?? scope ?? 'all'
  const view = JSON.stringify([filter, spec.root?.path ?? null])
  const layout = numberTiles(rememberedByView.get(view) ?? new Map(), visibleTiles(snapshot.tiles, filter, spec.root), Date.now())
  saveNumbers(view, layout.remembered)
  if (renaming && !layout.numbers.has(renaming.key)) renaming = null
  const projected = placeChildren(snapshot, new Set(layout.numbers.keys()))
  const visible = visibleRows(projected, filter, false)
  const drawerEntries = [...visible.pinned, ...visible.groups.flatMap(({ rows }) => rows)]
  const overflowKeys = new Set(layout.overflow.map(({ row }) => row.key))
  const overflow = projected.tiles.filter(({ row }) => overflowKeys.has(row.key))
  numbers = layout.numbers
  tiled = layout.tiles
  keysByNumber = new Map(tiled.map(({ number, row }) => [number, row.key]))
  if (zoomKey !== undefined && !keysByNumber.size) zoomKey = undefined
  if (zoomKey !== undefined && ![...keysByNumber.values()].includes(zoomKey)) zoomKey = undefined
  selection = resolveRecipient(selection.key, selection.targetKey, draftTarget())
  const detailEntry = [...tiled, ...overflow, ...drawerEntries].find(({ row }) => row.key === detailKey)
  const row = detailEntry?.row
  detailKey = row?.key
  const active = document.activeElement
  const focusedKey = active instanceof HTMLButtonElement ? active.dataset.key : undefined
  const drawerFocused = tasks.contains(active)
  const focusedHistory = [...historyViews].find(([, view]) => view.node.contains(active))
  const historyControl = focusedHistory?.[1].focusedControl(active)
  updated.textContent = `${boardTime.format(snapshot.updatedAt)} 更新`
  for (const button of scopeButtons) button.setAttribute('aria-pressed', String(button.getAttribute('data-scope') === filter))
  renderErrors()

  /** @type {GroupedRow[]} */
  const historyEntries = [...tiled]
  if (detailEntry && !tiled.some(({ row }) => row.key === detailEntry.row.key)) historyEntries.push(detailEntry)
  const previous = new Map(historyEntries.map(({ row: { key } }) => [key, feeds.get(key)]))
  feeds.sync(historyEntries, refreshFeeds)
  const existing = new Set()
  for (const [key, view] of historyViews) {
    if (!feeds.get(key) || feeds.get(key) !== previous.get(key)) historyViews.delete(key)
    else {
      view.remember()
      existing.add(key)
    }
  }
  if (!board.hidden) headingScroll = rememberTileHeadingScroll(tiles)
  for (const key of headingScroll.keys()) {
    if (!numbers.has(key)) headingScroll.delete(key)
  }
  board.hidden = !!row
  detail.hidden = !row
  updateDrawerVisibility()
  selectionButtons.clear()
  loading.hidden = true
  if (tiles.getAttribute('aria-busy') !== 'false') tiles.setAttribute('aria-busy', 'false')
  renderSlots()
  if (!board.hidden) restoreTileHeadingScroll(tiles, headingScroll)
  renderDrawer(drawerRows(projected, filter, cleanup.checked, overflow))
  if (detailEntry) {
    renderDetail(detailEntry)
    syncChildren(detailHistory, [historyNode(detailEntry.row.key)])
  } else {
    syncChildren(detailHistory, [])
  }
  for (const [key, view] of historyViews) {
    if (existing.has(key) && view.drawnWorking === agentWorking(key)) view.restore()
    else view.update(false, { remembered: existing.has(key) })
  }
  renderComposer()
  if (focusedHistory && historyControl) historyViews.get(focusedHistory[0])?.restoreFocus(historyControl)
  // A refresh draws the name field again: give it back the focus and the caret.
  const field = renaming && tiles.querySelector('input.tile-name-input')
  if (renaming && field instanceof HTMLInputElement) {
    const wasFocused = active instanceof HTMLInputElement && active.classList.contains('tile-name-input')
    if (wasFocused || renaming.end === null) {
      field.focus({ preventScroll: true })
      if (renaming.end === null) {
        field.select()
        renaming.start = 0
        renaming.end = field.value.length
      } else {
        field.setSelectionRange(renaming.start, renaming.end)
      }
    }
  }
  if (focusedKey !== undefined && (drawerFocused ? !drawer.hidden : !row)) {
    const key = drawerFocused ? focusTarget(drawerKeys, focusedKey, undefined) :
      focusTarget([...selectionButtons.keys()], focusedKey, selection.key)
    if (key !== undefined) (drawerFocused ? taskButtons : selectionButtons).get(key)?.focus({ preventScroll: true })
    else if (drawerFocused) drawerClose.focus({ preventScroll: true })
  }
  // The first board drawn takes the focus, so keys work at once in a tab just opened.
  if (!focusClaimed && keysByNumber.size) {
    focusClaimed = true
    claimFocus()
  }
}

renderSlots()
tasks.append(element('p', loading.textContent ?? undefined, 'empty'))
orca.plugin.request(TILE_MEMORY, {}, { timeoutMs: 5_000 }).then((memory) => {
  for (const [view, entries] of Object.entries(memory?.numbers ?? {})) {
    rememberedByView.set(view, new Map(entries.map(([key, number, seenAt]) => [key, { number, seenAt }])))
    savedByView.set(view, JSON.stringify(entries.map(([key, number]) => [key, number]).sort()))
  }
  for (const [key, { name }] of Object.entries(memory?.names ?? {})) tileNames.set(key, name)
  memoryLoaded = true
}, () => undefined).finally(() => {
  memoryReady = true
  render()
})
// A tab that is not in front is drawn at no size, and one in a window out of sight is hidden: the board waits then.
const boardHidden = () => document.hidden || !window.innerWidth
/** @type {(() => void)[]} */
const onShown = []
let shownWidth = window.innerWidth
document.addEventListener('visibilitychange', () => {
  if (!boardHidden()) for (const callback of onShown) callback()
})
// Growing again from no size means the tab came back.
window.addEventListener('resize', () => {
  const back = !shownWidth && window.innerWidth
  shownWidth = window.innerWidth
  if (back && !boardHidden()) for (const callback of onShown) callback()
})
const connection = connectBoard(orca, (value, refreshFeeds) => {
  snapshot = value
  render(refreshFeeds)
}, () => {
  renderErrors()
  if (!snapshot) tasks.replaceChildren(element('p', NO_TASKS, 'empty'))
  loading.hidden = true
  tiles.setAttribute('aria-busy', 'false')
}, window, ({ paneKey, terminalId }) => {
  if (terminalId) terminalIds.set(paneKey, terminalId)
  else terminalIds.delete(paneKey)
  feeds.refreshAgent(paneKey)
}, (text) => {
  if (documentText !== text) scope = undefined
  documentText = text
  render()
}, { isHidden: boardHidden, onShown: (callback) => { onShown.push(callback) } })

refreshButton.addEventListener('click', () => { void connection.refresh() })

// A tile of an agent at work follows its conversation as it is written (feeds.refreshLive), and its 考え中… counts the
// time up. Neither runs while the board is out of sight.
const LIVE_MS = 1_500
window.setInterval(() => {
  if (boardHidden()) return
  feeds.refreshLive(Date.now())
  pollDialogs(Date.now())
}, LIVE_MS)

// A dialog on the screen is read again this often until it is gone.
const DIALOG_MS = 2_000

/** The agent of a tile whose terminal can show a dialog: Claude Code in a terminal, asking for permission or waiting.
 * @param {import('./protocol').TaskRow} row */
function dialogAgent(row) {
  const agent = row.agents[0]
  return agent?.agent === 'claude' && agent.channel === 'terminal' && agent.orcaSessionId &&
    (agent.state === 'permission' || agent.state === 'waiting') ? agent : undefined
}

/** Reads the screen of each tile that may show a dialog: once when its agent's state changes, and every DIALOG_MS while
 * a dialog is shown. A waiting agent without a dialog is read only once per state.
 * @param {number} now */
function pollDialogs(now) {
  const shown = new Set()
  for (const { row } of tiled) {
    shown.add(row.key)
    const agent = dialogAgent(row)
    const entry = dialogs.get(row.key)
    if (!agent?.orcaSessionId) {
      if (entry) {
        dialogs.delete(row.key)
        if (entry.dialog) render()
      }
      continue
    }
    const sig = `${agent.state}:${agent.updatedAt ?? ''}`
    if (entry?.reading || entry?.busy) continue
    if (entry && entry.sig === sig && !(entry.dialog && now - entry.at >= DIALOG_MS)) continue
    const next = { sig, at: now, dialog: entry?.dialog ?? null, busy: false, message: entry?.message ?? null, reading: true }
    dialogs.set(row.key, next)
    const id = agent.orcaSessionId
    orca.plugin.request(READ_DIALOG, { orcaSessionId: id }, { timeoutMs: 10_000 }).then((dialog) => {
      const before = next.dialog?.id ?? null
      next.dialog = dialog
      if ((dialog?.id ?? null) !== before) {
        next.message = null
        render()
      }
    }, () => {}).finally(() => { next.reading = false })
  }
  for (const key of dialogs.keys()) if (!shown.has(key)) dialogs.delete(key)
}

/** Sends the answer the person clicked to the tile's terminal and shows what the terminal shows next.
 * @param {string} key @param {import('./protocol').DialogAnswer} answer */
async function answerDialog(key, answer) {
  const entry = dialogs.get(key)
  const row = tiled.find(({ row }) => row.key === key)?.row
  const id = row?.agents[0]?.orcaSessionId
  if (!entry?.dialog || entry.busy || !id) return
  entry.busy = true
  render()
  try {
    const result = await orca.plugin.request(ANSWER_DIALOG, { orcaSessionId: id, id: entry.dialog.id, answer }, { timeoutMs: 20_000 })
    entry.dialog = result.dialog
    entry.message = result.status === 'changed' ? '画面が変わっていたので送りませんでした。今の画面の内容を出しています'
      : result.status === 'failed' ? `送れませんでした（${result.message ?? '理由不明'}）` : null
  } catch (error) {
    entry.message = `送れませんでした（${error instanceof Error ? error.message : String(error)}）`
  }
  entry.busy = false
  entry.at = Date.now()
  render()
  const paneKey = row?.agents[0]?.paneKey
  if (paneKey) feeds.refreshAgent(paneKey)
}
window.setInterval(() => {
  if (boardHidden()) return
  const now = Date.now()
  for (const label of tiles.querySelectorAll('.chat-thinking-label[data-since]')) {
    if (label instanceof HTMLElement) label.textContent = thinkingLabel(Number(label.dataset.since), now)
  }
  for (const label of tiles.querySelectorAll('.activity-since[data-since]')) {
    if (label instanceof HTMLElement) label.textContent = elapsedLabel(Number(label.dataset.since), now)
  }
}, 1_000)
for (const button of scopeButtons) {
  button.addEventListener('click', () => {
    const value = button.getAttribute('data-scope')
    if (value === 'all' || value === 'work' || value === 'private') scope = value
    render()
  })
}
cleanup.addEventListener('change', () => render())
menu.addEventListener('click', () => setDrawer('toggle', { focusFirst: true }))
drawerClose.addEventListener('click', () => setDrawer('close'))
back.addEventListener('click', closeDetail)
chooseTarget.addEventListener('click', () => {
  targets.hidden = !targets.hidden
  chooseTarget.setAttribute('aria-expanded', String(!targets.hidden))
  if (!targets.hidden) targets.focus()
})
targets.addEventListener('change', () => {
  selection = resolveRecipient(selection.key, targets.value || undefined)
  targets.hidden = true
  renderComposer()
  chooseTarget.focus()
})
message.addEventListener('input', () => {
  sender.setText(message.value)
  if (!message.value && selection.missingTargetKey) {
    selection = resolveRecipient(selection.key)
    renderComposer()
  } else renderSendState()
})
composer.addEventListener('submit', async (event) => {
  event.preventDefault()
  const target = selection.target
  if (!target || sender.busy) return
  const text = sender.text
  const result = sender.submit(sendAddress(target), mode.value === 'now' ? 'now' : 'queue')
  // The message shows at once at the end of the tile's conversation, and the field empties; a failed send gives the
  // text back to the field and takes the message away.
  const tileKey = selection.key
  const history = tileKey === undefined ? undefined : feeds.get(tileKey)
  const paneKey = target.kind === 'takt' ? undefined : target.paneKey
  const shown = tileKey !== undefined && history?.kind === 'conversation' && paneKey !== undefined && history.paneKey === paneKey
  /** @type {import('./tile-view.js').PendingSend | undefined} */
  let pending
  if (shown && text.trim()) {
    pending = { text: text.trim(), at: Date.now(), baseline: sentCount(history.feed.current().entries, text) }
    pendingSends.set(tileKey, [...(pendingSends.get(tileKey) ?? []), pending])
    historyViews.get(tileKey)?.update(false, { toEnd: true })
  }
  message.value = ''
  renderComposer()
  const outcome = await result
  if (pending && tileKey !== undefined) {
    if (outcome?.status !== 'accepted') {
      const left = (pendingSends.get(tileKey) ?? []).filter((entry) => entry !== pending)
      if (left.length) pendingSends.set(tileKey, left)
      else pendingSends.delete(tileKey)
      historyViews.get(tileKey)?.update()
    } else if (paneKey !== undefined) {
      feeds.expect(paneKey, Date.now() + EXPECT_ANSWER_MS)
    }
  }
  if (message.value !== sender.text) message.value = sender.text
  if (!sender.text && selection.missingTargetKey) selection = resolveRecipient(selection.key)
  renderComposer()
})
tasks.addEventListener('keydown', (event) => {
  if (!(event.target instanceof HTMLButtonElement) || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
  event.preventDefault()
  const key = moveSelection(drawerKeys, event.target.dataset.key, event.key === 'ArrowUp' ? -1 : 1)
  if (key !== undefined) taskButtons.get(key)?.focus()
})
// Keep the message field focused when a shortcut changes the recipient.
window.addEventListener('keydown', (event) => {
  if (event.defaultPrevented) return
  const shortcut = boardShortcut(event, detailKey ? noTileNumbers : keysByNumber)
  if (!shortcut) return
  event.preventDefault()
  if (shortcut.action === 'send') {
    if (!submit.disabled) composer.requestSubmit()
  } else if (shortcut.action === 'drawer') {
    setDrawer('toggle')
  } else if (shortcut.action === 'message') {
    if (!message.disabled) message.focus({ preventScroll: true })
  } else if (shortcut.action === 'scroll') {
    const key = detailKey ?? selection.key
    if (key !== undefined) historyViews.get(key)?.page(shortcut.direction)
  } else if (shortcut.action === 'move') {
    if (detailKey) return
    if (zoomKey !== undefined) {
      if (shortcut.direction === 'left' || shortcut.direction === 'right') zoomNeighbor(shortcut.direction === 'left' ? -1 : 1)
      return
    }
    const boxes = [...selectionButtons].flatMap(([key, button]) => {
      const card = button.closest('article')
      if (!card) return []
      const { left, top, right, bottom } = card.getBoundingClientRect()
      return [{ key, left, top, right, bottom }]
    })
    const key = neighborTile(boxes, selection.key, shortcut.direction)
    if (key === undefined || key === selection.key) return
    selectRow(key)
    if (document.activeElement !== message) selectionButtons.get(key)?.focus({ preventScroll: true })
    scrollToSelectedTile(key)
  } else if (shortcut.action === 'tile') {
    const key = keysByNumber.get(shortcut.number)
    if (key === undefined) return
    if (zoomKey !== undefined) {
      setZoom(key)
      return
    }
    selectRow(key)
    if (document.activeElement !== message) selectionButtons.get(key)?.focus({ preventScroll: true })
    scrollToSelectedTile(key)
  } else if (!sender.busy) {
    const key = cycleTarget(selection, shortcut.direction)
    if (key === undefined) return
    selection = resolveRecipient(selection.key, key)
    targets.hidden = true
    renderComposer()
  }
})
window.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return
  if (event.key === 'Escape') {
    const target = escapeTarget(detailKey !== undefined, drawerOpen)
    if (target === null) {
      // Esc leaves the message field for the selected tile, where the plain keys work again; there, it brings back the
      // row from a tile shown alone.
      const button = selection.key === undefined ? undefined : selectionButtons.get(selection.key)
      if (event.target === message && button) {
        event.preventDefault()
        button.focus({ preventScroll: true })
      } else if (event.target !== message && zoomKey !== undefined) {
        event.preventDefault()
        setZoom(undefined)
      }
      return
    }
    event.preventDefault()
    if (target === 'detail') closeDetail()
    else setDrawer('close')
    return
  }
  if (detailKey) return
  const number = tileNumberForKey(event, keysByNumber)
  if (number !== null) {
    event.preventDefault()
    const key = keysByNumber.get(number)
    if (key === undefined) return
    if (zoomKey !== undefined) {
      setZoom(key)
      return
    }
    selectRow(key)
    selectionButtons.get(key)?.focus({ preventScroll: true })
    scrollToSelectedTile(key)
  } else if (event.key === 'Enter' && selection.key && selection.number &&
      (!(event.target instanceof HTMLElement) || !event.target.closest('button, input, textarea, select, summary, .history'))) {
    event.preventDefault()
    openDetail(selection.key)
  } else if (event.key === 'Enter' && selection.key !== undefined && selection.number && event.target instanceof HTMLButtonElement &&
      event.target.classList.contains('tile-select') && event.target.dataset.key === selection.key) {
    event.preventDefault()
    openDetail(selection.key)
  }
})
// Coming back from another tab leaves nothing focused, and keys reach the board only once it has the focus:
// give it to the selected tile (or the first one) whenever the board is shown again.
function claimFocus() {
  if (boardHidden()) return
  const active = document.activeElement
  if (active && active !== document.body && active !== document.documentElement) return
  const key = selection.key ?? [...keysByNumber.entries()].sort(([a], [b]) => a - b)[0]?.[1]
  const button = key === undefined ? undefined : selectionButtons.get(key)
  if (!button) return
  window.focus()
  button.focus({ preventScroll: true })
}
onShown.push(claimFocus)
window.addEventListener('focus', () => claimFocus())
window.addEventListener('pageshow', () => claimFocus())

window.addEventListener('pagehide', () => {
  connection.dispose()
  feeds.sync([], false)
  historyViews.clear()
}, { once: true })
