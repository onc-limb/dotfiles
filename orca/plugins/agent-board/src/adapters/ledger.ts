import { isAbsolute, join } from 'node:path'
import type { TaskLedger } from '../protocol'
import { parseJson, timestamp } from './exec'
import { readDirectory, readOptional, statOptional } from './files'

class InvalidLedgerFieldsError extends Error {
  constructor() {
    super('Task ledger has missing or invalid fields')
    this.name = 'InvalidLedgerFieldsError'
  }
}

export function ledgerDirectory(home: string, env: NodeJS.ProcessEnv) {
  return env.AGENT_BOARD_LEDGER_DIR || join(home, '.local', 'state', 'agent-board', 'tasks')
}

export function parseLedger(text: string): TaskLedger {
  const value = parseJson(text, 'task ledger')
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new InvalidLedgerFieldsError()
  const { paneKey, terminalHandle, root, project, slug, name, worktreePath, branch, agent, createdAt } =
    value as Record<string, unknown>
  if (typeof paneKey !== 'string' || !paneKey || typeof terminalHandle !== 'string' || !terminalHandle ||
      typeof root !== 'string' || !isAbsolute(root) || typeof project !== 'string' || !project ||
      typeof slug !== 'string' || !slug || typeof name !== 'string' ||
      typeof worktreePath !== 'string' || !isAbsolute(worktreePath) || (branch !== null && typeof branch !== 'string') ||
      (agent !== 'claude' && agent !== 'codex') || typeof createdAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T/.test(createdAt) || timestamp(createdAt) === null) {
    throw new InvalidLedgerFieldsError()
  }
  return { paneKey, terminalHandle, root, project, slug, name, worktreePath, branch, agent, createdAt }
}

export async function listLedgers(
  home: string, env: NodeJS.ProcessEnv, onSkip: (file: string, error: unknown) => void
): Promise<TaskLedger[]> {
  const directory = ledgerDirectory(home, env)
  const entries = (await readDirectory(directory)).filter((entry) =>
    entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.json'))
  return (await Promise.all(entries.map(async ({ name }) => {
    try {
      const text = await readOptional(join(directory, name))
      if (text === null) return null
      const ledger = parseLedger(text)
      return (await statOptional(ledger.worktreePath))?.isDirectory() ? ledger : null
    } catch (error) {
      onSkip(name, error)
      return null
    }
  }))).filter((ledger) => ledger !== null)
}
