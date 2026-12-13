import type { GitStatus } from '../protocol'
import { COMMAND_TIMEOUT, CommandFailedError, exec, type Exec } from './exec'

export async function readGitStatus(path: string, run: Exec = exec): Promise<GitStatus> {
  const status = await run('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status',
    '--porcelain=v2', '--branch'], { cwd: path, timeoutMs: COMMAND_TIMEOUT })
  const lines = status.split('\n').filter((line) => line.length > 0)
  const ahead = lines.map((line) => /^# branch\.ab \+(\d+) -\d+$/.exec(line)).find((match) => match)
  const hasUpstream = lines.some((line) => line.startsWith('# branch.upstream '))
  // Without an upstream the unpushed count is unknown, not an error.
  return {
    dirty: lines.some((line) => !line.startsWith('# ')),
    unpushed: hasUpstream && ahead ? Number(ahead[1]) : null
  }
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
