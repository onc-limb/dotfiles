import type {
  Agent, Group, GroupedRow, InterventionCounts, OlsGoal, PullRequest, Root, RunProgress,
  Session, Step, StepExecution, StepLogEntry, TaskLedger, TaskRow, TaktLauncher, TaktProject, TaktRun,
  Worktree, Workspace, GitStatus
} from './protocol'
import { pathKey } from './paths.js'
import { classifyRow, DAY, GROUPS, latestTime, newestRowFirst, rowSummary } from './row-state.js'
import { runGroup } from './run-state.js'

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
    const [name, kind, path, ghConfig, ...rest] = line.split('|').map((part) => part.trim())
    const expand = (value: string | undefined) => value?.replace(/^~(?=\/|$)/, home)
    const expanded = expand(path)
    // An optional fourth column names the gh config folder (GH_CONFIG_DIR) that can read this root's repositories.
    const ghConfigDir = ghConfig ? expand(ghConfig) : undefined
    if (!name || (kind !== 'work' && kind !== 'private') || !expanded?.startsWith('/') || rest.length ||
        (ghConfigDir !== undefined && !ghConfigDir.startsWith('/'))) {
      errors.push({ line: index + 1 })
    } else {
      roots.push(ghConfigDir ? { name, kind, path: expanded, ghConfigDir } : { name, kind, path: expanded })
    }
  }
  return { roots, errors }
}

export function rootForPath(roots: Root[], path: string) {
  const key = pathKey(path)
  return roots.reduce<Root | undefined>((best, root) => {
    const prefix = pathKey(root.path)
    const matches = key === prefix || key.startsWith(prefix === '/' ? prefix : prefix + '/')
    return matches && (!best || prefix.length > pathKey(best.path).length) ? root : best
  }, undefined)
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
  const activity = new Map([...previous].filter(([path]) => ledgerPaths.has(path)))
  for (const { path, key, isRoot, agents, tileRoot } of rows) {
    if (isRoot || (tileRoot === null && key !== path) || !ledgerPaths.has(path)) continue
    const before = activity.get(path)
    const observed = agentActivity(agents)
    activity.set(path, {
      lastActivityAt: latestTime(before?.lastActivityAt, observed.lastActivityAt),
      completedAt: latestTime(before?.completedAt, observed.completedAt)
    })
  }
  return activity
}

type TaskInputs = {
  roots: Root[]
  worktrees: Worktree[]
  workspaces: Workspace[]
  sessions: Session[]
  taktProjects: TaktProject[]
  goals: OlsGoal[]
  ledgers?: TaskLedger[]
  launchers?: { records: TaktLauncher[]; now: number }
  ledgerActivity?: ReadonlyMap<string, LedgerActivity>
  prsByPath?: ReadonlyMap<string, PullRequest[]>
  gitByPath?: ReadonlyMap<string, GitStatus>
}

function rowKey(path: string, hostId?: string | null) {
  return hostId && hostId !== 'local' ? JSON.stringify([hostId, path]) : path
}

type TaskRowSource = Pick<TaskRow, 'key' | 'path' | 'name' | 'kind' | 'branch' | 'isRoot' | 'isMainWorktree' |
  'workspaceStatus' | 'agents' | 'lastActivityAt'>

function initialTaskRow(source: TaskRowSource, input: TaskInputs, lookupPath = source.key): TaskRow {
  const { branch, workspaceStatus } = source
  const prs = input.prsByPath?.get(lookupPath)
  const pr = prs?.find((candidate) => candidate.branch === branch) ?? null
  return {
    ...source,
    sessions: [], taktRuns: [], goals: [], children: [], tileRoot: null,
    git: input.gitByPath?.get(lookupPath) ?? null, pr, prKnown: prs !== undefined,
    completedAt: latestTime(pr?.completedAt, workspaceStatus?.state === 'done' ? workspaceStatus.lastActivityAt : null)
  }
}

