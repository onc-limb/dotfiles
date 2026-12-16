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

/** @typedef {{kind: 'user' | 'answer', text: string} | {kind: 'progress', steps: {text: string, tools: string[]}[], working: boolean}} ChatBlock */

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
    const step = { text: message.text.trim(), tools: message.tools ?? [] }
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
      const tools = toolSummary(block.steps.flatMap(({ tools }) => tools))
      if (tools) head.append(element(doc, 'span', tools, 'chat-tools'))
      item.append(head)
      for (const { text } of block.steps) if (text) item.append(element(doc, 'p', text, 'chat-note'))
      if (block.working) item.dataset.working = 'true'
      list.append(item)
      continue
    }
    const item = element(doc, 'li', undefined, block.kind === 'user' ? 'chat-user' : 'chat-answer')
    const bubble = element(doc, 'div', undefined, 'chat-bubble')
    bubble.append(element(doc, 'span', block.kind === 'user' ? 'あなた' : 'エージェント', 'chat-label'),
      block.kind === 'user' ? element(doc, 'p', block.text) : renderMarkdown(doc, block.text))
    item.append(bubble)
    list.append(item)
  }
  // While the agent works on its turn, a moving mark at the end shows that it is not waiting for you.
  if (state === 'working' && agentWorking) list.append(thinkingMark(doc))
  return list
}

/** The mark of an agent at work: a turning star and 考え中…, as Claude Code shows it.
 * @param {Document} doc */
export function thinkingMark(doc) {
  const item = element(doc, 'li', undefined, 'chat-thinking')
  item.setAttribute('role', 'status')
  const spinner = element(doc, 'span', '✻', 'spinner')
  spinner.setAttribute('aria-hidden', 'true')
  item.append(spinner, element(doc, 'span', '考え中…', 'chat-thinking-label'))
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
