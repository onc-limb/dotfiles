import { isAbsolute, join } from 'node:path'
import type { TaskLedger } from '../protocol'
import { isIsoTimestamp, parseJson } from './exec'
import { readJsonRecords, statOptional } from './files'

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
  const { paneKey, terminalHandle, root, project, slug, name, worktreePath, branch, agent, createdAt, endedAt = null } =
    value as Record<string, unknown>
  if (typeof paneKey !== 'string' || !paneKey || typeof terminalHandle !== 'string' || !terminalHandle ||
      typeof root !== 'string' || !isAbsolute(root) || typeof project !== 'string' || !project ||
      typeof slug !== 'string' || !slug || typeof name !== 'string' ||
      typeof worktreePath !== 'string' || !isAbsolute(worktreePath) || (branch !== null && typeof branch !== 'string') ||
      (agent !== 'claude' && agent !== 'codex') || !isIsoTimestamp(createdAt) ||
      (endedAt !== null && !isIsoTimestamp(endedAt))) {
    throw new InvalidLedgerFieldsError()
  }
  return { paneKey, terminalHandle, root, project, slug, name, worktreePath, branch, agent, createdAt, endedAt }
}

export async function listLedgers(
  home: string, env: NodeJS.ProcessEnv, onSkip: (file: string, error: unknown) => void
): Promise<TaskLedger[]> {
  return readJsonRecords(ledgerDirectory(home, env), async (text) => {
    const ledger = parseLedger(text)
    return (await statOptional(ledger.worktreePath))?.isDirectory() ? ledger : null
  }, onSkip)
}
