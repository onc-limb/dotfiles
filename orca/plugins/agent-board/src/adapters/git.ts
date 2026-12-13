import type { GitStatus } from '../protocol'
import { COMMAND_TIMEOUT, CommandFailedError, exec, type Exec } from './exec'

export async function readGitStatus(path: string, run: Exec = exec): Promise<GitStatus> {
  const options = { cwd: path, timeoutMs: COMMAND_TIMEOUT }
  const [status, ahead] = await Promise.all([
    run('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain'], options),
    run('git', ['rev-list', '--count', '@{u}..HEAD'], options)
  ])
  if (!/^\d+$/.test(ahead.trim())) throw new Error('Invalid git ahead count')
  return { dirty: status.trim().length > 0, unpushed: Number(ahead.trim()) }
}

export async function readGitHubRepository(path: string, run: Exec = exec): Promise<string | null> {
  // ASSUMPTION: origin identifies the GitHub repository that owns the worktree's PRs.
  let remote: string
  try {
    remote = await run('git', ['config', '--get', 'remote.origin.url'], { cwd: path, timeoutMs: COMMAND_TIMEOUT })
  } catch (error) {
    if (error instanceof CommandFailedError && error.code === 1) return null
    throw error
  }
  const url = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)\/?$/i.exec(remote.trim())
  return url ? `${url[1]}/${url[2].replace(/\.git$/i, '')}`.toLowerCase() : null
}
