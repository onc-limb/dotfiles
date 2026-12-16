import { targetKey } from './tiles.js'
import { mainlinePosition } from './run-state.js'
import { renderMarkdown } from './markdown.js'

/** @typedef {import('./protocol').ConversationMessage} ConversationMessage */
/** @typedef {import('./protocol').StepLogEntry} StepLogEntry */

export const SHORT_NAME_LENGTH = 20

/** A name short enough for one line: the first sentence of the first line, cut at SHORT_NAME_LENGTH characters.
 * Orca names a conversation after its first message, which can run to a paragraph.
 * @param {string | null | undefined} text */
export function shortTitle(text) {
  const line = (text ?? '').split(/\r?\n/).map((part) => part.trim()).find(Boolean) ?? ''
  const end = line.search(/[。．！？]/)
  const sentence = Array.from((end > 0 ? line.slice(0, end) : line).trim())
  return sentence.length > SHORT_NAME_LENGTH ? `${sentence.slice(0, SHORT_NAME_LENGTH - 1).join('').trimEnd()}…` : sentence.join('')
}

/** The name a tile shows: the one given on the board, or else the short form of the name it came with.
 * @param {{key: string, name: string}} row @param {ReadonlyMap<string, string>} [names] */
export function tileName(row, names) {
  return names?.get(row.key) ?? (shortTitle(row.name) || 'エージェント')
}

export const AGENT_LABELS = { working: '作業中', waiting: '返事待ち', permission: '許可待ち', done: '完了', unknown: '状態不明' }

/** @param {import('./tiles.js').Target[]} targets */
export function targetLabels(targets) {
  const labels = targets.map((target) => {
    if (target.kind === 'takt') return `TAKT ${target.run.name} · ${target.run.progress?.current?.step ?? 'ステップ不明'}`
    const { agent, state, title } = target.agent
    const channel = target.kind === 'chat' ? 'チャット' : 'ターミナル'
    return [agent ?? '種類不明', channel, AGENT_LABELS[state], shortTitle(title)].filter(Boolean).join(' · ')
  })
  const counts = new Map()
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1)
  const preferred = targets.map((target, index) => {
    const label = labels[index]
    const identifier = target.kind === 'takt' ? target.runSlug : target.orcaSessionId ?? target.paneKey
    const needsIdentifier = counts.get(label) > 1 || (target.kind !== 'takt' && !target.agent.title?.trim())
    const withIdentifier = `${label} · ${identifier}`
    return { label: needsIdentifier ? withIdentifier : label, withIdentifier }
  })
  const reserved = new Set(preferred.map(({ label }) => label))
  const assigned = new Set()
  return new Map(preferred.map(({ label, withIdentifier }, index) => {
    let unique = label
    if (assigned.has(unique)) {
      unique = withIdentifier
      for (let number = 2; reserved.has(unique) || assigned.has(unique); number += 1) {
        unique = `${withIdentifier} · ${number}`
      }
    }
    assigned.add(unique)
    return [targetKey(targets[index]), unique]
  }))
}

/** The recipient line: the tile's number and name, and which of its agents only when it has more than one.
 * @param {Pick<ReturnType<typeof import('./tiles.js').resolveSelection>, 'target' | 'row' | 'number' | 'targetError' | 'candidates'>} selection
 * @param {ReadonlyMap<string, string>} labels @param {ReadonlyMap<string, string>} [names] */
export function selectedTargetLabel({ target, row, number, targetError, candidates }, labels, names) {
  if (!row) return targetError ?? '送り先を選んでください'
  const name = tileName(row, names)
  if (target && candidates.length === 1) return `送り先 ［${number}］ ${name}`
  const recipient = target ? labels.get(targetKey(target)) : targetError ?? '選べる相手がいません'
  return `送り先 ［${number}］ ${name} → ${recipient}`
}

/** @type {Record<string, string>} */
export const RUN_LABELS = { running: '実行中', pending: '待ち', completed: '完了', failed: '失敗', exceeded: '上限', pr_failed: 'PR 作成失敗', aborted: '中断' }

// From this many lines of child agents and TAKT runs, a tile's heading folds them into one line.
export const FOLD_PROGRESS_LINES = 3

/** Which lines of child agents and TAKT runs a heading shows: what is moving (a working agent, a running run) always
 * shows; from FOLD_PROGRESS_LINES lines, the rest folds into one line.
 * @param {{state: string}[]} children @param {{kind: string}[]} runs
 * @returns {{moving: boolean[], fold: boolean}} moving: for each line, children first, then runs */
