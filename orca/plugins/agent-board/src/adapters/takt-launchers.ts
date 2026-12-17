import { isAbsolute, join } from 'node:path'
import type { TaktLauncher } from '../protocol'
import { isIsoTimestamp, parseJson } from './exec'
import { readJsonRecords } from './files'

class InvalidLauncherFieldsError extends Error {
  constructor() {
    super('TAKT launcher record has missing or invalid fields')
    this.name = 'InvalidLauncherFieldsError'
  }
}

export function launcherDirectory(home: string, env: NodeJS.ProcessEnv) {
  return env.AGENT_BOARD_TAKT_LAUNCHER_DIR || join(home, '.local', 'state', 'agent-board', 'takt-launchers')
}

export function parseLauncher(text: string): TaktLauncher {
  const value = parseJson(text, 'TAKT launcher record')
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new InvalidLauncherFieldsError()
  const { paneKey, terminalHandle, projectPath, worktreePath, pid, startedAt, endedAt } = value as Record<string, unknown>
  if (typeof paneKey !== 'string' || !paneKey.trim() || (terminalHandle !== null && typeof terminalHandle !== 'string') ||
      typeof projectPath !== 'string' || !isAbsolute(projectPath) || typeof pid !== 'number' ||
      (worktreePath !== undefined && (typeof worktreePath !== 'string' || !isAbsolute(worktreePath))) ||
      !Number.isSafeInteger(pid) || pid <= 0 || !isIsoTimestamp(startedAt) ||
      (endedAt !== null && !isIsoTimestamp(endedAt))) throw new InvalidLauncherFieldsError()
  return { paneKey, terminalHandle, projectPath, ...(typeof worktreePath === 'string' ? { worktreePath } : {}), pid, startedAt, endedAt }
}

export function listLaunchers(home: string, env: NodeJS.ProcessEnv, onSkip: (file: string, error: unknown) => void) {
  return readJsonRecords(launcherDirectory(home, env), parseLauncher, onSkip)
}
