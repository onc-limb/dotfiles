import { homedir } from 'node:os'
import type { OrcaWorkerApi } from 'orca/worker'
import { rootForPath, buildTasks, groupAndSort, observeLedgerActivity, parseRootsSetting, type LedgerActivity } from './model'
import { pathKey } from './paths.js'
import type {
  AdapterErrorEntry, Agent, BoardAppearance, DialogAnswerResult, BoardSnapshot, GitStatus, PullRequest, Root,
  SendInput, SendResult, SendTarget, Session, SnapshotScope, TaktLauncher, TaktProject, TaktRunAddress, TaskLedger, Workspace,
  TileMemory, WorkspaceRefresh, Worktree
} from './protocol'
import {
  ANSWER_DIALOG, CONVERSATION, LAST_SNAPSHOT, READ_DIALOG, MAX_CONVERSATION_MESSAGES, REFRESH_WORKSPACE, RENAME_TILE, SAVE_TILE_NUMBERS, SEND, SNAPSHOT,
  TAKT_STEPS, TILE_MEMORY
} from './requests.js'
import { listWorktrees, readConversation, readTerminalScreen, sendTerminalKeys, sendToChat, sendToTerminal } from './adapters/orca'
import { dialogKeys, parseTerminalDialog } from './terminal-dialog'
import { listSessions, listWorkspaces } from './adapters/host'
import { createTaskListCache, readPipelineRuns, readStepLog, readTaktProject, tellRun } from './adapters/takt'
import { listGoals } from './adapters/ols'
import { listLedgers } from './adapters/ledger'
import { listLaunchers } from './adapters/takt-launchers'
import { listPullRequests } from './adapters/github'
import { readGitHubRepository, readGitStatus } from './adapters/git'
import { lastSnapshotPath, readLastSnapshot, writeLastSnapshot } from './adapters/snapshot-store'
import { readPaneTranscript } from './adapters/transcript'
import { cleanNumberEntries, cleanTileName, readTileMemory, tileMemoryPath, trimTileMemory, writeTileMemory } from './adapters/tile-memory'
import { OPEN_BOARD_COMMAND, openBoard } from './open-board'
import { GITHUB_SOURCE_TIMEOUT, SOURCE_TIMEOUT, withTimeout, AdapterTimeoutError, SendOutcomeUnknownError } from './adapters/exec'

const realDeps = {
  home: homedir, now: Date.now, sourceTimeoutMs: SOURCE_TIMEOUT, githubTimeoutMs: GITHUB_SOURCE_TIMEOUT,
  listWorktrees, listSessions, listWorkspaces, readTaktProject, readPipelineRuns,
  listGoals, listLedgers, listLaunchers, listPullRequests, readGitHubRepository, readGitStatus, readLastSnapshot,
  writeLastSnapshot, readTileMemory, writeTileMemory
}

type Dependencies = typeof realDeps
const realIO = { sendToChat, sendToTerminal, tellRun, readConversation, readPaneTranscript, readStepLog, readTerminalScreen, sendTerminalKeys }
type BoardIO = typeof realIO

type Settled<T> = { values: T[]; failure?: string }

function errorMessage(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason)
}

function invalidParams(message: string) {
  return Object.assign(new Error(message), { code: 'invalid_params' })
}

function nonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isRunAddress(target: TaktRunAddress | undefined | null) {
  return nonBlank(target?.projectPath) && nonBlank(target?.runSlug)
}

function isSendInput(input: SendInput | undefined) {
  if (!nonBlank(input?.text)) return false
  const { mode, target } = input
  if (target?.kind === 'chat') {
    return (mode === 'queue' || mode === 'now') && nonBlank(target.orcaSessionId) && nonBlank(target.paneKey)
  }
  if (mode !== 'queue') return false
  if (target?.kind === 'terminal') return nonBlank(target.paneKey) && nonBlank(target.terminalId) &&
    (target.orcaSessionId === undefined || nonBlank(target.orcaSessionId))
  return target?.kind === 'takt' && isRunAddress(target)
}

function matchesAgent(agent: Agent, target: Exclude<SendTarget, { kind: 'takt' }>) {
  return agent.channel === target.kind && agent.paneKey === target.paneKey &&
    (target.orcaSessionId === undefined || agent.orcaSessionId === target.orcaSessionId)
}

