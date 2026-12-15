import { targetKey } from './tiles.js'

/** @typedef {import('./protocol').ConversationMessage} ConversationMessage */
/** @typedef {import('./protocol').StepLogEntry} StepLogEntry */

export const AGENT_LABELS = { working: '作業中', waiting: '返事待ち', permission: '許可待ち', done: '完了', unknown: '状態不明' }

/** @param {import('./tiles.js').Target[]} targets */
export function targetLabels(targets) {
  const labels = targets.map((target) => {
    if (target.kind === 'takt') return `TAKT ${target.run.name} · ${target.run.progress?.current?.step ?? 'ステップ不明'}`
    const { agent, state, title } = target.agent
    const channel = target.kind === 'chat' ? 'チャット' : 'ターミナル'
    return [agent ?? '種類不明', channel, AGENT_LABELS[state], title?.trim()].filter(Boolean).join(' · ')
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

/** @param {Pick<ReturnType<typeof import('./tiles.js').resolveSelection>, 'target' | 'row' | 'number' | 'targetError'>} selection
 * @param {ReadonlyMap<string, string>} labels */
export function selectedTargetLabel({ target, row, number, targetError }, labels) {
  if (!row) return targetError ?? '送り先を選んでください'
  const recipient = target ? labels.get(targetKey(target)) : targetError ?? '選べる相手がいません'
  const title = number === 0 ? overallTitle(row.name) : `［${number}］ ${row.name}`
  return `送り先 ${title} → ${recipient}`
}

/** @param {string} rootName */
export function overallTitle(rootName) {
  return `全体の進捗 · ${rootName}`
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

/** @param {Document} doc @param {ConversationMessage[]} messages */
export function renderConversation(doc, messages) {
  const list = element(doc, 'ol', undefined, 'history-list')
  for (const { role, text } of messages) {
    const item = element(doc, 'li', undefined, 'history-message')
    item.append(element(doc, 'strong', role === 'user' ? 'あなた' : 'エージェント'),
      element(doc, 'p', text))
    list.append(item)
  }
  return list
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
export function renderHistory(doc, history) {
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
    const { entries } = history.feed.current()
    if (entries.length) result.append(renderConversation(doc, entries))
    else if (loaded) result.append(element(doc, 'p', '発言はありません', 'empty'))
  } else {
    const { entries } = history.feed.current()
    if (entries.length) result.append(renderStepLog(doc, entries))
    else if (loaded) result.append(element(doc, 'p', 'ステップの記録はありません', 'empty'))
  }
  return result
}
