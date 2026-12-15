import { canOpenTaskDetail, connectBoard, focusTarget, moveSelection, visibleRows } from './board-view.js'
import { parseBoardScope } from './board-scope.js'
import { createTileFeeds } from './feeds.js'
import { CONVERSATION, SEND, TAKT_STEPS } from './requests.js'
import { createSender } from './sender.js'
import {
  bandRows, bandSummary, boardLayout, boardShortcut, concurrentCount, cycleTarget, detailEntry as findDetailEntry,
  resolveSelection, rootAgent, sendAddress, sendModes, targetKey, tileLayout, tileNumberForKey, tileOverview
} from './tiles.js'
import { AGENT_LABELS, boardTime, element as createElement, overallTitle, renderHistory, selectedTargetLabel, targetLabels } from './tile-view.js'

/** @typedef {import('./protocol').BoardScope} BoardScope */
/** @typedef {import('./protocol').BoardSnapshot} BoardSnapshot */
/** @typedef {import('./protocol').GroupedRow} GroupedRow */
/** @typedef {import('./protocol').TaskRow} TaskRow */
/** @typedef {import('./protocol').TaktRun} TaktRun */

const GROUP_LABELS = { attention: '要対応', active: '進行中', recent: '最近終わった（24 時間）', idle: '止まっている' }
/** @type {Record<string, string>} */
const RUN_LABELS = { running: '実行中', pending: '待ち', completed: '完了', failed: '失敗', exceeded: '上限', pr_failed: 'PR 作成失敗', aborted: '中断' }
const STEP_MARKS = { done: '✓ 済', current: '▶ いま', pending: '□ まだ' }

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
const overall = required('overall')
const tiles = required('tiles')
const band = /** @type {HTMLDetailsElement} */ (required('band'))
const cleanup = /** @type {HTMLInputElement} */ (required('cleanup-only'))
const tasks = required('tasks')
const detail = required('detail')
const detailTitle = required('detail-title')
const detailContent = required('detail-content')
const detailHistory = required('detail-history')
const back = required('back')
const errors = required('errors')
const parallel = required('parallel')
const attention = required('attention')
const quota = required('quota')
const updated = required('updated')
const scopeButtons = document.querySelectorAll('button[data-scope]')
const scopeSwitch = /** @type {HTMLFieldSetElement} */ (document.querySelector('fieldset[aria-label="表示範囲"]'))
const boardScopeLabel = required('board-scope')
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
/** @type {BoardScope | undefined} */
let scope
/** @type {'work' | 'private' | undefined} The one scope the board file names, if any. */
let fixedScope
/** @type {string | undefined} */
let detailKey
/** @type {string | undefined} */
let modeTarget
/** @type {Map<string, string>} */
const terminalIds = new Map()
let selection = resolveSelection([], undefined, undefined, terminalIds)
/** @type {GroupedRow[]} */
let tiled = []
/** @type {GroupedRow[]} */
let panels = []
/** @type {string[]} */
let bandKeys = []
/** @type {Set<string>} */
const expanded = new Set()
/** @type {Map<string, HTMLButtonElement>} */
const taskButtons = new Map()
/** @type {Map<string, HTMLButtonElement>} */
const selectionButtons = new Map()
const sender = createSender((input) => orca.plugin.request(SEND, input, { timeoutMs: 90_000 }))
/** @type {Map<string, ReturnType<typeof createHistoryView>>} */
const historyViews = new Map()
const feeds = createTileFeeds({
  conversation: (orcaSessionId, limit) => orca.plugin.request(CONVERSATION, { orcaSessionId, limit }, { timeoutMs: 15_000 }),
  steps: (address) => orca.plugin.request(TAKT_STEPS, address)
}, (key, older) => historyViews.get(key)?.update(older))

/** @param {import('./protocol').PullRequest | null} pr @param {string | null} [url] */
function prLabel(pr, url) {
  if (!pr) return url ? 'PR 状態不明' : 'PR —'
  return ['PR', pr.draft && pr.state === 'open' ? 'draft' : pr.state,
    pr.checks === 'failure' ? 'CI 失敗' : pr.checks === 'pending' ? 'CI 実行中' : '',
    pr.changesRequested ? '変更要求' : ''].filter(Boolean).join(' ')
}

