import type {
  Agent, Group, GroupedRow, InterventionCounts, OlsGoal, PullRequest, Root, RunProgress,
  Session, Step, StepExecution, StepLogEntry, TaskLedger, TaskRow, TaktProject, Worktree, Workspace, GitStatus
} from './protocol'

const DAY = 86_400_000
const GROUPS: Group[] = ['attention', 'active', 'recent', 'idle']
const CORE = 'agora-development-core'
const MAINLINE = ['plan', 'plan-review', 'write_tests', 'implement', 'peer-review']
const CORE_STEP_PARENTS = new Map([
  ['plan-revise', 'plan-review'],
  ['plan-review-2', 'plan-review']
])

export function parseRootsSetting(text: string, home: string) {
  const roots: Root[] = []
  const errors: { line: number }[] = []
  for (const [index, line] of text.split('\n').entries()) {
    if (!line.trim()) continue
    const [name, kind, path, ...rest] = line.split('|').map((part) => part.trim())
    const expanded = path?.replace(/^~(?=\/|$)/, home)
    if (!name || (kind !== 'work' && kind !== 'private') || !expanded?.startsWith('/') || rest.length) {
      errors.push({ line: index + 1 })
    } else {
      roots.push({ name, kind, path: expanded })
    }
  }
  return { roots, errors }
}

export function pathKey(path: string) {
  return path.replace(/\/+$/, '') || '/'
}

export function rootForPath(roots: Root[], path: string) {
  const key = pathKey(path)
  return roots.reduce<Root | undefined>((best, root) => {
    const prefix = pathKey(root.path)
    const matches = key === prefix || key.startsWith(prefix === '/' ? prefix : prefix + '/')
    return matches && (!best || prefix.length > pathKey(best.path).length) ? root : best
  }, undefined)
}

function latestTime(...values: (number | null | undefined)[]) {
  const known = values.filter((value): value is number => value != null)
  return known.length ? Math.max(...known) : null
}

export type LedgerActivity = { lastActivityAt: number | null; completedAt: number | null }

function agentActivity(agents: Agent[]): LedgerActivity {
  return {
    lastActivityAt: latestTime(...agents.map((agent) => agent.updatedAt)),
    completedAt: latestTime(...agents.filter((agent) => agent.state === 'done').map((agent) => agent.updatedAt))
  }
}

export function observeLedgerActivity(
  previous: ReadonlyMap<string, LedgerActivity>, rows: TaskRow[], ledgerPaths: ReadonlySet<string>
): Map<string, LedgerActivity> {
  return new Map(rows.filter(({ key, isRoot }) => !isRoot && ledgerPaths.has(key)).map(({ key, agents }) => {
    const before = previous.get(key)
    const observed = agentActivity(agents)
    return [key, {
      lastActivityAt: latestTime(before?.lastActivityAt, observed.lastActivityAt),
      completedAt: latestTime(before?.completedAt, observed.completedAt)
    }]
  }))
}

type TaskInputs = {
  roots: Root[]
  worktrees: Worktree[]
  workspaces: Workspace[]
  sessions: Session[]
  taktProjects: TaktProject[]
  goals: OlsGoal[]
  ledgers?: TaskLedger[]
  ledgerActivity?: ReadonlyMap<string, LedgerActivity>
  prsByPath?: ReadonlyMap<string, PullRequest[]>
  gitByPath?: ReadonlyMap<string, GitStatus>
}

function rowKey(path: string, hostId?: string | null) {
  return hostId && hostId !== 'local' ? JSON.stringify([hostId, path]) : path
}

type TaskRowSource = Pick<TaskRow, 'key' | 'path' | 'name' | 'kind' | 'branch' | 'isRoot' | 'isMainWorktree' |
  'workspaceStatus' | 'agents' | 'lastActivityAt'>

function initialTaskRow(source: TaskRowSource, input: TaskInputs): TaskRow {
  const { key, branch, workspaceStatus } = source
  const prs = input.prsByPath?.get(key)
  const pr = prs?.find((candidate) => candidate.branch === branch) ?? null
  return {
    ...source,
    sessions: [], taktRuns: [], goals: [],
    git: input.gitByPath?.get(key) ?? null, pr, prKnown: prs !== undefined,
    completedAt: latestTime(pr?.completedAt, workspaceStatus?.state === 'done' ? workspaceStatus.lastActivityAt : null)
  }
}

