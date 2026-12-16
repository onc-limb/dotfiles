import type { PullRequest } from '../protocol'
import { array, exec, GH_TIMEOUT, parseJson, record, string, timestamp, type Exec } from './exec'

// The check rollup is slow on repositories with many PRs, so only open PRs carry it.
// Closed and merged PRs are read without it, newest first, to tell whether a branch is done.
const OPEN_FIELDS = ['headRefName', 'url', 'state', 'isDraft', 'statusCheckRollup', 'reviewDecision']
const ALL_FIELDS = ['headRefName', 'url', 'state', 'isDraft', 'closedAt', 'mergedAt']
export const PR_LIMIT = '200'

/** ghConfigDir, when given, becomes GH_CONFIG_DIR, so a repository that only another gh account can read is reachable. */
export async function listPullRequests(repo: string, ghConfigDir?: string, run: Exec = exec): Promise<PullRequest[]> {
  const env: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: '1' }
  if (ghConfigDir) env.GH_CONFIG_DIR = ghConfigDir
  const options = { timeoutMs: GH_TIMEOUT, env }
  const list = (state: string, fields: string[]) => run('gh', ['pr', 'list', '--repo', `github.com/${repo}`,
    '--state', state, '--limit', PR_LIMIT, '--json', fields.join(',')], options)
  const [open, all] = await Promise.all([list('open', OPEN_FIELDS), list('all', ALL_FIELDS)])
  const byUrl = new Map<string, unknown>()
  for (const value of array(parseJson(all, 'github'))) byUrl.set(string(record(value).url), value)
  for (const value of array(parseJson(open, 'github'))) byUrl.set(string(record(value).url), value)
  return [...byUrl.values()].map((value): PullRequest => {
    const pr = record(value)
    const state = string(pr.state).toLowerCase()
    if (state !== 'open' && state !== 'merged' && state !== 'closed') throw new Error('Unknown PR state')
    const checks = array(pr.statusCheckRollup ?? []).map(record)
    const statuses = checks.map((check) => check.conclusion || check.state || check.status)
    const failed = statuses.some((status) => ['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(String(status)))
    const pending = statuses.some((status) => ['PENDING', 'EXPECTED', 'QUEUED', 'IN_PROGRESS', 'WAITING', 'REQUESTED'].includes(String(status)))
    return {
      branch: string(pr.headRefName), url: string(pr.url), state,
      draft: pr.isDraft === true, checks: failed ? 'failure' : pending ? 'pending' : checks.length ? 'success' : 'none',
      changesRequested: pr.reviewDecision === 'CHANGES_REQUESTED',
      completedAt: timestamp(pr.mergedAt ?? pr.closedAt)
    }
  }).sort((a, b) => Number(b.state === 'open') - Number(a.state === 'open') ||
    (b.completedAt ?? 0) - (a.completedAt ?? 0))
}