function extractTiles(rows: Map<string, TaskRow>, ledgers: TaskLedger[], input: TaskInputs) {
  const active = new Map(ledgers.filter(({ endedAt }) => endedAt === null).map((ledger) => [ledger.paneKey, ledger]))
  const tiles = new Map<string, TaskRow>()
  const tied: { ledger: TaskLedger; tile: TaskRow }[] = []
  for (const root of rows.values()) {
    if (!root.isRoot) continue
    root.agents = root.agents.filter((agent) => {
      const { paneKey, parentPaneKey } = agent
      if (!paneKey || parentPaneKey) return true
      if (tiles.has(paneKey)) return false
      const candidate = active.get(paneKey)
      const ledger = candidate && pathKey(candidate.root) === root.path &&
        !rows.get(pathKey(candidate.worktreePath))?.isRoot ? candidate : undefined
      const path = ledger ? pathKey(ledger.worktreePath) : root.path
      const workspace = rows.get(path)
      const tile = initialTaskRow({
        key: paneKey, path, name: ledger?.name ?? (agent.title || 'エージェント'), kind: root.kind,
        branch: ledger ? (workspace ? workspace.branch : ledger.branch) : root.branch,
        isRoot: false, isMainWorktree: workspace?.isMainWorktree ?? false,
        workspaceStatus: null, agents: [agent], lastActivityAt: agent.updatedAt
      }, input, path)
      tile.tileRoot = root.path
      tiles.set(paneKey, tile)
      if (ledger) tied.push({ ledger, tile })
      return false
    })
  }
  const counts = new Map<string, number>()
  tied.sort((a, b) => Date.parse(a.ledger.createdAt) - Date.parse(b.ledger.createdAt) ||
    a.tile.key.localeCompare(b.tile.key))
  for (const { tile } of tied) {
    const count = (counts.get(tile.path) ?? 0) + 1
    counts.set(tile.path, count)
    if (count > 1) tile.name += `（${count}）`
  }
  const attachedPanes = new Set(tiles.keys())
  for (const row of rows.values()) {
    row.agents = row.agents.filter((agent) => {
      const parent = agent.parentPaneKey ? tiles.get(agent.parentPaneKey) : undefined
      if (!parent) return true
      row.cleanupBlocked = true
      if (agent.paneKey && attachedPanes.has(agent.paneKey)) return false
      if (agent.paneKey) attachedPanes.add(agent.paneKey)
      parent.children.push({ ...agent, rowKey: row.key })
      row.lastActivityAt = latestTime(row.lastActivityAt, agent.updatedAt)
      if (agent.state === 'done') row.completedAt = latestTime(row.completedAt, agent.updatedAt)
      return false
    })
  }
  return { tiles, tiedPaths: counts }
}

function attachLedgers(rows: Map<string, TaskRow>, ledgers: TaskLedger[], input: TaskInputs, tiedPaths: ReadonlyMap<string, number>) {
  const latestByPath = new Map<string, { ledger: TaskLedger; createdAt: number; preferEnded: boolean }>()
  for (const ledger of ledgers) {
    const path = pathKey(ledger.worktreePath)
    const root = pathKey(ledger.root)
    const tied = tiedPaths.has(path)
    const preferEnded = tied && ledger.endedAt !== null
    if (path === root || rows.get(path)?.isRoot || (tied && !preferEnded && !rows.has(path))) continue
    const createdAt = Date.parse(ledger.createdAt)
    const latest = latestByPath.get(path)
    if (!latest || (preferEnded === latest.preferEnded ? createdAt > latest.createdAt : preferEnded)) {
      latestByPath.set(path, { ledger, createdAt, preferEnded })
    }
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
    task.completedAt = latestTime(task.completedAt, existing?.completedAt, observed?.completedAt)
    if (existing?.cleanupBlocked) task.cleanupBlocked = true
    rows.set(path, task)
  }
}