export function progressFold(children, runs) {
  const moving = [...children.map(({ state }) => state === 'working'), ...runs.map(({ kind }) => kind === 'running')]
  return { moving, fold: moving.length >= FOLD_PROGRESS_LINES && moving.some((value) => !value) }
}

/** The one line of folded progress: how many, and how many in each state, in the order first seen.
 * @param {{state: keyof typeof AGENT_LABELS}[]} children @param {{kind: string}[]} runs */
export function progressSummary(children, runs) {
  const counts = new Map()
  for (const label of [...children.map(({ state }) => AGENT_LABELS[state] ?? state),
    ...runs.map(({ kind }) => RUN_LABELS[/** @type {keyof typeof RUN_LABELS} */ (kind)] ?? kind)]) {
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  return [`進捗 ${children.length + runs.length} 件`, ...[...counts].map(([label, count]) => `${label} ${count}`)].join(' · ')
}

/** @param {import('./protocol').PullRequest | null} pr @param {string | null} [url] */
export function prLabel(pr, url) {
  if (!pr) return url ? 'PR 状態不明' : 'PR —'
  return ['PR', pr.draft && pr.state === 'open' ? 'draft' : pr.state,
    pr.checks === 'failure' ? 'CI 失敗' : pr.checks === 'pending' ? 'CI 実行中' : '',
    pr.changesRequested ? '変更要求' : ''].filter(Boolean).join(' ')
}

/** @param {import('./protocol').GitStatus | null} git */
export function gitLabel(git) {
  if (!git) return 'git 状態不明'
  return [git.dirty ? '未コミットあり' : '変更なし',
    git.unpushed === null ? '未 push 不明' : `未 push ${git.unpushed}`].join(' · ')
}

/** @param {number} milliseconds */
export function duration(milliseconds) {
  const minutes = Math.floor(milliseconds / 60_000)
  if (minutes < 1) return `${Math.floor(milliseconds / 1000)} 秒`
  if (minutes < 60) return `${minutes} 分`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours} 時間 ${minutes % 60} 分` : `${Math.floor(hours / 24)} 日 ${hours % 24} 時間`
}

/** @param {import('./protocol').Agent} agent */
export function childAgentLine(agent) {
  return [agent.agent ?? '種類不明', AGENT_LABELS[agent.state], agent.title?.trim() || 'エージェント'].join(' · ')
}

/** @param {import('./protocol').TaktRun} run */
function linkedRunPosition(run) {
  const current = mainlinePosition(run)
  const progress = run.progress
  if (current.step || !progress || progress.status === 'running') return current
  const lastDone = progress.mainline.map(({ mark }) => mark).lastIndexOf('done')
  return lastDone < 0 ? current : { ...current, step: progress.mainline[lastDone].step, position: lastDone + 1 }
}

/** @param {import('./protocol').TaktRun} run @param {import('./protocol').GoalEntry[]} goals @param {number} now */
export function linkedRunLine(run, goals, now) {
  const goal = goals.find(({ executions }) => executions.some((execution) => execution.run.key === run.key))
  const { step, position, total } = linkedRunPosition(run)
  const elapsed = run.progress?.elapsedMs ??
    (run.startedAt === null ? null : Math.max(0, (run.completedAt ?? now) - run.startedAt))
  return [goal?.gid ?? run.name, RUN_LABELS[run.kind] ?? run.kind,
    step ? `${step} ${position}/${total}` : 'ステップ不明',
    elapsed === null ? '経過時間不明' : duration(elapsed), prLabel(run.pr, run.prUrl)].join(' · ')
}

/** @param {import('./protocol').TaktRun} run */
export function runSegments(run) {
  return run.progress?.mainline.map(({ mark }) => mark) ?? []
}

/** @template {keyof HTMLElementTagNameMap} T
 * @param {Document} doc @param {T} tag @param {string} [text] @param {string} [className] */
export function element(doc, tag, text, className) {
  const node = doc.createElement(tag)
  if (text !== undefined) node.textContent = text
  if (className !== undefined) node.className = className
  return node
}

export const boardTime = new Intl.DateTimeFormat('ja', { hour: '2-digit', minute: '2-digit', second: '2-digit' })

/** @typedef {import('./protocol').ToolStep} ToolStep */
/** @typedef {{kind: 'user' | 'answer', text: string} |
 * {kind: 'progress', steps: {text: string, tools: string[], actions: ToolStep[]}[], working: boolean}} ChatBlock */

/** Turns the messages into chat blocks. A turn starts at a message of the user. In each turn the last message of the
 * agent is its answer when it has text and used no tool; the agent's other messages (tool use and the notes between)
 * are steps of work, merged into one block per run. The last turn has no answer yet while the agent is working.
 * @param {ConversationMessage[]} messages @param {string | null} [state] @returns {ChatBlock[]} */
export function chatBlocks(messages, state = null) {
  /** @type {ChatBlock[]} */
  const blocks = []
  const userIndexes = messages.flatMap(({ role }, index) => role === 'user' ? [index] : [])
  const lastUser = userIndexes.at(-1) ?? -1
  messages.forEach((message, index) => {
    if (message.role === 'user') {
      blocks.push({ kind: 'user', text: message.text })
      return
    }
    const next = messages.slice(index + 1)
    const endsTurn = next.length === 0 ? state !== 'working' : next[0].role === 'user'
    const lastOfTurn = next.length === 0 || next[0].role === 'user'
    if (lastOfTurn && endsTurn && message.text.trim() && !message.tools?.length) {
      blocks.push({ kind: 'answer', text: message.text })
      return
    }
    const previous = blocks.at(-1)
    const step = { text: message.text.trim(), tools: message.tools ?? [], actions: message.steps ?? [] }
    if (previous?.kind === 'progress') previous.steps.push(step)
    else blocks.push({ kind: 'progress', steps: [step], working: false })
  })
  const last = blocks.at(-1)
  if (state === 'working' && last?.kind === 'progress' && messages.length - 1 > lastUser) last.working = true
  return blocks
}

/** "Bash ×3 · Read" for the tools of a run of steps, in the order first used.
 * @param {string[]} tools */
export function toolSummary(tools) {
  const counts = new Map()
  for (const name of tools) counts.set(name, (counts.get(name) ?? 0) + 1)
  return [...counts].map(([name, count]) => count > 1 ? `${name} ×${count}` : name).join(' · ')
}

/** agentWorking: Orca reports the agent at work. A turn also stays open while the agent waits for permission or an
 * answer, so the thinking mark needs both.
 * @param {Document} doc @param {ConversationMessage[]} messages @param {string | null} [state] @param {boolean} [agentWorking] */
export function renderConversation(doc, messages, state = null, agentWorking = true) {
  const list = element(doc, 'ol', undefined, 'history-list chat')
  for (const block of chatBlocks(messages, state)) {
    if (block.kind === 'progress') {
      const item = element(doc, 'li', undefined, 'chat-progress')
      const head = element(doc, 'div', undefined, 'chat-progress-head')
      head.append(element(doc, 'span', block.working ? '作業中' : '作業の途中', 'chat-label'))
      const detailed = block.steps.some(({ actions }) => actions.length)
      const tools = toolSummary(block.steps.flatMap(({ tools }) => tools))
      // A transcript names each tool with its input and result; Orca names only the tools.
      if (tools && !detailed) head.append(element(doc, 'span', tools, 'chat-tools'))
      item.append(head)
      if (detailed) item.append(renderSteps(doc, block.steps, block.working))
      else for (const { text } of block.steps) if (text) item.append(element(doc, 'p', text, 'chat-note'))
      if (block.working) item.dataset.working = 'true'
      list.append(item)
      continue
    }
    const item = element(doc, 'li', undefined, block.kind === 'user' ? 'chat-user' : 'chat-answer')
    const bubble = element(doc, 'div', undefined, 'chat-bubble')
    // The user's own words need no name: the blue bubble on the right is theirs.
    if (block.kind === 'user') bubble.append(element(doc, 'p', block.text))
    else bubble.append(element(doc, 'span', 'エージェント', 'chat-label'), renderMarkdown(doc, block.text))
    item.append(bubble)
    list.append(item)
  }
  // While the agent works on its turn, a moving mark at the end shows that it is not waiting for you.
  if (state === 'working' && agentWorking) {
    const since = [...messages].reverse().find((message) => message.role === 'user')?.at
    list.append(thinkingMark(doc, since))
  }
  return list
}

// A long run of work shows its newest steps; the earlier ones are counted.
export const SHOWN_STEPS = 12

/** The steps of a run of work, as Claude Code lists them: a mark, the tool and what it worked on, and under it the
 * result (⎿). The mark is green once the tool finished, red when it failed, and pulses while it runs.
 * @param {Document} doc @param {{text: string, actions: ToolStep[]}[]} steps @param {boolean} working */
export function renderSteps(doc, steps, working) {
  /** @type {({note: string} | {action: ToolStep})[]} */
  const lines = steps.flatMap(({ text, actions }) => [...(text ? [{ note: text }] : []), ...actions.map((action) => ({ action }))])
  const list = element(doc, 'ul', undefined, 'chat-steps')
  const hidden = Math.max(0, lines.length - SHOWN_STEPS)
  if (hidden) list.append(element(doc, 'li', `ほか ${hidden} 件の作業`, 'chat-steps-more'))
  for (const line of lines.slice(hidden)) {
    if ('note' in line) {
      list.append(element(doc, 'li', line.note, 'chat-note'))
      continue
    }
    const { action } = line
    const item = element(doc, 'li', undefined, 'chat-step')
    // A tool without its result yet still runs while the turn goes on (parallel tools can run together).
    item.dataset.status = action.failed ? 'failed' : action.done || !working ? 'done' : 'running'
    const call = element(doc, 'div', undefined, 'chat-step-call')
    const mark = element(doc, 'span', '⏺', 'chat-step-mark')
    mark.setAttribute('aria-hidden', 'true')
    call.append(mark, element(doc, 'span', action.name, 'chat-step-name'))
    if (action.detail) call.append(element(doc, 'span', `(${action.detail})`, 'chat-step-detail'))
    item.append(call)
    if (action.result) item.append(element(doc, 'div', `⎿ ${action.result}`, 'chat-step-result'))
    list.append(item)
  }
  return list
}

/** 考え中… with the time since the turn began, as Claude Code counts it: (12s), (3m 5s), (1h 2m).
 * @param {number | undefined} since @param {number} now */
export function thinkingLabel(since, now) {
  if (since === undefined || !Number.isFinite(since)) return '考え中…'
  const seconds = Math.max(0, Math.floor((now - since) / 1000))
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const spent = hours ? `${hours}h ${minutes}m` : minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`
  return `考え中… (${spent})`
}

