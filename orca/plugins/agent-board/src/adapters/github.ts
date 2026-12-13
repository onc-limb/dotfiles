import type { PullRequest } from '../protocol'
import { array, COMMAND_TIMEOUT, exec, parseJson, record, string, timestamp, type Exec } from './exec'

const FIELDS = ['headRefName', 'url', 'state', 'isDraft', 'statusCheckRollup', 'reviewDecision', 'closedAt', 'mergedAt']

export async function listPullRequests(repo: string, run: Exec = exec): Promise<PullRequest[]> {
  const text = await run('gh', ['pr', 'list', '--repo', `github.com/${repo}`, '--state', 'all',
    '--limit', '500', '--json', FIELDS.join(',')], {
    timeoutMs: COMMAND_TIMEOUT, env: { ...process.env, GH_PROMPT_DISABLED: '1' }
  })
  return array(parseJson(text, 'github')).map((value): PullRequest => {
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