/** @param {import('./protocol').Agent} agent */
function agentLabel(agent) {
  const message = agent.message?.trim().split('\n').filter((line) => line.trim()).join(' ')
  return `${agent.agent ?? '種類不明'} ${AGENT_LABELS[agent.state]}${message || agent.title ? `「${message || agent.title}」` : ''}`
}

/** @param {number} milliseconds */
function duration(milliseconds) {
  const minutes = Math.floor(milliseconds / 60_000)
  if (minutes < 1) return `${Math.floor(milliseconds / 1000)} 秒`
  if (minutes < 60) return `${minutes} 分`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours} 時間 ${minutes % 60} 分` : `${Math.floor(hours / 24)} 日 ${hours % 24} 時間`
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
      const marker = disclosure(JSON.stringify([key, step.workflow, step.step]), `${STEP_MARKS[step.mark]} ${step.step}（${step.count} 回）`)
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
  const number = tiled.findIndex((entry) => entry.row.key === row.key) + 1
  detailTitle.textContent = `${number ? `${number} ` : ''}${rowTitle(row)} · ${taskStatus(entry)}`
  detailTitle.classList.toggle('attention', group === 'attention')
  detailContent.replaceChildren(element('h3', 'エージェント'))
  if (row.agents.length) {
    const list = element('ul')
    for (const agent of row.agents) list.append(element('li', agentLabel(agent)))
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
  const prefix = (group === 'attention' ? '⚠ ' : group === 'active' ? '▶ ' : group === 'recent' ? '✓ ' : '') + (row.isRoot ? '★ ' : '')
  button.append(element('strong', `${prefix}${rowTitle(row)}`, 'task-name'))
  const age = snapshot && row.lastActivityAt != null ? `${duration(Math.max(0, snapshot.updatedAt - row.lastActivityAt))}前` : ''
  button.append(element('small', [row.kind, cleanupCandidate ? '片付けの候補' : '', age].filter(Boolean).join(' · ')))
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
  return row.branch ? `${row.name}（${row.branch}）` : row.name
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
  const olderButton = element('button', 'もっと遡る')
  olderButton.type = 'button'
  olderButton.hidden = true
  node.append(olderButton, scroll)

  /** @param {Event} event */
  function loadOlder(event) {
    event.stopPropagation()
    const history = feeds.get(key)
    if (history?.kind === 'conversation') void history.feed.loadOlder()
  }
  olderButton.addEventListener('click', loadOlder)
  scroll.addEventListener('scroll', (event) => {
    if (scroll.scrollTop === 0 && scroll.scrollHeight > scroll.clientHeight) loadOlder(event)
  })

  let scrollTop = 0
  let followEnd = true
  function remember() {
    if (!scroll.clientHeight) return
    scrollTop = scroll.scrollTop
    followEnd = scroll.scrollHeight - scroll.clientHeight - scrollTop < 4
  }
  function restore() {
    if (scroll.clientHeight) scroll.scrollTop = followEnd ? scroll.scrollHeight : scrollTop
  }
  /** @param {'older' | 'scroll'} control */
  function restoreFocus(control) {
    const target = control === 'older' && !olderButton.hidden ? olderButton : scroll
    target.focus({ preventScroll: true })
  }
  return {
    node, remember, restore, restoreFocus,
    /** @param {Element | null} active */
    focusedControl(active) {
      if (active === olderButton) return 'older'
      if (active === scroll) return 'scroll'
    },
    /** @param {boolean} [older] */
    update(older) {
      const history = feeds.get(key)
      const olderFocused = document.activeElement === olderButton
      const before = scroll.scrollHeight
      remember()
      scroll.replaceChildren(renderHistory(document, history))
      olderButton.hidden = history?.kind !== 'conversation' || !history.feed.current().canLoadOlder
      if (older && scroll.clientHeight && scroll.scrollHeight > before) {
        scrollTop += scroll.scrollHeight - before
        followEnd = false
      }
      restore()
      if (olderFocused && olderButton.hidden) restoreFocus('older')
    }
  }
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

/** @param {TaskRow} row @param {string} title @param {string} className */
function selectableCard(row, title, className) {
  const card = element('article', undefined, className)
  const heading = element('div', undefined, 'tile-heading')
  const button = element('button', title, 'tile-select')
  button.type = 'button'
  button.dataset.key = row.key
  button.title = row.path
  button.setAttribute('aria-pressed', String(selection.key === row.key))
  selectionButtons.set(row.key, button)
  heading.append(button)
  card.append(heading)
  card.dataset.selected = String(selection.key === row.key)
  card.addEventListener('click', () => selectRow(row.key))
  return { card, heading }
}

/** @param {GroupedRow} entry */
function renderOverall(entry) {
  const { row, representative } = entry
  const { card, heading } = selectableCard(row, overallTitle(row.name), 'overall-panel')
  const { others } = rootAgent(row.agents)
  if (representative) heading.append(element('div', agentLabel(representative) + (others ? ` · 他 ${others}` : ''), 'tile-meta'))
  card.append(historyNode(row.key))
  return card
}

/** @param {GroupedRow} entry @param {number} index */
function renderTile(entry, index) {
  const { row, group } = entry
  const { card: tile, heading } = selectableCard(row, `${index + 1} ${rowTitle(row)}`, 'tile')
  const { agent, others } = rootAgent(row.agents)
  const overview = tileOverview(entry)
  const run = overview?.run
  const meta = element('div', undefined, 'tile-meta')
  meta.append(element('span', `${group === 'attention' ? '⚠ ' : '▶ '}${taskStatus(entry)}`, group === 'attention' ? 'attention' : undefined),
    element('span', prLabel(row.pr ?? run?.pr ?? null, run?.prUrl)))
  heading.append(meta)
  if (overview) {
    const { goal, otherGoals, run: { progress } } = overview
    const title = [goal ? `ols ${goal.gid} ${goal.title}` : '', `TAKT ${RUN_LABELS[overview.run.kind] ?? overview.run.kind}`,
      progress ? `${progress.iteration} 周目 · ${duration(progress.elapsedMs)}` : '',
      otherGoals ? `ほか ${otherGoals} 件` : ''].filter(Boolean)
    heading.append(element('div', title.join(' · '), 'tile-overview'))
    if (progress?.mainline.length) {
      const steps = element('div', undefined, 'steps compact-steps')
      for (const { step, mark } of progress.mainline) {
        const marker = element('span', `${STEP_MARKS[mark]} ${step}`)
        marker.dataset.mark = mark
        steps.append(marker)
      }
      heading.append(steps)
    }
  }
  if (agent && others) heading.append(element('small', `${agent.agent ?? '種類不明'} 他 ${others}`, 'empty'))
  if (detailKey !== row.key) tile.append(historyNode(row.key))
  tile.addEventListener('dblclick', () => openDetail(row.key))
  return tile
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
  targetLabel.textContent = selectedTargetLabel(selection, labels)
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
    ? (sender.result.status === 'accepted' ? sender.result.message
      : sender.result.status === 'unknown'
        ? `届いたか確認できませんでした（${sender.result.message}）。会話を確かめてから送り直してください`
        : `送信できませんでした（${sender.result.message}）`) : ''
  sendResult.classList.toggle('attention', !!sender.result && sender.result.status !== 'accepted')
}

/** @param {string | undefined} key @param {string} [target] @param {ReturnType<typeof draftTarget>} [draft] */
function resolveRecipient(key, target, draft) {
  return resolveSelection(tiled, key, target, terminalIds, draft, panels)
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
function openDetail(key) {
  if (!canOpenTaskDetail(key, selection.key, selectionButtons.has(key), sender.busy)) return
  if (selectionButtons.has(key)) selectRow(key)
  else {
    // A strip row is not a tile: clear the target so a message cannot go to the previously selected tile.
    selection = resolveRecipient(undefined)
    renderComposer()
  }
  detailKey = key
  render()
  back.focus()
}

function closeDetail() {
  const key = detailKey
  detailKey = undefined
  render()
  if (key) (selectionButtons.get(key) ?? taskButtons.get(key))?.focus({ preventScroll: true })
}

function renderErrors() {
  const requestError = connection.currentError()
  const items = (snapshot?.errors ?? []).map(({ source, message }) => element('li', `${source}: ${message}`))
  if (requestError !== undefined) items.push(element('li', requestError instanceof Error ? requestError.message : String(requestError)))
  errors.replaceChildren(...items)
  errors.hidden = items.length === 0
}

/** @param {ReturnType<typeof visibleRows>} visible @param {ReturnType<typeof boardLayout>} layout */
function renderBand(visible, layout) {
  const { stopped, cleanup: cleanupCount, overflow } = bandSummary(layout)
  required('band-title').textContent = `止まっている ${stopped}（片付けの候補 ${cleanupCount}）・タイルに入らなかった ${overflow}`
  band.hidden = false
  const { pinned, groups } = bandRows(visible, layout)
  bandKeys = [...pinned, ...groups.flatMap(({ rows }) => rows)].map(({ row }) => row.key)
  taskButtons.clear()
  tasks.replaceChildren(...pinned.map(renderTask))
  for (const { group, rows } of groups) {
    if (!rows.length) continue
    const section = element('section', undefined, 'group')
    section.append(element('h2', GROUP_LABELS[group], 'group-title'), ...rows.map(renderTask))
    tasks.append(section)
  }
  if (!bandKeys.length) tasks.append(element('p', '表示するワークツリーなし', 'empty'))
}

/** @param {boolean} [refreshFeeds] */
function render(refreshFeeds = false) {
  if (!snapshot) return
  document.documentElement.dataset.appearance = snapshot.appearance ?? 'app'
  const filter = fixedScope ?? scope ?? snapshot.defaultScope
  const visible = visibleRows(snapshot, filter, false)
  const layout = boardLayout([...visible.pinned, ...visible.groups.flatMap(({ rows }) => rows)])
  tiled = layout.tiles
  panels = layout.panels
  selection = resolveRecipient(selection.key, selection.targetKey, draftTarget())
  const detailEntry = findDetailEntry(layout, detailKey)
  const row = detailEntry?.row
  detailKey = row?.key
  const active = document.activeElement
  const focusedKey = active instanceof HTMLButtonElement ? active.dataset.key : undefined
  const bandFocused = tasks.contains(active)
  const focusedHistory = [...historyViews].find(([, view]) => view.node.contains(active))
  const historyControl = focusedHistory?.[1].focusedControl(active)
  parallel.textContent = `並行 ${concurrentCount(layout)}`
  attention.textContent = `要対応 ${visible.attention}`
  attention.classList.toggle('attention', visible.attention > 0)
  const windows = snapshot.quota?.windows
  const limits = [windows?.['5h'] ? `5h ${windows['5h'].pct}%` : '', windows?.week ? `週 ${windows.week.pct}%` : ''].filter(Boolean)
  quota.textContent = limits.length ? limits.join(' · ') : '利用制限 —'
  updated.textContent = `${boardTime.format(snapshot.updatedAt)} 更新`
  for (const button of scopeButtons) button.setAttribute('aria-pressed', String(button.getAttribute('data-scope') === filter))
  renderErrors()

  const historyEntries = [...tiled, ...panels]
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
  board.hidden = !!row
  detail.hidden = !row
  selectionButtons.clear()
  overall.replaceChildren(...panels.map(renderOverall))
  overall.hidden = panels.length === 0
  tiles.setAttribute('aria-busy', 'false')
  if (tiled.length) {
    const { columns, rows: rowCount } = tileLayout(tiled.length)
    tiles.style.setProperty('--tile-columns', String(columns))
    tiles.style.setProperty('--tile-rows', String(rowCount))
    tiles.replaceChildren(...tiled.map(renderTile))
  } else tiles.replaceChildren(element('p', '並行しているタスクはありません', 'empty'))
  const bandVisible = cleanup.checked ? visibleRows(snapshot, filter, true) : visible
  renderBand(bandVisible, layout)
  if (detailEntry) {
    renderDetail(detailEntry)
    detailHistory.replaceChildren(historyNode(detailEntry.row.key))
  } else {
    detailHistory.replaceChildren()
  }
  for (const [key, view] of historyViews) {
    if (existing.has(key)) view.restore()
    else view.update()
  }
  renderComposer()
  if (focusedHistory && historyControl) historyViews.get(focusedHistory[0])?.restoreFocus(historyControl)
  if (!row && focusedKey !== undefined) {
    const key = bandFocused ? focusTarget(bandKeys, focusedKey, undefined) :
      focusTarget([...selectionButtons.keys()], focusedKey, selection.key)
    if (key !== undefined) (bandFocused ? taskButtons : selectionButtons).get(key)?.focus({ preventScroll: true })
  }
}

const connection = connectBoard(orca, (value, refreshFeeds) => {
  snapshot = value
  render(refreshFeeds)
}, () => {
  renderErrors()
  if (!snapshot) tiles.replaceChildren()
  tiles.setAttribute('aria-busy', 'false')
}, window, ({ paneKey, terminalId }) => {
  if (terminalId) terminalIds.set(paneKey, terminalId)
  else terminalIds.delete(paneKey)
  feeds.refreshAgent(paneKey)
}, (text) => {
  fixedScope = parseBoardScope(text)
  scopeSwitch.hidden = fixedScope !== undefined
  boardScopeLabel.hidden = fixedScope === undefined
  boardScopeLabel.textContent = fixedScope ? `${fixedScope} のボード` : ''
  render()
})

refreshButton.addEventListener('click', () => { void connection.refresh() })
for (const button of scopeButtons) {
  button.addEventListener('click', () => {
    const value = button.getAttribute('data-scope')
    if (value === 'all' || value === 'work' || value === 'private') scope = value
    render()
  })
}
cleanup.addEventListener('change', () => render())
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
  const result = sender.submit(sendAddress(target), mode.value === 'now' ? 'now' : 'queue')
  renderComposer()
  await result
  if (message.value !== sender.text) message.value = sender.text
  if (!sender.text && selection.missingTargetKey) selection = resolveRecipient(selection.key)
  renderComposer()
})
tasks.addEventListener('keydown', (event) => {
  if (!(event.target instanceof HTMLButtonElement) || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
  event.preventDefault()
  const key = moveSelection(bandKeys, event.target.dataset.key, event.key === 'ArrowUp' ? -1 : 1)
  if (key !== undefined) taskButtons.get(key)?.focus()
})
// Keep the message field focused when a shortcut changes the recipient.
window.addEventListener('keydown', (event) => {
  if (event.defaultPrevented) return
  const shortcut = boardShortcut(event, detailKey ? 0 : tiled.length, detailKey ? 0 : panels.length)
  if (!shortcut) return
  event.preventDefault()
  if (shortcut.action === 'send') {
    if (!submit.disabled) composer.requestSubmit()
  } else if (shortcut.action === 'tile' || shortcut.action === 'panel') {
    const { key } = (shortcut.action === 'panel' ? panels[0] : tiled[shortcut.number - 1]).row
    selectRow(key)
    if (document.activeElement !== message) selectionButtons.get(key)?.focus({ preventScroll: true })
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
  if (event.key === 'Escape' && detailKey) {
    closeDetail()
    return
  }
  if (detailKey) return
  const number = tileNumberForKey(event, tiled.length)
  if (number !== null) {
    event.preventDefault()
    const { key } = tiled[number - 1].row
    selectRow(key)
    selectionButtons.get(key)?.focus({ preventScroll: true })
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
window.addEventListener('pagehide', () => {
  connection.dispose()
  feeds.sync([], false)
  historyViews.clear()
}, { once: true })