/** The mark of an agent at work: a turning star and 考え中…, as Claude Code shows it. With the time the turn began, the
 * board counts the time up (data-since).
 * @param {Document} doc @param {number} [since] @param {number} [now] */
export function thinkingMark(doc, since, now = Date.now()) {
  const item = element(doc, 'li', undefined, 'chat-thinking')
  item.setAttribute('role', 'status')
  const spinner = element(doc, 'span', '✻', 'spinner')
  spinner.setAttribute('aria-hidden', 'true')
  const label = element(doc, 'span', thinkingLabel(since, now), 'chat-thinking-label')
  if (since !== undefined && Number.isFinite(since)) label.dataset.since = String(since)
  item.append(spinner, label)
  return item
}

/** @param {Document} doc @param {StepLogEntry[]} entries */
export function renderStepLog(doc, entries) {
  const list = element(doc, 'ol', undefined, 'history-list')
  for (const { at, step, kind, status } of entries) {
    const summary = kind === 'start' ? '開始' : `完了${status ? `（${status}）` : ''}`
    list.append(element(doc, 'li', `${boardTime.format(at)} ${step} ${summary}`))
  }
  return list
}

/** @param {Document} doc @param {ReturnType<ReturnType<typeof import('./feeds.js').createTileFeeds>['get']>} history */
export function renderHistory(doc, history, agentWorking = true) {
  if (!history || history.kind === 'unavailable') {
    return element(doc, 'p', history?.terminal ? 'ターミナルのやり取りを取得できません' : '表示できるやり取りはありません', 'empty')
  }
  const result = element(doc, 'div')
  const { error, loaded } = history.feed.current()
  if (error) {
    const label = history.kind === 'steps' ? 'ステップの歩み' : history.terminal ? 'ターミナルのやり取り' : 'やり取り'
    result.append(element(doc, 'p', `${label}を取得できません（${error}）`, 'attention'))
  }
  if (!loaded && !error) result.append(element(doc, 'p', '読み込み中…', 'empty'))
  if (history.kind === 'conversation') {
    const { entries, state } = history.feed.current()
    if (entries.length) result.append(renderConversation(doc, entries, state ?? null, agentWorking))
    else if (loaded) result.append(element(doc, 'p', '発言はありません', 'empty'))
  } else {
    const { entries } = history.feed.current()
    if (entries.length) result.append(renderStepLog(doc, entries))
    else if (loaded) result.append(element(doc, 'p', 'ステップの記録はありません', 'empty'))
  }
  return result
}