/** The launcher record of a run: of the records of its place, the newest that started before the run and had not
 * ended. A pipeline run (takt-wt) belongs to the record of the worktree takt ran in, or, in a record written before
 * bin/takt noted the worktree, to its main checkout. Any other run belongs to the project whose tasks.yaml lists it,
 * leaving out the records of pipeline worktrees. */
function launcherFor(records: TaktLauncher[], project: TaktProject, startedAt: number | null, pipelineWorktrees: Set<string>) {
  if (startedAt === null) return undefined
  const path = pathKey(project.projectPath)
  const checkout = project.pipeline?.checkoutPath ? pathKey(project.pipeline.checkoutPath) : null
  const belongs = (record: TaktLauncher) => project.pipeline
    ? record.worktreePath ? pathKey(record.worktreePath) === path : checkout !== null && pathKey(record.projectPath) === checkout
    : pathKey(record.projectPath) === path && !(record.worktreePath && pipelineWorktrees.has(pathKey(record.worktreePath)))
  return records.reduce<{ record: TaktLauncher; start: number } | undefined>((best, record) => {
    if (!belongs(record)) return best
    const start = Date.parse(record.startedAt)
    if (start <= startedAt && (record.endedAt === null || startedAt <= Date.parse(record.endedAt)) &&
        (!best || start > best.start)) return { record, start }
    return best
  }, undefined)?.record
}

function keepLinkedRun(run: TaktRun, now: number) {
  const group = runGroup(run)
  // A running run stays even when an older PR of the same branch is already merged or closed.
  if (group === 'active') return true
  if (run.pr) return run.pr.state === 'open'
  return !!run.prUrl || group === 'active' || group === 'attention' ||
    run.completedAt === null || now - run.completedAt <= DAY
}