function findRun(project: TaktProject | null | undefined, { projectPath, runSlug }: TaktRunAddress) {
  return project?.projectPath === projectPath ? project.tasks.find((task) => task.runSlug === runSlug) : undefined
}

function combineErrors(messages: Iterable<string>) {
  return [...new Set(messages)].join(' / ') || undefined
}

async function collect<T>(jobs: Promise<T>[]): Promise<Settled<T>> {
  const outcomes = await Promise.allSettled(jobs)
  const failures = outcomes.filter((result) => result.status === 'rejected')
  return {
    values: outcomes.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []),
    failure: combineErrors(failures.map(({ reason }) => errorMessage(reason)))
  }
}

function withKey(key: string, message: string) {
  return message.includes(key) ? message : `${key}: ${message}`
}

const HISTORY_CONCURRENCY = 2
// After a key, Claude Code redraws its dialog (the next question, or none) within this time.
const DIALOG_SETTLE_MS = 400
const LEDGER_SOURCE = 'ledger'
const LAUNCHER_SOURCE = 'takt launchers'

async function settleInBatches<T, R>(items: T[], size: number, run: (item: T) => Promise<R>) {
  const results: PromiseSettledResult<R>[] = []
  for (let index = 0; index < items.length; index += size) {
    results.push(...await Promise.allSettled(items.slice(index, index + size).map(run)))
  }
  return results
}

// Like collect, but keyed by input, so a failed key can fall back to its previous value.
async function collectByKey<T>(keys: string[], read: (key: string) => Promise<T>) {
  const outcomes = await Promise.allSettled(keys.map((key) => Promise.resolve().then(() => read(key))))
  const values = new Map<string, T>()
  outcomes.forEach((result, index) => { if (result.status === 'fulfilled') values.set(keys[index], result.value) })
  return {
    values,
    failure: combineErrors(outcomes.flatMap((result, index) =>
      result.status === 'rejected' ? [withKey(keys[index], errorMessage(result.reason))] : []))
  }
}

function localWorktrees(roots: Root[], worktrees: Worktree[]) {
  return worktrees.filter(({ path, hostId, repo }) => repo && (!hostId || hostId === 'local') && rootForPath(roots, path))
}

function workspaceFor(workspaces: Workspace[], target: WorkspaceRefresh) {
  const id = target.workspaceListId ?? target.workspaceId
  const path = target.path
  return workspaces.find((ws) => ws.id === id) ??
    (path ? workspaces.find((ws) => pathKey(ws.path) === pathKey(path)) : undefined)
}

