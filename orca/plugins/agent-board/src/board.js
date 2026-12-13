import { connectBoard, focusTarget, moveSelection, visibleRows } from './board-view.js'

/** @typedef {import('./protocol').BoardScope} BoardScope */
/** @typedef {import('./protocol').BoardSnapshot} BoardSnapshot */
/** @typedef {import('./protocol').GroupedRow} GroupedRow */
/** @typedef {import('./protocol').TaskRow} TaskRow */
/** @typedef {import('./protocol').TaktRun} TaktRun */

const GROUP_LABELS = { attention: '要対応', active: '進行中', recent: '最近終わった（24 時間）', idle: '止まっている' }
const AGENT_LABELS = { working: '作業中', waiting: '返事待ち', permission: '許可待ち', done: '完了', unknown: '状態不明' }
/** @type {Record<string, string>} */
const RUN_LABELS = { running: '実行中', pending: '待ち', completed: '完了', failed: '失敗', exceeded: '上限', pr_failed: 'PR 作成失敗', aborted: '中断' }
const STEP_MARKS = { done: '✓ 済', current: '▶ いま', pending: '□ まだ' }

/** @template {keyof HTMLElementTagNameMap} T @param {T} tag @param {string} [text] @param {string} [className] */
function element(tag, text, className) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  if (className !== undefined) node.className = className
  return node
}

/** @param {string} id */
function required(id) {
  const node = document.getElementById(id)
  if (!node) throw new Error(`Missing board element: ${id}`)
  return node
}

const tasks = required('tasks')
const detail = required('detail')
const errors = required('errors')
const attention = required('attention')
const quota = required('quota')
const updated = required('updated')
const scopeButtons = document.querySelectorAll('button[data-scope]')
const refreshButton = required('refresh')
const timeFormat = new Intl.DateTimeFormat('ja', { hour: '2-digit', minute: '2-digit', second: '2-digit' })

/** @type {BoardSnapshot | undefined} */
let snapshot
/** @type {BoardScope | undefined} */
let scope
/** @type {string | undefined} */
let selectedKey
let cleanupOnly = false
const expanded = new Set()
/** @type {Map<string, HTMLButtonElement>} */
const taskButtons = new Map()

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
    const current = progress.current ? `${progress.current.workflow}/${progress.current.step}` : '—'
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

/** @param {TaskRow | undefined} row */
function renderDetail(row) {
  const focused = document.activeElement?.closest('summary')?.parentElement?.dataset.key
  for (const node of detail.querySelectorAll('details[data-key]')) {
    if (!(node instanceof HTMLDetailsElement) || !node.dataset.key) continue
    if (node.open) expanded.add(node.dataset.key)
    else expanded.delete(node.dataset.key)
  }
  detail.replaceChildren()
  if (!row) return
  detail.append(element('h2', row.branch ? `${row.name}（${row.branch}）` : row.name), element('h3', 'エージェント'))
  if (row.agents.length) {
    const list = element('ul')
    for (const agent of row.agents) list.append(element('li', agentLabel(agent)))
    detail.append(list)
  } else {
    detail.append(element('p', '動いているエージェントなし', 'empty'))
  }
  appendSessions(detail, row.sessions)
  detail.append(element('h3', 'ols のゴールと TAKT の実行'))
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
    detail.append(goalNode)
  }
  for (const run of row.taktRuns.filter(({ key }) => !goalRuns.has(key))) {
    const key = JSON.stringify([row.key, run.key])
    const runNode = disclosure(key, `${run.name} · ${RUN_LABELS[run.kind] ?? run.kind} · ${prLabel(run.pr, run.prUrl)}`)
    appendProgress(runNode, run, key)
    detail.append(runNode)
  }
  if (!row.taktRuns.length) detail.append(element('p', '実行なし', 'empty'))
  if (focused) {
    const node = [...detail.querySelectorAll('details')].find((entry) => entry.dataset.key === focused)
    node?.querySelector('summary')?.focus({ preventScroll: true })
  }
}

/** @param {GroupedRow} entry */
function renderTask({ row, group, summary, cleanupCandidate }) {
  const button = element('button', undefined, 'task')
  button.type = 'button'
  button.dataset.key = row.key
  button.setAttribute('aria-current', String(row.key === selectedKey))
  button.title = row.path
  const prefix = row.isRoot ? '★ ' : group === 'attention' ? '⚠ ' : group === 'active' ? '▶ ' : group === 'recent' ? '✓ ' : ''
  button.append(element('strong', `${prefix}${row.name}${row.branch ? `（${row.branch}）` : ''}`, 'task-name'))
  const age = snapshot && row.lastActivityAt != null ? `${duration(Math.max(0, snapshot.updatedAt - row.lastActivityAt))}前` : ''
  button.append(element('small', [row.kind, cleanupCandidate ? '片付けの候補' : '', age].filter(Boolean).join(' · ')))
  const { agent, run, goalCount, runCount } = summary
  const activeStep = run?.step ? ` ${run.step}${run.position ? `（${run.position}/${run.total}）` : ''}` : ''
  const label = [agent ? agentLabel(agent) : '',
    run ? `ols ${goalCount} · TAKT ${runCount} · ${RUN_LABELS[run.kind] ?? run.kind}${activeStep}` : '',
    row.pr ? prLabel(row.pr) : ''].filter(Boolean).join(' · ')
  if (label) button.append(element('span', label, 'task-summary'))
  button.addEventListener('click', () => select(row.key))
  taskButtons.set(row.key, button)
  return button
}