function attachLedgers(rows: Map<string, TaskRow>, ledgers: TaskLedger[], input: TaskInputs) {
  const latestByPath = new Map<string, { ledger: TaskLedger; createdAt: number }>()
  const targetsByRoot = new Map<string, Map<string, string>>()
  for (const ledger of ledgers) {
    const path = pathKey(ledger.worktreePath)
    const root = pathKey(ledger.root)
    if (path === root || rows.get(path)?.isRoot) continue
    const createdAt = Date.parse(ledger.createdAt)
    const latest = latestByPath.get(path)
    if (!latest || createdAt > latest.createdAt) latestByPath.set(path, { ledger, createdAt })
    const targets = targetsByRoot.get(root) ?? new Map<string, string>()
    targets.set(ledger.paneKey, path)
    targetsByRoot.set(root, targets)
  }

  for (const [path, { ledger, createdAt }] of latestByPath) {
    const existing = rows.get(path)
    const observed = input.ledgerActivity?.get(path)
    const task = initialTaskRow({
      key: path, path, name: ledger.name, kind: rootForPath(input.roots, ledger.root)?.kind ?? null,
      branch: existing ? existing.branch : ledger.branch, isRoot: false, isMainWorktree: existing?.isMainWorktree ?? false,
      workspaceStatus: existing?.workspaceStatus ?? null, agents: existing?.agents ?? [],
      lastActivityAt: latestTime(existing?.lastActivityAt, createdAt, observed?.lastActivityAt)
    }, input)
    task.completedAt = latestTime(task.completedAt, observed?.completedAt)
    rows.set(path, task)
  }

  for (const [root, targets] of targetsByRoot) {
    const row = rows.get(root)
    if (!row?.isRoot) continue
    row.agents = row.agents.filter((agent) => {
      const path = agent.paneKey ? targets.get(agent.paneKey) : undefined
      const task = path === undefined ? undefined : rows.get(path)
      if (!task) return true
      if (!task.agents.some(({ paneKey }) => paneKey === agent.paneKey)) task.agents = [...task.agents, agent]
      return false
    })
  }
}

function attachTaktRuns(rows: Map<string, TaskRow>, projects: TaktProject[], prsByPath: TaskInputs['prsByPath']) {
  for (const { projectPath, tasks } of projects) {
    const project = rows.get(pathKey(projectPath))
    for (const task of tasks) {
      const row = (task.worktreePath ? rows.get(pathKey(task.worktreePath)) : undefined) ?? project
      if (!row) continue
      const prs = prsByPath?.get(pathKey(projectPath))
      const pr = prs?.find((pr) => task.prUrl ? pr.url === task.prUrl : pr.branch === task.branch) ?? null
      row.taktRuns.push({ ...task, key: JSON.stringify([projectPath, task.name]), sessions: [], pr })
    }
  }
}

type GoalExecutions = ReadonlyMap<string, { goal: OlsGoal; execution: OlsGoal['executions'][number] }>

function attachGoals(rows: Iterable<TaskRow>, goalsByTask: GoalExecutions) {
  for (const row of rows) {
    for (const run of row.taktRuns) {
      const match = goalsByTask.get(run.name)
      if (!match) continue
      const { gid, title, status } = match.goal
      let entry = row.goals.find((goal) => goal.gid === gid)
      if (!entry) {
        entry = { gid, title, status, executions: [] }
        row.goals.push(entry)
      }
      entry.executions.push({ ...match.execution, run })
    }
  }
}

function partitionSessions(rows: Map<string, TaskRow>, workspaces: Workspace[], sessions: Session[], goalsByTask: GoalExecutions) {
  const workspaceRows = new Map(workspaces.map((ws) => [ws.id, rows.get(rowKey(pathKey(ws.path), ws.hostId))]))
  const byTask = new Map<string, TaskRow['taktRuns']>()
  for (const row of rows.values()) {
    for (const run of row.taktRuns) {
      const candidates = byTask.get(run.name) ?? []
      candidates.push(run)
      byTask.set(run.name, candidates)
    }
  }
  for (const session of sessions) {
    const row = session.workspaceId ? workspaceRows.get(session.workspaceId) : undefined
    const execution = /^ols\/(.+)$/.exec(session.branch ?? '')?.[1]
    const task = execution ? `ols-${execution}` : null
    const candidates = task ? byTask.get(task) ?? [] : []
    const run = row?.taktRuns.find((run) => candidates.includes(run)) ?? (candidates.length === 1 ? candidates[0] : undefined)
    if (run) run.sessions.push(session)
    else if (task === null || !goalsByTask.has(task)) row?.sessions.push(session)
  }
}

