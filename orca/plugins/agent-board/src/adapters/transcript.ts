// Reads a Claude Code session's conversation from its transcript (a JSONL file Claude Code appends to as it works),
// so a tile can show each tool with its input and result as soon as it is written. Orca does not say where the
// transcript is: bin/agent-state, run by Claude Code's hooks, writes the path for each Orca pane
// (record_board_transcript; change both together). The transcript's lines are Claude Code's own format, not a
// published one: anything this reader does not know is skipped, and with no link or no readable file the board
// reads the conversation through Orca instead.
import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { readOptional } from './files'
import type { Conversation, ConversationMessage, ToolStep } from '../protocol'

const FIRST_READ_BYTES = 512 * 1024
const MAX_READ_BYTES = 16 * 1024 * 1024
const DETAIL_LENGTH = 100

export function transcriptLinkPath(home: string, paneKey: string) {
  return join(home, '.local/state/agent-board/transcripts', `${createHash('sha256').update(paneKey).digest('hex').slice(0, 32)}.json`)
}

/** The transcript recorded for the pane, when it is a .jsonl file in the home folder. */
export async function readTranscriptLink(home: string, paneKey: string): Promise<string | null> {
  const text = await readOptional(transcriptLinkPath(home, paneKey))
  if (text === null) return null
  let link: unknown
  try {
    link = JSON.parse(text)
  } catch {
    return null
  }
  const { paneKey: key, transcriptPath: path } = (typeof link === 'object' && link !== null ? link : {}) as Record<string, unknown>
  if (key !== paneKey || typeof path !== 'string' || !isAbsolute(path) || !path.endsWith('.jsonl')) return null
  const inside = relative(home, path)
  return inside && !inside.startsWith(`..${sep}`) && inside !== '..' && !isAbsolute(inside) ? path : null
}

type Line = Record<string, unknown>
const record = (value: unknown): Line => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Line : {}
const text = (value: unknown) => typeof value === 'string' ? value : ''

function oneLine(value: string, length = DETAIL_LENGTH) {
  const line = value.split('\n').map((part) => part.trim()).find(Boolean) ?? ''
  return line.length > length ? `${line.slice(0, length - 1)}…` : line
}

function shownPath(path: string, cwd: string) {
  if (!cwd || !isAbsolute(path)) return path
  const inside = relative(cwd, path)
  return inside && !inside.startsWith('..') && !isAbsolute(inside) ? inside : path
}

/** What Claude Code puts in the parentheses after a tool's name. */
export function toolDetail(name: string, input: unknown, cwd = ''): string | null {
  const values = record(input)
  const pick = (...keys: string[]) => keys.map((key) => values[key]).find((value) => typeof value === 'string' && value.trim())
  const path = pick('file_path', 'notebook_path', 'path')
  let detail: unknown
  switch (name) {
    case 'Bash': detail = pick('command'); break
    case 'Read': case 'Write': case 'Edit': case 'MultiEdit': case 'NotebookEdit':
      detail = typeof path === 'string' ? shownPath(path, cwd) : undefined; break
    case 'Grep': case 'Glob': detail = pick('pattern'); break
    case 'WebFetch': detail = pick('url'); break
    case 'WebSearch': case 'ToolSearch': detail = pick('query'); break
    case 'Agent': case 'Task': detail = pick('description', 'subagent_type'); break
    case 'Skill': detail = pick('skill'); break
    default: detail = Object.values(values).find((value) => typeof value === 'string' && value.trim())
  }
  return typeof detail === 'string' ? oneLine(detail) || null : null
}

/** mcp__server__tool → server:tool. */
export function toolName(name: string) {
  const match = /^mcp__(.+?)__(.+)$/.exec(name)
  return match ? `${match[1]}:${match[2]}` : name
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => {
    const block = record(part)
    return block.type === 'text' ? text(block.text) : block.type === 'image' ? '［画像］' : ''
  }).join('\n')
}

/** The short result Claude Code shows under a tool (⎿ …); null when there is nothing worth a line. */
export function resultSummary(name: string, content: unknown, failed: boolean): string | null {
  const output = resultText(content)
  const lines = output.split('\n').filter((line) => line.trim())
  if (failed) return oneLine(output) || 'エラー'
  if (!lines.length) return null
  switch (name) {
    case 'Read': return `${lines.length} 行`
    case 'Write': case 'Edit': case 'MultiEdit': case 'NotebookEdit': case 'TodoWrite': return null
    default: return lines.length > 1 ? `${oneLine(lines[0])}（ほか ${lines.length - 1} 行）` : oneLine(lines[0])
  }
}