/** A Claude Code terminal's permission prompt or question, with a button for each choice. A multi-select toggles its
 * options and moves on with 次へ; several questions move on by themselves after each answer.
 * @param {Document} doc @param {import('./protocol').TerminalDialog} dialog
 * @param {{busy: boolean, message: string | null, onAnswer: (answer: import('./protocol').DialogAnswer) => void}} options */
export function renderDialog(doc, dialog, { busy, message, onAnswer }) {
  const node = element(doc, 'section', undefined, 'tile-dialog')
  node.dataset.kind = dialog.kind
  node.setAttribute('aria-label', dialog.kind === 'permission' ? '許可の確認' : '質問')
  const head = element(doc, 'div', undefined, 'dialog-head')
  head.append(element(doc, 'span', dialog.kind === 'permission' ? '許可の確認' : '質問', 'dialog-kind'))
  if (dialog.title) head.append(element(doc, 'span', dialog.title, 'dialog-title'))
  if (dialog.tabs.length) {
    const tabs = element(doc, 'span', undefined, 'dialog-tabs')
    tabs.append(...dialog.tabs.map(({ label, done }) => element(doc, 'span', done ? `${label} ✔` : label, 'dialog-tab')))
    head.append(tabs)
  }
  node.append(head)
  if (dialog.body.length) {
    const body = element(doc, 'div', undefined, 'dialog-body')
    body.append(...dialog.body.map((line) => element(doc, 'div', line)))
    node.append(body)
  }
  if (dialog.prompt) node.append(element(doc, 'p', dialog.prompt, 'dialog-prompt'))
  /** @param {HTMLButtonElement} button @param {import('./protocol').DialogAnswer} answer */
  const answerOn = (button, answer) => {
    button.type = 'button'
    button.disabled = busy
    button.addEventListener('click', (event) => {
      event.stopPropagation()
      onAnswer(answer)
    })
    button.addEventListener('dblclick', (event) => event.stopPropagation())
    return button
  }
  const choices = element(doc, 'div', undefined, 'dialog-options')
  for (const option of dialog.options) {
    const box = option.checked === undefined ? '' : option.checked ? '☑ ' : '☐ '
    const button = answerOn(element(doc, 'button', undefined, 'dialog-option'), option.number)
    button.append(element(doc, 'span', `${option.number}. ${box}${option.label}`, 'dialog-option-label'))
    if (option.description) button.append(element(doc, 'span', option.description, 'dialog-option-description'))
    if (option.checked) button.dataset.checked = 'true'
    choices.append(button)
  }
  node.append(choices)
  const controls = element(doc, 'div', undefined, 'dialog-controls')
  if (dialog.canMove) controls.append(answerOn(element(doc, 'button', '次へ →', 'dialog-next'), 'next'))
  controls.append(answerOn(element(doc, 'button', 'キャンセル（esc）', 'dialog-cancel'), 'cancel'))
  if (busy) controls.append(element(doc, 'span', '送っています…', 'dialog-status'))
  else if (message) controls.append(element(doc, 'span', message, 'dialog-status attention'))
  node.append(controls)
  return node
}