export function buildTasks(input: TaskInputs): TaskRow[] {
  const rows = new Map<string, TaskRow>()
  const byPath = new Map(input.workspaces.map((ws) => [rowKey(pathKey(ws.path), ws.hostId), ws]))
  const worktreeByPath = new Map(input.worktrees.map((tree) => [rowKey(pathKey(tree.path), tree.hostId), tree]))
  const entries = new Map<string, Root | null>(input.roots.map((root) => [pathKey(root.path), root]))
  for (const key of worktreeByPath.keys()) if (!entries.has(key)) entries.set(key, null)
  for (const [key, root] of entries) {
    const worktree = worktreeByPath.get(key) ?? null
    const path = pathKey(worktree?.path ?? root?.path ?? key)
    const workspaceStatus = byPath.get(key)?.status ?? null
    rows.set(key, initialTaskRow({
      key, path, branch: worktree?.branch ?? null, workspaceStatus, isRoot: !!root,
      isMainWorktree: worktree?.isMainWorktree === true,
      name: root?.name ?? worktree?.displayName ?? path,
      kind: root?.kind ?? ((!worktree?.hostId || worktree.hostId === 'local') ? rootForPath(input.roots, path)?.kind : null) ?? null,
      agents: worktree?.agents ?? [],
      lastActivityAt: latestTime(worktree?.lastActivityAt, workspaceStatus?.lastActivityAt)
    }, input))
  }
  if (input.ledgers?.length) attachLedgers(rows, input.ledgers, input)
  attachTaktRuns(rows, input.taktProjects, input.prsByPath)
  const goalsByTask: GoalExecutions = new Map(input.goals.flatMap((goal) =>
    goal.executions.map((execution) => [`ols-${execution.eid}`, { goal, execution }] as const)))
  attachGoals(rows.values(), goalsByTask)
  partitionSessions(rows, input.workspaces, input.sessions, goalsByTask)
  for (const row of rows.values()) {
    const observed = agentActivity(row.agents)
    row.completedAt = latestTime(row.completedAt, observed.completedAt,
      ...row.taktRuns.filter((run) => run.kind === 'completed').map((run) => run.completedAt))
    row.lastActivityAt = latestTime(row.lastActivityAt, row.completedAt, observed.lastActivityAt,
      ...row.sessions.map((session) => session.updatedAt),
      ...row.taktRuns.map((run) => latestTime(run.startedAt, run.completedAt)))
  }
  return [...rows.values()]
}

function runGroup(run: TaskRow['taktRuns'][number]): Group {
  if (['failed', 'exceeded', 'pr_failed'].includes(run.kind) || needsReview(run.pr)) return 'attention'
  return ['running', 'pending'].includes(run.kind) ? 'active' : run.kind === 'completed' ? 'recent' : 'idle'
}

function needsReview(pr: PullRequest | null | undefined) {
  return pr?.state === 'open' && (pr.checks === 'failure' || pr.changesRequested)
}

export function classifyRow(row: TaskRow, now: number): Group {
  const states = row.agents.map(({ state }) => state)
  const runs = row.taktRuns.map(runGroup)
  if (states.some((state) => state === 'waiting' || state === 'permission') ||
      row.workspaceStatus?.state === 'permission' || runs.includes('attention') || needsReview(row.pr)) return 'attention'
  if (states.includes('working') || row.workspaceStatus?.state === 'working' || runs.includes('active')) return 'active'
  if (row.completedAt != null && now - row.completedAt >= 0 && now - row.completedAt <= DAY) return 'recent'
  return 'idle'
}

export function isCleanupCandidate(row: TaskRow, group: Group, now: number, cleanupDays: number) {
  return group === 'idle' && !row.isRoot && !row.isMainWorktree && row.prKnown && row.pr?.state !== 'open' &&
    !row.taktRuns.some((run) => run.pr?.state === 'open') &&
    row.git !== null && !row.git.dirty && row.git.unpushed === 0 &&
    row.agents.length === 0 && row.lastActivityAt != null && now - row.lastActivityAt > cleanupDays * DAY
}

const AGENT_ORDER: Agent['state'][] = ['permission', 'waiting', 'working', 'done', 'unknown']

function rowSummary(row: TaskRow) {
  const agent = [...row.agents].sort((a, b) =>
    AGENT_ORDER.indexOf(a.state) - AGENT_ORDER.indexOf(b.state) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0] ?? null
  const run = [...row.taktRuns].sort((a, b) =>
    GROUPS.indexOf(runGroup(a)) - GROUPS.indexOf(runGroup(b)) ||
    (latestTime(b.completedAt, b.startedAt) ?? 0) - (latestTime(a.completedAt, a.startedAt) ?? 0))[0]
  const mainline = run?.progress?.mainline ?? []
  const currentIndex = mainline.findIndex(({ mark }) => mark === 'current')
  return {
    agent, goalCount: row.goals.length, runCount: row.taktRuns.length,
    run: run ? {
      name: run.name, kind: run.kind, step: mainline[currentIndex]?.step ?? null,
      position: currentIndex + 1, total: mainline.length
    } : null
  }
}

