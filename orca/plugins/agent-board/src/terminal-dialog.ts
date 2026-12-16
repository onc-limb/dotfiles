// Reads the dialog Claude Code draws at the bottom of its terminal when it asks for permission or asks a question with
// choices (AskUserQuestion), from the screen text `orca terminal read --screen` gives. Claude Code accepts a choice by
// its number key alone (no Enter): a permission is decided, one question answered, a multi-select option toggled; →
// moves on to the next question or the Submit page, and Esc cancels. The screen is Claude Code's own drawing, not a
// published format: anything this reader does not recognise gives no dialog, and the person answers in the terminal.
import { createHash } from 'node:crypto'
import type { TerminalDialog, TerminalDialogOption } from './protocol'

const RULE = /^\s*─{20,}\s*$/
const DASHED = /^\s*╌{20,}\s*$/
const FOOTER = /(enter to select|space to toggle|esc to cancel)/
const OPTION = /^(❯\s*)?(\d{1,2})\.\s+(?:\[(.)\]\s+)?(.*)$/

/** The dialog at the bottom of the screen, or null when none is shown. */
export function parseTerminalDialog(screen: string[]): TerminalDialog | null {
  const lines = screen.map((line) => line.replace(/\s+$/, ''))
  // The footer is one of the last lines: the hints of the dialog's keys.
  let footer = -1
  for (let index = lines.length - 1; index >= Math.max(0, lines.length - 6); index -= 1) {
    if (FOOTER.test(lines[index])) {
      footer = index
      break
    }
  }
  if (footer < 0) return null
  let start = footer - 1
  while (start >= 0 && !RULE.test(lines[start])) start -= 1
  const region = lines.slice(start + 1, footer)
    .filter((line) => !DASHED.test(line))
    .map((line) => line.replace(/^\s*│\s?/, '').trim())
  const hints = lines[footer]

  const options: TerminalDialogOption[] = []
  const before: string[] = []
  for (const line of region) {
    const match = OPTION.exec(line)
    if (match) {
      options.push({
        number: Number(match[2]), label: match[4].trim(), description: null,
        ...(match[3] !== undefined ? { checked: match[3] === '✔' } : {}),
        ...(match[1] ? { current: true } : {})
      })
      continue
    }
    if (!line) continue
    if (!options.length) before.push(line)
    else if (line === 'Next') continue
    else {
      const last = options[options.length - 1]
      last.description = last.description ? `${last.description} ${line}` : line
    }
  }
  if (!options.length || options.some(({ number }, index) => number !== index + 1)) return null

  // A question shows `Ask · title`, or `Ask  first ✔  second  Submit` for several questions.
  let tabs: TerminalDialog['tabs'] = []
  let title: string | null = null
  const head = before[0] ?? ''
  if (/^Ask(\s|$)/.test(head)) {
    before.shift()
    const rest = head.replace(/^Ask\s*/, '')
    if (rest.startsWith('·')) title = rest.replace(/^·\s*/, '') || null
    else tabs = rest.split(/\s{2,}/).filter(Boolean).map((tab) => ({ label: tab.replace(/\s*✔$/, ''), done: /✔$/.test(tab) }))
  }
  const kind = /^Ask(\s|$)/.test(head) ? 'question' : 'permission'
  if (kind === 'permission') title = before.shift() ?? null
  const prompt = before.pop() ?? null
  const multi = /space to toggle/.test(hints)
  const id = createHash('sha256')
    .update(JSON.stringify([kind, title, prompt, before, tabs, options.map(({ label, checked }) => [label, checked ?? null])]))
    .digest('hex').slice(0, 16)
  return { id, kind, title, prompt, body: before, options, multi, tabs, canMove: multi || tabs.length > 0 }
}

/** The bytes Claude Code reads as the answer: a number key, → (next), or Esc (cancel). */
export function dialogKeys(dialog: TerminalDialog, key: number | 'next' | 'cancel'): string | null {
  if (key === 'cancel') return '\x1b'
  if (key === 'next') return dialog.canMove ? '\x1b[C' : null
  return dialog.options.some(({ number }) => number === key) && key <= 9 ? String(key) : null
}