/** Names the newest message of a conversation: a new message of the person or the agent, or the agent's words
 * appearing in its newest message, gives a new key; a tool's result arriving in the same message does not.
 * @param {ConversationMessage[]} entries */
export function newestMessageKey(entries) {
  const last = entries.at(-1)
  if (!last) return null
  return JSON.stringify([entries.length, last.role, last.at ?? null, last.text.slice(0, 80), last.steps?.length ?? last.tools?.length ?? 0])
}

/** How long a message sent from the board stays drawn at the end of its conversation while the conversation does not
 * show it yet; past that the conversation alone is shown. */
export const PENDING_SEND_MS = 30_000

/** @typedef {{text: string, at: number, baseline: number}} PendingSend */

/** How many of the person's messages in a conversation read as this text, so a send counts as shown once one more does.
 * @param {import('./protocol').ConversationMessage[]} entries @param {string} text */
export function sentCount(entries, text) {
  const words = text.replace(/\s+/g, ' ').trim()
  return entries.filter(({ role, text }) => role === 'user' && text.replace(/\s+/g, ' ').trim() === words).length
}

/** The sends still to draw: not yet in the conversation and not too old.
 * @param {PendingSend[]} pending @param {import('./protocol').ConversationMessage[]} entries @param {number} now */
export function stillPending(pending, entries, now) {
  return pending.filter(({ text, at, baseline }) => now - at < PENDING_SEND_MS && sentCount(entries, text) <= baseline)
}