/** The words of a user line worth showing, or null for what Claude Code itself adds (command output, reminders). */
function userText(content: unknown): string | null {
  const raw = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((part) => {
      const block = record(part)
      return block.type === 'text' ? text(block.text) : block.type === 'image' ? '［画像］' : ''
    }).filter(Boolean).join('\n') : ''
  const value = raw.trim()
  if (!value) return null
  const bash = /^<bash-input>([\s\S]*?)<\/bash-input>/.exec(value)
  if (bash) return `! ${bash[1].trim()}`
  const command = /<command-name>([\s\S]*?)<\/command-name>/.exec(value)
  if (command) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(value)?.[1].trim()
    return [command[1].trim(), args].filter(Boolean).join(' ')
  }
  if (value.startsWith('<')) return null
  return value
}

const INTERRUPTED = /^\[Request interrupted by user/

/** Turns transcript lines into messages: one per message of the model (Claude Code writes a line per content block),
 * with each tool's result attached to its step. state is working while the last turn has not ended. */
export function parseTranscript(lines: string[]): { messages: ConversationMessage[]; state: 'working' | 'done' | null } {
  const messages: ConversationMessage[] = []
  const steps = new Map<string, ToolStep>()
  let lastId: string | null = null
  let ended: boolean | null = null
  for (const line of lines) {
    if (!line.startsWith('{')) continue
    let entry: Line
    try {
      entry = record(JSON.parse(line))
    } catch {
      continue
    }
    if ((entry.type !== 'user' && entry.type !== 'assistant') || entry.isSidechain === true || entry.isMeta === true) continue
    const message = record(entry.message)
    const at = Date.parse(text(entry.timestamp))
    const when = Number.isFinite(at) ? { at } : {}
    const content = message.content
    if (entry.type === 'assistant') {
      const id = text(message.id) || null
      const blocks = Array.isArray(content) ? content.map(record) : []
      let current = messages.at(-1)
      if (!current || current.role !== 'assistant' || id === null || id !== lastId) {
        current = { role: 'assistant', text: '', ...when }
        messages.push(current)
      }
      lastId = id
      for (const block of blocks) {
        if (block.type === 'text' && text(block.text).trim()) {
          current.text = current.text ? `${current.text}\n\n${text(block.text)}` : text(block.text)
        } else if (block.type === 'tool_use') {
          const name = text(block.name)
          const step: ToolStep = { name: toolName(name), detail: toolDetail(name, block.input, text(entry.cwd)), result: null }
          ;(current.steps ??= []).push(step)
          ;(current.tools ??= []).push(step.name)
          if (typeof block.id === 'string') steps.set(block.id, step)
        }
      }
      ended = message.stop_reason === 'end_turn' || message.stop_reason === 'stop_sequence' || message.stop_reason === 'max_tokens'
      continue
    }
    const blocks = Array.isArray(content) ? content.map(record) : []
    const results = blocks.filter((block) => block.type === 'tool_result')
    if (results.length) {
      for (const block of results) {
        const step = steps.get(text(block.tool_use_id))
        if (!step) continue
        const failed = block.is_error === true
        step.result = resultSummary(step.name, block.content, failed)
        step.done = true
        if (failed) step.failed = true
      }
      ended = false
      continue
    }
    const words = userText(content)
    if (words === null) continue
    if (INTERRUPTED.test(words)) {
      ended = true
      continue
    }
    messages.push({ role: 'user', text: words, ...when })
    lastId = null
    ended = false
  }
  // Drop messages of the model with nothing to show (only thinking).
  const shown = messages.filter((message) => message.role === 'user' || message.text.trim() || message.steps?.length)
  return { messages: shown, state: ended === null ? null : ended ? 'done' : 'working' }
}

/** The newest `limit` messages of the transcript, reading back from its end only as far as needed. */
export async function readTranscript(path: string, limit: number): Promise<Conversation | null> {
  let file
  try {
    file = await open(path, 'r')
  } catch {
    return null
  }
  try {
    const { size } = await file.stat()
    let bytes = FIRST_READ_BYTES
    for (;;) {
      const start = Math.max(0, size - bytes)
      const buffer = Buffer.alloc(size - start)
      await file.read(buffer, 0, buffer.length, start)
      const lines = buffer.toString('utf8').split('\n')
      // A read from the middle starts inside a line.
      if (start > 0) lines.shift()
      const { messages, state } = parseTranscript(lines)
      if (messages.length > limit || start === 0 || bytes >= MAX_READ_BYTES) {
        const entries = messages.slice(-limit)
        return { entries, items: entries, state, limited: messages.length > limit || start > 0, source: 'transcript' }
      }
      bytes *= 4
    }
  } finally {
    await file.close()
  }
}

/** The conversation of the Claude Code session in an Orca pane, from its transcript; null when it cannot be read. */
export async function readPaneTranscript(home: string, paneKey: string, limit: number): Promise<Conversation | null> {
  const path = await readTranscriptLink(home, paneKey)
  return path ? readTranscript(path, limit) : null
}