export function groupAndSort(rows: TaskRow[], now: number, cleanupDays: number) {
  const pinned: GroupedRow[] = []
  const groups = GROUPS.map((group) => ({ group, rows: [] as GroupedRow[] }))
  for (const row of rows) {
    const group = classifyRow(row, now)
    const entry = { row, group, summary: rowSummary(row), cleanupCandidate: isCleanupCandidate(row, group, now, cleanupDays) }
    if (row.isRoot) pinned.push(entry)
    else groups[GROUPS.indexOf(group)].rows.push(entry)
  }
  for (const group of groups) group.rows.sort((a, b) => (b.row.lastActivityAt ?? 0) - (a.row.lastActivityAt ?? 0))
  return { pinned, groups }
}

type RunMeta = {
  status: string
  currentIteration: number
  startTime: string
  updatedAt: string
  endTime?: string
  stepExecutions: StepExecution[]
  resume_point?: { stack: Step[] }
}

export function buildRunProgress(meta: RunMeta, now: number): RunProgress {
  const { stepExecutions: records, status } = meta
  const stack = meta.resume_point?.stack
  const running = status === 'running'
  const active = running ? (stack?.length ? stack : records.slice(-1)) : []
  const core = records.some(({ workflow }) => workflow === CORE) || !!stack?.some(({ workflow }) => workflow === CORE)
  const definitions: Step[] = core ? MAINLINE.map((step) => ({ workflow: CORE, step }))
    : records.map(({ workflow, step }) => ({ workflow, step }))
  const sameStep = (a: Step, b: Step) => a.workflow === b.workflow && a.step === b.step
  const mainline: RunProgress['mainline'] = definitions.map((definition) => {
    const count = records.find((record) => sameStep(record, definition))?.count ?? 0
    return { ...definition, mark: count > 0 ? 'done' : 'pending', count, children: [] }
  })
  let parent: RunProgress['mainline'][number] | undefined
  function parentForCoreStep(step: string) {
    const parentStep = CORE_STEP_PARENTS.get(step)
    return parentStep === undefined ? parent : mainline.find((entry) => entry.step === parentStep)
  }
  const firstParents = new Map<string, RunProgress['mainline'][number] | undefined>()
  for (const record of records) {
    const main = mainline.find((entry) => sameStep(entry, record))
    if (main) parent = main
    else if (record.workflow === CORE) parentForCoreStep(record.step)?.children.push(record)
    else {
      if (!firstParents.has(record.workflow)) firstParents.set(record.workflow, parent)
      firstParents.get(record.workflow)?.children.push(record)
    }
  }
  // TAKT saves the stack before appending the first execution record for a step.
  const unrecordedCoreParents = new Set(active
    .filter((frame) => frame.workflow === CORE &&
      !mainline.some((entry) => sameStep(entry, frame)) && !records.some((record) => sameStep(record, frame)))
    .map((frame) => parentForCoreStep(frame.step)))
  for (const entry of mainline) {
    if (unrecordedCoreParents.has(entry) || active.some((frame) => sameStep(entry, frame) ||
      (frame.workflow === CORE && entry.children.some((child) => sameStep(child, frame))))) {
      entry.mark = 'current'
    }
  }
  const deepest = active.at(-1)
  const end = running ? now : Date.parse(meta.endTime ?? meta.updatedAt)
  return {
    mainline, current: deepest ? { workflow: deepest.workflow, step: deepest.step } : null,
    status, iteration: meta.currentIteration, elapsedMs: Math.max(0, end - Date.parse(meta.startTime))
  }
}

export function countInterventions(text: string | null): InterventionCounts {
  const issued = new Set<number>()
  const delivered = new Set<number>()
  const unconsumed = new Set<number>()
  for (const line of (text ?? '').split('\n').filter((line) => line.trim())) {
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue // TAKT appends under a lock the board does not take; skip a line still being written.
    }
    if (entry.type === 'issued') issued.add(entry.instructionId)
    if (entry.type === 'delivered') for (const id of entry.instructionIds) delivered.add(id)
    if (entry.type === 'terminal') for (const id of entry.unconsumedInstructionIds) unconsumed.add(id)
  }
  return {
    pending: [...issued].filter((id) => !delivered.has(id) && !unconsumed.has(id)).length,
    delivered: delivered.size, unconsumed: unconsumed.size
  }
}

export function parseStepLogLine(line: string): StepLogEntry | null {
  if (!line.trim()) return null
  let entry
  try {
    entry = JSON.parse(line)
  } catch {
    return null // A writer may still be appending this line.
  }
  if (entry?.type !== 'step_start' && entry?.type !== 'step_complete') return null
  const { type, step, timestamp, status } = entry
  const at = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN
  if (typeof step !== 'string' || !step || !Number.isFinite(at)) return null
  const kind = type === 'step_start' ? 'start' : 'complete'
  return { at, step, kind, status: kind === 'complete' && typeof status === 'string' ? status : null }
}

export function parseStepLog(text: string): StepLogEntry[] {
  return text.split('\n').map(parseStepLogLine).filter((step) => step !== null).sort((a, b) => a.at - b.at)
}