/** Messages sent from the board that the conversation does not show yet, drawn at its end as the person's bubbles.
 * @param {Document} doc @param {PendingSend[]} pending */
export function renderPendingSends(doc, pending) {
  const list = element(doc, 'ul', undefined, 'chat chat-pending')
  for (const { text } of pending) {
    const item = element(doc, 'li', undefined, 'chat-user')
    item.dataset.pending = 'true'
    const bubble = element(doc, 'div', undefined, 'chat-bubble')
    bubble.append(element(doc, 'p', text))
    item.append(bubble)
    list.append(item)
  }
  return list
}

// How many things one line under a tile's status names before it counts the rest.
export const ACTIVITY_SHOWN = 2
const wakeTime = new Intl.DateTimeFormat('ja', { hour: '2-digit', minute: '2-digit' })

/** @typedef {{kind: 'running' | 'background' | 'wakeup', title: string, items: import('./protocol').ActivityItem[],
 * more: number, note?: string}} ActivityLine */

/** The lines under a tile's status that say what its agent does besides talking: the tools it waits on (only while it
 * works; waiting for permission is not running), the work it left in the background, and when a /loop wakes it next.
 * @param {import('./protocol').Activity | undefined} activity @param {boolean} working @param {number} now
 * @returns {ActivityLine[]} */
export function activityLines(activity, working, now) {
  if (!activity) return []
  /** @type {ActivityLine[]} */
  const lines = []
  if (working && activity.running.length) {
    lines.push({ kind: 'running', title: '実行中', items: activity.running.slice(0, ACTIVITY_SHOWN),
      more: Math.max(0, activity.running.length - ACTIVITY_SHOWN) })
  }
  const background = activity.background.filter(({ until }) => until === undefined || until > now)
  if (background.length) {
    lines.push({ kind: 'background', title: `${background.length} 件`, items: background.slice(0, ACTIVITY_SHOWN),
      more: Math.max(0, background.length - ACTIVITY_SHOWN) })
  }
  if (activity.wakeup && activity.wakeup.at > now) {
    lines.push({ kind: 'wakeup', title: `次の確認 ${wakeTime.format(activity.wakeup.at)}`, items: [], more: 0,
      ...(activity.wakeup.reason ? { note: activity.wakeup.reason } : {}) })
  }
  return lines
}

/** @param {number} since @param {number} now */
export function elapsedLabel(since, now) {
  return `（${duration(Math.max(0, now - since))}）`
}

/** The activity lines of a tile; each time since a start is in a span with data-since, for the board to count up.
 * Work in the background takes a line for each thing it names, so none is cut off by the next.
 * @param {Document} doc @param {ActivityLine[]} lines @param {number} now */
export function renderActivity(doc, lines, now) {
  const box = element(doc, 'div', undefined, 'tile-activity')
  for (const line of lines) {
    const words = [...line.items.map(({ label }) => label), ...(line.more ? [`ほか ${line.more} 件`] : []), ...(line.note ? [line.note] : [])]
    const groups = line.kind === 'background' ? line.items.map((item) => [item]) : [line.items]
    groups.forEach((items, index) => {
      const row = element(doc, 'div', undefined, 'activity-line')
      row.dataset.kind = line.kind
      row.title = [line.title, ...words].join('\n')
      if (index === 0) row.append(element(doc, 'span', line.items.length || line.more ? `${line.title}：` : line.title, 'activity-title'))
      else row.dataset.continued = 'true'
      for (const item of items) {
        const part = element(doc, 'span', undefined, 'activity-item')
        part.append(element(doc, 'span', item.label))
        if (item.since !== null) {
          const since = element(doc, 'span', elapsedLabel(item.since, now), 'activity-since')
          since.dataset.since = String(item.since)
          part.append(since)
        }
        row.append(part)
      }
      if (line.more && index === groups.length - 1) row.append(element(doc, 'span', `ほか ${line.more} 件`, 'activity-item'))
      if (line.note) row.append(element(doc, 'span', `（${line.note}）`, 'activity-note'))
      box.append(row)
    })
  }
  return box
}