/** @param {string | undefined} key */
function select(key) {
  if (!snapshot) return
  if (selectedKey !== undefined) taskButtons.get(selectedKey)?.setAttribute('aria-current', 'false')
  selectedKey = key
  if (key !== undefined) taskButtons.get(key)?.setAttribute('aria-current', 'true')
  const entries = [...snapshot.pinned, ...snapshot.groups.flatMap(({ rows }) => rows)]
  renderDetail(entries.find(({ row }) => row.key === key)?.row)
}

function renderErrors() {
  const requestError = connection.currentError()
  const items = (snapshot?.errors ?? []).map(({ source, message }) => element('li', `${source}: ${message}`))
  if (requestError !== undefined) items.push(element('li', requestError instanceof Error ? requestError.message : String(requestError)))
  errors.replaceChildren(...items)
  errors.hidden = items.length === 0
}

function render() {
  if (!snapshot) return
  const visible = visibleRows(snapshot, scope ?? snapshot.defaultScope, cleanupOnly)
  if (!selectedKey || !visible.keys.includes(selectedKey)) selectedKey = visible.keys[0]
  const active = document.activeElement
  const focusedKey = active instanceof HTMLButtonElement && tasks.contains(active) ? active.dataset.key : undefined
  const cleanupFocused = active?.id === 'cleanup-only'
  attention.textContent = `要対応 ${visible.attention}`
  attention.classList.toggle('attention', visible.attention > 0)
  const windows = snapshot.quota?.windows
  const limits = [windows?.['5h'] ? `5h ${windows['5h'].pct}%` : '', windows?.week ? `週 ${windows.week.pct}%` : ''].filter(Boolean)
  quota.textContent = limits.length ? limits.join(' · ') : '利用制限 —'
  updated.textContent = `${timeFormat.format(snapshot.updatedAt)} 更新`
  for (const button of scopeButtons) {
    button.setAttribute('aria-pressed', String(button.getAttribute('data-scope') === (scope ?? snapshot.defaultScope)))
  }
  renderErrors()
  tasks.replaceChildren()
  tasks.setAttribute('aria-busy', 'false')
  taskButtons.clear()
  for (const entry of visible.pinned) tasks.append(renderTask(entry))
  for (const { group, rows } of visible.groups) {
    const section = element('section', undefined, 'group')
    const title = element('div', undefined, 'group-title')
    title.append(element('h2', GROUP_LABELS[group]))
    if (group === 'idle') {
      const label = element('label')
      const check = element('input')
      check.type = 'checkbox'
      check.id = 'cleanup-only'
      check.checked = cleanupOnly
      check.addEventListener('change', () => { cleanupOnly = check.checked; render() })
      label.append(check, '片付けの候補だけ')
      title.append(label)
    }
    section.append(title, ...rows.map(renderTask))
    tasks.append(section)
  }
  if (!visible.keys.length) tasks.append(element('p', '表示するワークツリーなし', 'empty'))
  select(selectedKey)
  if (cleanupFocused) required('cleanup-only').focus({ preventScroll: true })
  else if (focusedKey !== undefined) {
    const key = focusTarget(visible.keys, focusedKey, selectedKey)
    if (key !== undefined) taskButtons.get(key)?.focus({ preventScroll: true })
  }
}

orca.document?.onDidChange(() => {
  // The document opens the board; all display data comes from the worker.
})

const connection = connectBoard(orca, (value) => {
  snapshot = value
  render()
}, () => {
  renderErrors()
  if (!snapshot) tasks.replaceChildren()
  tasks.setAttribute('aria-busy', 'false')
}, window)

refreshButton.addEventListener('click', () => { void connection.refresh() })
for (const button of scopeButtons) {
  button.addEventListener('click', () => {
    const value = button.getAttribute('data-scope')
    if (value === 'all' || value === 'work' || value === 'private') scope = value
    render()
  })
}
tasks.addEventListener('keydown', (event) => {
  if (!snapshot || !(event.target instanceof HTMLButtonElement) || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
  event.preventDefault()
  const { keys } = visibleRows(snapshot, scope ?? snapshot.defaultScope, cleanupOnly)
  const key = moveSelection(keys, event.target.dataset.key, event.key === 'ArrowUp' ? -1 : 1)
  select(key)
  if (key) taskButtons.get(key)?.focus()
})
window.addEventListener('pagehide', () => connection.dispose(), { once: true })
