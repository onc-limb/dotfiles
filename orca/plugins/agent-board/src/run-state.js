/** @param {import('./protocol').PullRequest | null | undefined} pr */
export function needsReview(pr) {
  return pr?.state === 'open' && (pr.checks === 'failure' || pr.changesRequested)
}

/** @param {import('./protocol').TaktRun} run @returns {import('./protocol').Group} */
export function runGroup(run) {
  if (['failed', 'exceeded', 'pr_failed'].includes(run.kind) || needsReview(run.pr)) return 'attention'
  return ['running', 'pending'].includes(run.kind) ? 'active' : run.kind === 'completed' ? 'recent' : 'idle'
}

/** @param {import('./protocol').TaktRun} run */
export function mainlinePosition(run) {
  const mainline = run.progress?.mainline ?? []
  const current = mainline.findIndex(({ mark }) => mark === 'current')
  return { step: mainline[current]?.step ?? null, position: current + 1, total: mainline.length }
}