function attachTaktRuns(rows: Map<string, TaskRow>, tiles: Map<string, TaskRow>, input: TaskInputs) {
  const runWorkspaces = new Map<TaktRun, TaskRow | undefined>()
  const hiddenRunNames = new Set<string>()
  const { launchers } = input
  const pipelineWorktrees = new Set(input.taktProjects.filter(({ pipeline }) => pipeline).map(({ projectPath }) => pathKey(projectPath)))
  for (const taktProject of input.taktProjects) {
    const { projectPath, tasks } = taktProject
    const path = pathKey(projectPath)
    const project = rows.get(path)
    const prs = input.prsByPath?.get(path)
    for (const task of tasks) {
      const launcher = launchers && launcherFor(launchers.records, taktProject, task.startedAt, pipelineWorktrees)
      const tile = launcher && tiles.get(launcher.paneKey)
      const formerRow = (task.worktreePath ? rows.get(pathKey(task.worktreePath)) : undefined) ?? project
      const row = tile ?? (launcher ? project : formerRow)
      const pr = prs?.find((pr) => task.prUrl ? pr.url === task.prUrl : pr.branch === task.branch) ?? null
      const run: TaktRun = { ...task, key: JSON.stringify([projectPath, task.name]), sessions: [], pr }
      const visible = !launcher || keepLinkedRun(run, launchers.now)
      if (formerRow && (formerRow !== row || !visible)) {
        // Moving or hiding the run changes its display, while its worktree still has activity.
        const group = runGroup(run)
        if (group === 'active' || group === 'attention' || pr?.state === 'open') formerRow.cleanupBlocked = true
        formerRow.lastActivityAt = latestTime(formerRow.lastActivityAt, run.startedAt, run.completedAt)
        if (run.kind === 'completed') formerRow.completedAt = latestTime(formerRow.completedAt, run.completedAt)
      }
      if (!visible) {
        hiddenRunNames.add(run.name)
        continue
      }
      if (!row) continue
      row.taktRuns.push(run)
      runWorkspaces.set(run, formerRow)
    }
  }
  return { runWorkspaces, hiddenRunNames }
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

function partitionSessions(rows: Map<string, TaskRow>, { runWorkspaces, hiddenRunNames }: ReturnType<typeof attachTaktRuns>,
  input: TaskInputs, goalsByTask: GoalExecutions) {
  const { workspaces, sessions } = input
  const workspaceRows = new Map(workspaces.map((ws) => [ws.id, rows.get(rowKey(pathKey(ws.path), ws.hostId))]))
  const byTask = new Map<string, TaskRow['taktRuns']>()
  for (const run of runWorkspaces.keys()) {
    const candidates = byTask.get(run.name) ?? []
    candidates.push(run)
    byTask.set(run.name, candidates)
  }
  for (const session of sessions) {
    const row = session.workspaceId ? workspaceRows.get(session.workspaceId) : undefined
    const execution = /^ols\/(.+)$/.exec(session.branch ?? '')?.[1]
    const task = execution ? `ols-${execution}` : null
    const candidates = task ? byTask.get(task) ?? [] : []
    const run = (row && candidates.find((run) => runWorkspaces.get(run) === row)) ??
      (candidates.length === 1 ? candidates[0] : undefined)
    if (run) run.sessions.push(session)
    else if (task === null || (!goalsByTask.has(task) && !hiddenRunNames.has(task))) row?.sessions.push(session)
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
  const ledgers = input.ledgers ?? []
  const { tiles, tiedPaths } = extractTiles(rows, ledgers, input)
  attachLedgers(rows, ledgers, input, tiedPaths)
  const runs = attachTaktRuns(rows, tiles, input)
  const allRows = [...rows.values(), ...tiles.values()]
  const goalsByTask: GoalExecutions = new Map(input.goals.flatMap((goal) =>
    goal.executions.map((execution) => [`ols-${execution.eid}`, { goal, execution }] as const)))
  attachGoals(allRows, goalsByTask)
  partitionSessions(rows, runs, input, goalsByTask)
  for (const row of allRows) {
    const observed = agentActivity(row.agents)
    row.completedAt = latestTime(row.completedAt, observed.completedAt,
      ...row.taktRuns.filter((run) => run.kind === 'completed').map((run) => run.completedAt))
    row.lastActivityAt = latestTime(row.lastActivityAt, row.completedAt, observed.lastActivityAt,
      ...row.sessions.map((session) => session.updatedAt),
      ...row.taktRuns.map((run) => latestTime(run.startedAt, run.completedAt)))
  }
  return allRows
}

export function isCleanupCandidate(row: TaskRow, group: Group, now: number, cleanupDays: number) {
  return group === 'idle' && !row.isRoot && !row.isMainWorktree && !row.cleanupBlocked && row.prKnown && row.pr?.state !== 'open' &&
    !row.taktRuns.some((run) => run.pr?.state === 'open') &&
    row.git !== null && !row.git.dirty && row.git.unpushed === 0 &&
    row.agents.length === 0 && row.lastActivityAt != null && now - row.lastActivityAt > cleanupDays * DAY
}

export function groupAndSort(rows: TaskRow[], now: number, cleanupDays: number) {
  const tiles: GroupedRow[] = []
  const tilePaths = new Set(rows.filter(({ tileRoot }) => tileRoot !== null).map(({ path }) => path))
  const pinned: GroupedRow[] = []
  const groups = GROUPS.map((group) => ({ group, rows: [] as GroupedRow[] }))
  for (const row of rows) {
    const group = classifyRow(row, now)
    const entry = { row, group, summary: rowSummary(row),
      cleanupCandidate: !tilePaths.has(row.path) && isCleanupCandidate(row, group, now, cleanupDays) }
    if (row.tileRoot !== null) tiles.push(entry)
    else if (row.isRoot) pinned.push(entry)
    else groups[GROUPS.indexOf(group)].rows.push(entry)
  }
  for (const group of groups) group.rows.sort(newestRowFirst)
  tiles.sort((a, b) => Number(b.group === 'attention') - Number(a.group === 'attention') ||
    newestRowFirst(a, b))
  return { tiles, pinned, groups }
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