export function createActivate(deps: Dependencies, io: BoardIO = realIO) {
  return function activate(orca: OrcaWorkerApi) {
    const home = deps.home()
    const errors = new Map<string, string>()
    const historyFailures = new Map<string, string>()
    let roots: Root[] = []
    let appearance: BoardAppearance = 'app'
    let cleanupDays = 7
    let worktrees: Worktree[] = []
    let workspaces: Workspace[] = []
    let sessions: Session[] = []
    let taktProjects: TaktProject[] = []
    const taskLists = createTaskListCache()
    let lastSnapshot: BoardSnapshot | null = null
    const snapshotPath = lastSnapshotPath(home)
    let storedSnapshot: Promise<BoardSnapshot | null> | undefined
    let writing = false
    let unwritten: BoardSnapshot | null = null
    let keptSignature: string | undefined
    let goals: Awaited<ReturnType<Dependencies['listGoals']>> = []
    let ledgers: TaskLedger[] = []
    let launchers: TaktLauncher[] = []
    let ledgerActivity = new Map<string, LedgerActivity>()
    let prsByPath = new Map<string, PullRequest[]>()
    // The gh config folder (undefined = the usual gh) that last read each repository.
    const ghAccounts = new Map<string, string | undefined>()
    let gitByPath = new Map<string, GitStatus>()
    let initialized = false

    function recordError(source: string, message?: string) {
      if (message) errors.set(source, message)
      else errors.delete(source)
    }

    async function source<T>(name: string, read: () => Promise<T>, timeoutMs = deps.sourceTimeoutMs): Promise<T | undefined> {
      const settled = await collect([withTimeout(Promise.resolve().then(read), timeoutMs, name)])
      recordError(name, settled.failure)
      return settled.values[0]
    }

    async function loadSettings() {
      const settings = await source('settings', () => orca.settings.get())
      if (!settings) return false
      const { roots: parsed, errors: invalid } = parseRootsSetting(typeof settings.roots === 'string' ? settings.roots : '', home)
      recordError('settings', invalid.length ? `ルートの形式を確認してください（${invalid.map(({ line }) => line).join(', ')} 行目）` : undefined)
      const changed = JSON.stringify(roots) !== JSON.stringify(parsed)
      roots = parsed
      appearance = settings.appearance === 'light' || settings.appearance === 'dark' ? settings.appearance : 'app'
      cleanupDays = typeof settings.cleanupDays === 'number' && Number.isInteger(settings.cleanupDays) &&
        settings.cleanupDays >= 0 ? settings.cleanupDays : 7
      return changed
    }

    async function refreshOrca(target?: WorkspaceRefresh) {
      const [trees, spaces] = await Promise.all([
        source('orca', deps.listWorktrees), source('workspace', () => deps.listWorkspaces(orca.host))
      ])
      const before = target ? workspaceFor(workspaces, target) : undefined
      const after = target && !target.removed && spaces ? workspaceFor(spaces, target) : undefined
      const requestedId = target?.workspaceListId ?? target?.workspaceId
      const removed = target?.removed === true || (spaces !== undefined && !after && !!before)
      const id = removed ? requestedId ?? before?.id : after?.id ?? before?.id ?? requestedId
      const path = after?.path ?? before?.path ?? target?.path
      if (!removed && (!target || !path)) {
        if (trees) worktrees = trees
        if (spaces) workspaces = spaces
      } else {
        const host = after?.hostId ?? before?.hostId ?? 'local'
        const matches = (item: { path: string; hostId?: string | null }) =>
          path !== undefined && pathKey(item.path) === pathKey(path) && (item.hostId ?? 'local') === host
        if (trees || removed) {
          worktrees = [
            ...worktrees.filter((tree) => !matches(tree)),
            ...(!removed ? trees?.filter(matches) ?? [] : [])
          ]
        }
        if (spaces || removed) {
          workspaces = [...workspaces.filter((ws) => ws.id !== id && ws.id !== before?.id && !matches(ws)),
            ...(after ? [after] : [])]
        }
      }
      const ids = removed ? [] : id ? [id] : workspaces.map((workspace) => workspace.id)
      // Orca refuses too many session scans at once, so read the workspaces a few at a time.
      const results = await settleInBatches(ids, HISTORY_CONCURRENCY, (workspaceId) =>
        withTimeout(Promise.resolve().then(() => deps.listSessions(orca.host, workspaceId)), deps.sourceTimeoutMs, 'history'))
      if (!removed && !id && spaces) {
        const present = new Set(ids)
        sessions = sessions.filter((session) => session.workspaceId !== null && present.has(session.workspaceId))
        for (const workspaceId of historyFailures.keys()) {
          if (!present.has(workspaceId)) historyFailures.delete(workspaceId)
        }
      }
      const updated = new Set<string>()
      const invalidated = removed ? [id, before?.id] : before && after && before.id !== after.id ? [before.id] : []
      for (const workspaceId of invalidated) {
        if (workspaceId === undefined) continue
        historyFailures.delete(workspaceId)
        updated.add(workspaceId)
      }
      const fresh = results.flatMap((result, index) => {
        const workspaceId = ids[index]
        if (result.status === 'rejected') {
          historyFailures.set(workspaceId, errorMessage(result.reason))
          return []
        }
        // Hitting the 200-session limit is normal for busy workspaces (TAKT step sessions), not an error.
        historyFailures.delete(workspaceId)
        updated.add(workspaceId)
        return result.value.sessions
      })
      sessions = [...sessions.filter((session) => !updated.has(session.workspaceId ?? '')), ...fresh]
      recordError('history', combineErrors(historyFailures.values()))
    }

    // When a source fails or times out, keep what it last returned, per path, instead of blanking it.
    async function readProjects(paths: string[], now: number) {
      const previous = new Map(taktProjects.map((project) => [pathKey(project.projectPath), project]))
      // A worktree with no tasks.yaml may hold the runs takt-wt started in it with `takt --pipeline`.
      const found = await source('takt', () => collectByKey(paths, async (path) =>
        await deps.readTaktProject(path, now, undefined, taskLists) ?? await deps.readPipelineRuns(path, now)))
      if (!found) return paths.flatMap((path) => previous.get(path) ?? [])
      recordError('takt', found.failure)
      return paths.flatMap((path) => found.values.has(path) ? found.values.get(path) ?? [] : previous.get(path) ?? [])
    }

    // git is only used to decide cleanup candidates, so an unread path stays unknown rather than
    // reusing a stale "clean" value.
    async function readGit(paths: string[]) {
      const found = await source('git', () => collectByKey(paths, (path) => deps.readGitStatus(path)))
      if (!found) return new Map<string, GitStatus>()
      recordError('git', found.failure)
      return found.values
    }

    async function readGitHub(paths: string[]) {
      const found = await source('github', async () => {
        const repos = await collect(paths.map(async (path) => [path, await deps.readGitHubRepository(path)] as const))
        // A repository is read with one gh account. The root's gh config folder goes first; when that account cannot read
        // it (a personal repository can sit inside a work root), the usual gh and the other roots' folders follow.
        // The folder that worked is tried first next time, so a refresh normally makes only the two usual gh calls.
        const preferred = new Map<string, (string | undefined)[]>()
        for (const [path, repo] of repos.values) {
          if (repo) preferred.set(repo, [...(preferred.get(repo) ?? []), rootForPath(roots, path)?.ghConfigDir])
        }
        const everyFolder = [undefined, ...roots.flatMap(({ ghConfigDir }) => ghConfigDir ? [ghConfigDir] : [])]
        const prs = await collect([...preferred].map(async ([repo, folders]) => {
          const order = [...new Set([...(ghAccounts.has(repo) ? [ghAccounts.get(repo)] : []), ...folders, ...everyFolder])]
          let firstError: unknown
          for (const ghConfigDir of order) {
            try {
              const found = await deps.listPullRequests(repo, ghConfigDir)
              ghAccounts.set(repo, ghConfigDir)
              return [repo, found] as const
            } catch (error) {
              firstError ??= error
              // A timeout is not an account that cannot see the repository; another account would only wait again.
              if (error instanceof AdapterTimeoutError) break
            }
          }
          // Name the repository, so a failure such as no account seeing it can be traced.
          throw new Error(`${repo}: ${errorMessage(firstError)}`, { cause: firstError })
        }))
        const byRepo = new Map(prs.values)
        return {
          failure: [repos.failure, prs.failure].filter(Boolean).join(' / '),
          entries: repos.values.flatMap(([path, repo]) => {
            const value = repo === null ? [] : byRepo.get(repo)
            return value ? [[path, value] as const] : []
          })
        }
      }, deps.githubTimeoutMs)
      const prs = new Map(paths.flatMap((path) => {
        const value = prsByPath.get(path)
        return value ? [[path, value] as const] : []
      }))
      if (!found) return prs
      recordError('github', found.failure)
      for (const [path, value] of found.entries) prs.set(path, value)
      return prs
    }

    async function refresh(scope: SnapshotScope, target?: WorkspaceRefresh): Promise<BoardSnapshot> {
      const settingsChanged = await loadSettings()
      if (!initialized || settingsChanged) {
        scope = 'all'
        target = undefined
      }
      const fast = scope !== 'slow'
      if (fast) {
        const skippedLedgers: string[] = []
        const skippedLaunchers: string[] = []
        const [, freshGoals, freshLedgers, freshLaunchers] = await Promise.all([
          refreshOrca(target),
          target ? undefined : source('ols', async () => {
            const skipped: string[] = []
            const found = await deps.listGoals(home, (gid) => skipped.push(gid))
            recordError('ols goals', skipped.length ? `読めないゴールを省いた: ${skipped.sort().join(', ')}` : undefined)
            return found
          }),
          source(LEDGER_SOURCE, () => deps.listLedgers(home, process.env, (file) => skippedLedgers.push(file))),
          source(LAUNCHER_SOURCE, () => deps.listLaunchers(home, process.env, (file) => skippedLaunchers.push(file)))
        ])
        if (freshGoals !== undefined) goals = freshGoals
        if (freshLedgers !== undefined) {
          ledgers = freshLedgers
          recordError(LEDGER_SOURCE, skippedLedgers.length
            ? `読めない台帳を省いた: ${skippedLedgers.sort().join(', ')}` : undefined)
        }
        if (freshLaunchers !== undefined) {
          launchers = freshLaunchers
          recordError(LAUNCHER_SOURCE, skippedLaunchers.length
            ? `読めない起動元の記録を省いた: ${skippedLaunchers.sort().join(', ')}` : undefined)
        }
      }
      const local = localWorktrees(roots, worktrees)
      const ledgerPaths = new Set(ledgers.map(({ worktreePath }) => pathKey(worktreePath)))
      const worktreePaths = [...new Set([
        ...local.filter(({ kind }) => kind === 'git').map(({ path }) => pathKey(path)),
        ...[...ledgerPaths].filter((path) => rootForPath(roots, path))
      ])]
      const projectPaths = [...new Set([...roots, ...local].map(({ path }) => pathKey(path)))]
      const now = deps.now()
      const slow = scope !== 'fast'
      const [projects, git, prs] = await Promise.all([
        fast && !target ? readProjects(projectPaths, now) : taktProjects,
        slow ? readGit(worktreePaths) : gitByPath,
        slow ? readGitHub(worktreePaths) : prsByPath
      ])
      taktProjects = projects
      gitByPath = git
      prsByPath = prs
      initialized = true
      const rows = buildTasks({
        roots, worktrees, workspaces, sessions, taktProjects, goals, ledgers, ledgerActivity, prsByPath, gitByPath,
        launchers: { records: launchers, now }
      })
      ledgerActivity = observeLedgerActivity(ledgerActivity, rows, ledgerPaths)
      const updatedAt = deps.now()
      lastSnapshot = {
        ...groupAndSort(rows, updatedAt, cleanupDays), roots, appearance, updatedAt,
        errors: [...errors].map(([source, message]): AdapterErrorEntry => ({ source, message }))
      }
      keepSnapshot(lastSnapshot)
      return lastSnapshot
    }

    // One write at a time; snapshots that arrive meanwhile collapse into the newest. A snapshot that differs from the
    // last one kept only in its time is not written again.
    function keepSnapshot(snapshot: BoardSnapshot) {
      const signature = JSON.stringify({ ...snapshot, updatedAt: 0 })
      if (signature === keptSignature) return
      keptSignature = signature
      unwritten = snapshot
      if (writing) return
      writing = true
      void (async () => {
        try {
          while (unwritten) {
            const next = unwritten
            unwritten = null
            try {
              await deps.writeLastSnapshot(snapshotPath, next)
              recordError('last snapshot', undefined)
            } catch (error) {
              keptSignature = undefined
              recordError('last snapshot', `前回の値をファイルに残せませんでした: ${errorMessage(error)}`)
            }
          }
        } finally {
          writing = false
        }
      })()
    }

    function cachedRun(target: TaktRunAddress) {
      return findRun(taktProjects.find(({ projectPath }) => projectPath === target.projectPath), target)
    }

    async function send(input: SendInput, signal: AbortSignal): Promise<SendResult> {
      if (!isSendInput(input)) throw invalidParams('送信先・本文・送信方法を確認してください')
      const { target, text, mode } = input
      const previousRun = target.kind === 'takt' ? cachedRun(target) : undefined
      if (target.kind === 'takt' && taktProjects.find(({ projectPath }) => projectPath === target.projectPath)?.pipeline) {
        return { status: 'failed', message: 'takt-wt で動かしている実行には、ボードから指示を送れません' }
      }
      const previousTree = target.kind !== 'takt'
        ? worktrees.find(({ agents }) => agents.some((agent) => matchesAgent(agent, target))) : undefined
      if (!previousRun && !previousTree) throw invalidParams('ボードにない送り先です')

      const gone = { status: 'gone', message: '送り先は現在利用できません' } as const
      let sending = false
      try {
        signal.throwIfAborted()
        if (target.kind === 'takt') {
          const project = await withTimeout(deps.readTaktProject(target.projectPath, deps.now()), deps.sourceTimeoutMs, 'takt')
          const run = findRun(project, target)
          if (run?.kind !== 'running' || run.name !== previousRun?.name) return gone
          if (!run.worktreePath) return { status: 'failed', message: 'TAKT のワークツリークローンがありません' }
          signal.throwIfAborted()
          sending = true
          await io.tellRun(target.projectPath, target.runSlug, text)
        } else {
          const trees = await withTimeout(deps.listWorktrees(), deps.sourceTimeoutMs, 'orca')
          const previousAgent = previousTree?.agents.find((agent) => matchesAgent(agent, target))
          const freshAgent = trees.find((tree) => tree.path === previousTree?.path &&
            (tree.hostId ?? 'local') === (previousTree?.hostId ?? 'local'))?.agents.find((agent) =>
            matchesAgent(agent, target) && agent.orcaSessionId === previousAgent?.orcaSessionId)
          if (!freshAgent) return gone
          signal.throwIfAborted()
          if (target.kind === 'terminal') {
            sending = true
            // Prefer the handle Orca just listed for this agent over the one the screen remembered.
            await io.sendToTerminal(freshAgent.terminalId ?? target.terminalId, text)
          }
          else {
            if (mode === 'now' && freshAgent.state !== 'working') {
              return { status: 'failed', message: '送り先は作業中ではありません。並ぶを選んでください' }
            }
            sending = true
            await io.sendToChat(target.orcaSessionId, text, mode === 'now')
          }
        }
        return { status: 'accepted', message: '送信を受け付けました' }
      } catch (error) {
        if (sending && (error instanceof SendOutcomeUnknownError || error instanceof AdapterTimeoutError)) {
          return { status: 'unknown', message: errorMessage(error) }
        }
        return { status: 'failed', message: errorMessage(error) }
      }
    }

    // Requests from multiple tabs share these caches. Commit each refresh before the next starts.
    let tail: Promise<unknown> = Promise.resolve()
    function enqueue(scope: SnapshotScope, signal: AbortSignal, target?: WorkspaceRefresh) {
      const result = tail.then(() => {
        signal.throwIfAborted()
        return refresh(scope, target)
      })
      tail = result.catch(() => undefined)
      return result
    }

    orca.panels.handle(SNAPSHOT, (input, { signal }) => {
      const scope = input?.scope
      if (scope !== 'all' && scope !== 'fast' && scope !== 'slow') {
        throw invalidParams('Expected a snapshot scope of all, fast or slow')
      }
      return enqueue(scope, signal)
    })
    // A board that opens shows the last snapshot at once, then asks for a fresh one. Not queued behind refreshes.
    orca.panels.handle(LAST_SNAPSHOT, async () => {
      if (lastSnapshot) return lastSnapshot
      // A worker Orca started again: hand over what the previous one left in the file.
      storedSnapshot ??= deps.readLastSnapshot(snapshotPath).catch(() => null)
      return lastSnapshot ?? await storedSnapshot
    })
    orca.panels.handle(REFRESH_WORKSPACE, (input, { signal }) => enqueue('fast', signal, input))
    orca.panels.handle(CONVERSATION, async (input, { signal }) => {
      const id = input?.orcaSessionId
      const limit = input?.limit
      const agent = nonBlank(id) ? worktrees.flatMap(({ agents }) => agents).find(({ orcaSessionId }) => id === orcaSessionId) : undefined
      if (!agent || !nonBlank(id) || typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_CONVERSATION_MESSAGES) {
        throw invalidParams('会話の送り先または取得件数が無効です')
      }
      signal.throwIfAborted()
      // A Claude Code terminal has its transcript, written as it works; any other agent is read through Orca.
      if (agent.agent === 'claude' && agent.paneKey) {
        const transcript = await io.readPaneTranscript(home, agent.paneKey, limit).catch(() => null)
        signal.throwIfAborted()
        if (transcript) return transcript
      }
      return { ...await io.readConversation(id, limit), source: 'orca' as const }
    })
    // A Claude Code terminal's permission prompt or question with choices, answered from the board by its keys.
    const dialogAgent = (id: unknown, list: Worktree[]) => nonBlank(id)
      ? list.flatMap(({ agents }) => agents).find((agent) => agent.orcaSessionId === id && agent.agent === 'claude' &&
        agent.channel === 'terminal' && nonBlank(agent.terminalId))
      : undefined
    orca.panels.handle(READ_DIALOG, async (input, { signal }) => {
      const agent = dialogAgent(input?.orcaSessionId, worktrees)
      if (!agent?.terminalId) throw invalidParams('ボードにない Claude Code のターミナルです')
      signal.throwIfAborted()
      return parseTerminalDialog(await io.readTerminalScreen(agent.terminalId))
    })
    orca.panels.handle(ANSWER_DIALOG, async (input, { signal }): Promise<DialogAnswerResult> => {
      const answer = input?.answer
      if (!nonBlank(input?.id) || !(answer === 'next' || answer === 'cancel' || (typeof answer === 'number' && Number.isInteger(answer)))) {
        throw invalidParams('答えが無効です')
      }
      if (!dialogAgent(input?.orcaSessionId, worktrees)) throw invalidParams('ボードにない Claude Code のターミナルです')
      try {
        // The handle Orca lists now, as a send does.
        const fresh = dialogAgent(input.orcaSessionId, await withTimeout(deps.listWorktrees(), deps.sourceTimeoutMs, 'orca'))
        if (!fresh?.terminalId) return { status: 'failed', message: '送り先は現在利用できません', dialog: null }
        signal.throwIfAborted()
        // Read the screen again just before typing: a dialog answered in the terminal meanwhile must not get a key
        // that would land in the prompt instead.
        const dialog = parseTerminalDialog(await io.readTerminalScreen(fresh.terminalId))
        if (!dialog || dialog.id !== input.id) return { status: 'changed', dialog }
        const keys = dialogKeys(dialog, answer)
        if (keys === null) throw invalidParams('その選択肢はありません')
        signal.throwIfAborted()
        await io.sendTerminalKeys(fresh.terminalId, keys)
        await new Promise((resolve) => setTimeout(resolve, DIALOG_SETTLE_MS))
        return { status: 'sent', dialog: parseTerminalDialog(await io.readTerminalScreen(fresh.terminalId).catch(() => [])) }
      } catch (error) {
        if ((error as { code?: string }).code === 'invalid_params') throw error
        return { status: 'failed', message: errorMessage(error), dialog: null }
      }
    })
    orca.panels.handle(TAKT_STEPS, (input, { signal }) => {
      const path = isRunAddress(input) ? cachedRun(input)?.runPath : undefined
      if (!path) throw invalidParams('ボードにない TAKT の実行です')
      signal.throwIfAborted()
      return io.readStepLog(path)
    })
    orca.panels.handle(SEND, (input, { signal }) => send(input, signal))

    // Tile places and names, shared by every board tab. Writes go one after another, each with the whole memory.
    const memoryPath = tileMemoryPath(home)
    let memory: Promise<TileMemory> | undefined
    let memoryWrite: Promise<unknown> = Promise.resolve()
    const loadMemory = () => memory ??= deps.readTileMemory(memoryPath).catch((): TileMemory => ({ numbers: {}, names: {} }))
    async function changeMemory(change: (current: TileMemory) => TileMemory) {
      const next = change(await loadMemory())
      memory = Promise.resolve(next)
      const write = memoryWrite.then(() => deps.writeTileMemory(memoryPath, next))
      memoryWrite = write.catch((error: unknown) => orca.log(`tile memory: ${errorMessage(error)}`))
      await memoryWrite
      return next
    }
    orca.panels.handle(TILE_MEMORY, () => loadMemory())
    orca.panels.handle(SAVE_TILE_NUMBERS, async (input) => {
      const view = input?.view
      const entries = cleanNumberEntries(input?.numbers)
      if (typeof view !== 'string' || view.length > 2000 || !entries) throw invalidParams('タイルの番号が無効です')
      await changeMemory((current) => trimTileMemory({ ...current, numbers: { ...current.numbers, [view]: entries } }, view))
      return null
    })
    orca.panels.handle(RENAME_TILE, async (input) => {
      const key = input?.key
      if (!nonBlank(key) || key.length > 500 || (input?.name !== null && typeof input?.name !== 'string')) {
        throw invalidParams('タイルの名前が無効です')
      }
      const name = cleanTileName(input.name)
      const next = await changeMemory((current) => {
        const names = { ...current.names }
        if (name) names[key] = { name, savedAt: deps.now() }
        else delete names[key]
        return trimTileMemory({ ...current, names })
      })
      return next.names[key]?.name ?? null
    })
    orca.commands.register(OPEN_BOARD_COMMAND, async () => {
      orca.log('open-board: run')
      const message = await openBoard(orca.host, await orca.settings.get(), home)
      if (message) orca.log(`open-board: ${message}`)
      return message
    })
  }
}

export default createActivate(realDeps)
