import { mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setImmediate, setTimeout } from 'node:timers/promises'
import { test } from 'node:test'
import type { JsonValue } from 'orca'
import type { OrcaWorkerApi } from 'orca/worker'
import { assert, hostError, mockHost, mountWorker } from 'orca/testing'
import { fixtureFiles } from './adapters/test-fixtures'
import { AdapterTimeoutError, CommandFailedError, exec, type Exec } from './adapters/exec'
import { readGitHubRepository, readGitStatus } from './adapters/git'
import { listPullRequests } from './adapters/github'
import { listSessions, listWorkspaces } from './adapters/host'
import { ledgerDirectory, listLedgers, parseLedger } from './adapters/ledger'
import { listGoals } from './adapters/ols'
import { listWorktrees, readConversation } from './adapters/orca'
import { lastSnapshotPath, readLastSnapshot, writeLastSnapshot } from './adapters/snapshot-store'
import { createTaskListCache, listTaktTasks, readPipelineRuns, readStepLog, readTaktProject } from './adapters/takt'
import { launcherDirectory, listLaunchers, parseLauncher } from './adapters/takt-launchers'
import { cleanNumberEntries, cleanTileName, readTileMemory, tileMemoryPath, trimTileMemory, writeTileMemory } from './adapters/tile-memory'
import { activityLabel, parseTranscript, readPaneTranscript, readTranscript, readTranscriptLink, resultSummary, toolDetail, toolName, transcriptLinkPath } from './adapters/transcript'
import { buildRunProgress, buildTasks, countInterventions, groupAndSort, isCleanupCandidate, observeLedgerActivity, parseRootsSetting, parseStepLog } from './model'
import { classifyRow } from './row-state.js'
import { createActivate } from './worker'

type CommandReply = { stdout?: unknown; delayMs?: number; error?: { timeout?: boolean; code?: string | number; stdout?: string } }
type CommandRule = CommandReply & { file: string; args?: string[]; cwd?: string; folder?: string | null; replies?: CommandReply[] }
type Files = Record<string, { text?: string; json?: unknown; replaceText?: string; directory?: boolean; link?: string } | null>
type Failure = { error: { code: string; message: string }; delayMs?: number } | { hang: true }
type HostData = { settings?: Record<string, unknown> | Failure; workspaces?: unknown[] | Failure; sessions?: Record<string, unknown> }
type BoardStep = HostData & { method: string; params?: unknown; now?: number; files?: Files; commands?: CommandRule[]; stored?: boolean }
type Call = [operation: string, args: unknown[]]
type Input = HostData & {
  files?: Files; commands?: CommandRule[]; steps?: BoardStep[]; calls?: Call[];
  ledgerDir?: string; launcherDir?: string; now?: number; sourceTimeoutMs?: number; githubTimeoutMs?: number;
}
type Fixture = { description: string; target: string; input: Input; expected?: unknown; rustExpected?: unknown; knownDifference?: string; expectedJson?: string; rustExpectedJson?: string }

const directory = fileURLToPath(new URL('../../../../crates/agent-board-core/tests/golden/', import.meta.url))
const fixedTime = Date.UTC(2026, 0, 15)
const stop = () => new Promise<never>(() => {})
const text = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value)

async function fixturePaths(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true })
  return (await Promise.all(entries.map((entry) => {
    const child = join(path, entry.name)
    return entry.isDirectory() ? fixturePaths(child) : entry.name.endsWith('.json') ? [child] : []
  }))).flat().sort()
}

function orderedCalls(calls: unknown[]) {
  // Independent commands can complete in either order. Retain the call order for the same command and arguments.
  const groups = new Map<string, unknown[]>()
  for (const call of calls as { file: string; args: string[]; cwd: string | null }[]) {
    const key = JSON.stringify([call.file, call.args, call.cwd])
    const group = groups.get(key) ?? []
    group.push(call)
    groups.set(key, group)
  }
  return Object.fromEntries(groups)
}

function fixtureRunner(board: boolean) {
  let rules: CommandRule[] = []
  let counts = new Map<CommandRule, number>()
  let calls: unknown[] = []
  const run: Exec = async (file, args, options) => {
    const env = Object.fromEntries(['GH_CONFIG_DIR', 'GH_PROMPT_DISABLED', 'TAKT_NO_ARCHIVE'].flatMap((key) =>
      options.env?.[key] !== undefined && (key !== 'GH_CONFIG_DIR' || options.env[key] !== process.env[key])
        ? [[key, options.env[key]]] : []))
    const cwd = options.cwd ?? null
    calls.push({ file, args, cwd, timeoutMs: options.timeoutMs, env, stdoutToFile: options.stdoutToFile === true })
    const rule = rules.find((rule) => rule.file === file && (rule.cwd === undefined || rule.cwd === cwd) &&
      (rule.folder === undefined || rule.folder === (env.GH_CONFIG_DIR ?? null)) && rule.args?.every((arg) => args.includes(arg)) !== false)
    if (!rule) {
      if (!board) throw new Error(`Unexpected command: ${file} ${args.join(' ')}`)
      if (file === 'orca' && args[0] === 'worktree') return '{"result":{"worktrees":[]}}'
      if (file === 'git' && args.includes('status')) return '# branch.upstream origin/main\n# branch.ab +0 -0\n'
      if (file === 'git' && args.includes('remote.origin.url')) throw new CommandFailedError(file, 1, {})
      if (file === 'takt') return '{"tasks":[]}'
      throw new Error(`Unexpected command: ${file} ${args.join(' ')}`)
    }
    const index = counts.get(rule) ?? 0
    counts.set(rule, index + 1)
    const reply = rule.replies?.[index] ?? rule
    if (reply.delayMs) await setTimeout(reply.delayMs)
    if (reply.error?.timeout) throw new AdapterTimeoutError(file)
    if (reply.error) throw new CommandFailedError(file, reply.error.code ?? null, { stdout: reply.error.stdout })
    return text(reply.stdout)
  }
  return {
    run,
    set(next: CommandRule[]) { rules = next; counts = new Map(); calls = [] },
    calls: () => orderedCalls(calls)
  }
}

async function outcome(operation: () => unknown, board = false) {
  try {
    return { result: await operation() }
  } catch (reason) {
    const error = reason as Error & { code?: string | number | null; stdout?: string }
    return board
      ? { error: { code: error.code ?? 'failed', message: error.message } }
      : { error: { name: error.name, message: error.message, ...(error instanceof CommandFailedError ? { code: error.code, stdout: error.stdout !== undefined && error.stdout.length > 1024 ? { length: error.stdout.length } : error.stdout } : {}) } }
  }
}

type TaskInput = Parameters<typeof buildTasks>[0]
type PreviousActivity = Parameters<typeof observeLedgerActivity>[0]
type TileMemory = Parameters<typeof trimTileMemory>[0]
type Snapshot = Parameters<typeof writeLastSnapshot>[1]
function revive(_key: string, value: unknown) {
  if (value && typeof value === 'object' && '$map' in value) return new Map(value.$map as [unknown, unknown][])
  if (value && typeof value === 'object' && '$set' in value) return new Set(value.$set as unknown[])
  return value
}
function replaceMaps(_key: string, value: unknown) {
  if (value instanceof Map) return Object.fromEntries(value)
  return value
}

async function applyFiles(base: string, files: Files = {}) {
  for (const [relative, entry] of Object.entries(files)) {
    const path = join(base, relative)
    if (entry === null) await rm(path, { force: true, recursive: true })
    else if (entry.directory) await mkdir(path, { recursive: true })
    else {
      if (entry.replaceText !== undefined) await rm(path, { force: true, recursive: true })
      await mkdir(dirname(path), { recursive: true })
      if (entry.link !== undefined) await symlink(entry.link, path)
      else await writeFile(path, entry.replaceText ?? entry.text ?? JSON.stringify(entry.json))
    }
  }
}

async function answer(value: unknown): Promise<unknown> {
  if (value && typeof value === 'object') {
    if ('hang' in value) return setTimeout(400, undefined)
    if ('error' in value) {
      if ('delayMs' in value && typeof value.delayMs === 'number') await setTimeout(value.delayMs)
      const failure = value.error as { code: string; message: string }
      throw hostError(failure.code, failure.message)
    }
  }
  return value
}

function fixtureHost(current: () => HostData) {
  return mockHost({
    capabilities: ['workspace:read', 'history:read', 'agent:read', 'settings:own'],
    results: {
      'workspace.list': async () => {
        const workspaces = await answer(current().workspaces ?? [])
        return { workspaces, truncated: false }
      },
      'agent.listSessions': async ({ workspaceId }: { workspaceId: string }) =>
        answer(current().sessions?.[workspaceId] ?? { sessions: [], truncated: false })
    }
  })
}

async function boardFixture(input: Input, base: string, runner: ReturnType<typeof fixtureRunner>) {
  let current: HostData = input
  let now = input.now ?? fixedTime
  let writing: Promise<void> | undefined
  const host = fixtureHost(() => current)
  const activate = createActivate({
    home: () => base, now: () => now, sourceTimeoutMs: input.sourceTimeoutMs ?? 20_000, githubTimeoutMs: input.githubTimeoutMs ?? 30_000,
    listWorktrees: () => listWorktrees(runner.run), listSessions, listWorkspaces,
    readTaktProject: (path, at, _run, cache) => readTaktProject(path, at, runner.run, cache),
    readPipelineRuns, listGoals,
    listLedgers: (home, _env, skip) => listLedgers(home, { AGENT_BOARD_LEDGER_DIR: input.ledgerDir }, skip),
    listLaunchers: (home, _env, skip) => listLaunchers(home, { AGENT_BOARD_TAKT_LAUNCHER_DIR: input.launcherDir }, skip),
    listPullRequests: (repo, folder) => listPullRequests(repo, folder, runner.run),
    readGitHubRepository: (path) => readGitHubRepository(path, runner.run),
    readGitStatus: (path) => readGitStatus(path, runner.run),
    readLastSnapshot, readTileMemory, writeTileMemory,
    writeLastSnapshot: (path, snapshot) => { writing = writeLastSnapshot(path, snapshot); return writing }
  } satisfies Parameters<typeof createActivate>[0], {
    readConversation: (id, limit) => readConversation(id, limit, runner.run), readPaneTranscript, readStepLog,
    sendToChat: stop, sendToTerminal: stop, tellRun: stop, readTerminalScreen: stop, sendTerminalKeys: stop
  })
  function getSettings(): Promise<Record<string, JsonValue>>
  function getSettings(key: string): Promise<JsonValue | undefined>
  async function getSettings(key?: string) {
    const settings = await answer(current.settings ?? {}) as Record<string, JsonValue> | undefined
    return key === undefined ? settings ?? {} : settings?.[key]
  }
  const worker = await mountWorker({ default: (orca) => activate({
    ...orca,
    settings: { ...orca.settings, get: getSettings }
  }) }, { host })
  const results = []
  try {
    for (const step of input.steps ?? []) {
      current = { ...current, ...step }
      now = step.now ?? now
      await applyFiles(base, step.files)
      runner.set(step.commands ?? input.commands ?? [])
      const before = host.calls.length
      const result = await outcome(() => worker.request(step.method as 'board.snapshot', step.params as { scope: 'all' }), true)
      await writing?.catch(() => {})
      await setImmediate()
      results.push({ ...result, calls: runner.calls(), hostCalls: host.calls.slice(before).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
        ...(step.stored ? { snapshot: await readLastSnapshot(lastSnapshotPath(base)), memory: await readTileMemory(tileMemoryPath(base)) } : {}) })
    }
  } finally {
    await worker.deactivate()
  }
  return results
}

async function operations(input: Input, base: string, runner: ReturnType<typeof fixtureRunner>) {
  const cache = createTaskListCache()
  const host = fixtureHost(() => input)
  let workerHost: OrcaWorkerApi['host'] | undefined
  const worker = await mountWorker({ default: (orca) => { workerHost = orca.host } }, { host })
  const run = runner.run
  const skipped: string[] = []
  const operations = {
    listWorktrees: () => listWorktrees(run),
    readConversation: (id: string, limit: number) => readConversation(id, limit, run),
    readGitStatus: (path: string) => readGitStatus(path, run),
    readGitHubRepository: (path: string) => readGitHubRepository(path, run),
    listPullRequests: (repo: string, folder?: string) => listPullRequests(repo, folder, run),
    listTaktTasks: (path: string) => listTaktTasks(path, run),
    readTaktProject: (path: string, now: number) => readTaktProject(path, now, run, cache),
    readPipelineRuns,
    readStepLog,
    listGoals: () => listGoals(base, (gid) => skipped.push(gid)),
    listLedgers: (folder?: string) => listLedgers(base, { AGENT_BOARD_LEDGER_DIR: folder }, (file) => skipped.push(file)),
    ledgerDirectory: (folder?: string) => ledgerDirectory(base, { AGENT_BOARD_LEDGER_DIR: folder }),
    parseLedger,
    listLaunchers: (folder?: string) => listLaunchers(base, { AGENT_BOARD_TAKT_LAUNCHER_DIR: folder }, (file) => skipped.push(file)),
    launcherDirectory: (folder?: string) => launcherDirectory(base, { AGENT_BOARD_TAKT_LAUNCHER_DIR: folder }),
    parseLauncher,
    listWorkspaces: () => listWorkspaces(workerHost!),
    listSessions: (id: string) => listSessions(workerHost!, id),
    readLastSnapshot,
    writeLastSnapshot: async (path: string, snapshot: Snapshot) => { await writeLastSnapshot(path, snapshot); return null },
    readTileMemory,
    writeTileMemory: async (path: string, memory: TileMemory) => { await writeTileMemory(path, memory); return null },
    permissions: async (path: string) => (await stat(path)).mode & 0o777,
    listDirectory: async (path: string) => (await readdir(path)).sort(),
    applyFiles: async (files: Files) => { await applyFiles(base, files); return null },
    cleanNumberEntries, cleanTileName, trimTileMemory,
    activityLabel, parseTranscript, readPaneTranscript, readTranscript, readTranscriptLink, resultSummary, toolDetail, toolName, transcriptLinkPath,
    buildRunProgress, buildTasks: (input: TaskInput) => buildTasks(input), countInterventions, groupAndSort, isCleanupCandidate,
    observeLedgerActivity: (previous: PreviousActivity, ...rest: [Parameters<typeof observeLedgerActivity>[1], ReadonlySet<string>]) =>
      observeLedgerActivity(previous, ...rest),
    parseRootsSetting, parseStepLog, classifyRow,
    exec: async (script: string, timeoutMs: number, stdoutToFile: boolean, program = '/bin/sh') =>
      (await exec(program, ['-c', script], { timeoutMs, stdoutToFile, env: { HOME: base, PATH: base } })).length
  }
  try {
    const results = []
    for (const [name, args] of input.calls ?? []) {
      const operation = (operations as unknown as Record<string, (...args: unknown[]) => unknown>)[name]
      assert.ok(operation, `unknown operation ${name}`)
      results.push(await outcome(() => operation(...args)))
    }
    return { results, calls: runner.calls(), skipped: skipped.sort() }
  } finally {
    await worker.deactivate()
  }
}

test('Agent Board golden scenarios match TypeScript', async (t) => {
  const paths = await fixturePaths(directory)
  assert.ok(paths.length > 0)
  for (const path of paths) {
    const fixture = JSON.parse(await readFile(path, 'utf8')) as Fixture
    await t.test(fixture.description, () => fixtureFiles(async (base) => {
      const input = JSON.parse(JSON.stringify(fixture.input).replaceAll('{{base}}', base), revive) as Input
      const runner = fixtureRunner(fixture.target === 'board')
      runner.set(input.commands ?? [])
      await applyFiles(base, input.files)
      const produced = fixture.target === 'board' ? await boardFixture(input, base, runner) : await operations(input, base, runner)
      const actualJson = JSON.stringify(produced, replaceMaps).replaceAll(base, '{{base}}')
      if (fixture.expectedJson !== undefined) {
        assert.ok(fixture.knownDifference?.trim(), path)
        if (process.env.GOLDEN_WRITE === '1') {
          await writeFile(path, JSON.stringify({ ...fixture, expectedJson: actualJson }, null, 2) + '\n')
        } else {
          assert.equal(actualJson, fixture.expectedJson, path)
        }
        return
      }
      const actual: unknown = JSON.parse(actualJson)
      if (process.env.GOLDEN_WRITE === '1') {
        await writeFile(path, JSON.stringify({ ...fixture, expected: actual }, null, 2) + '\n')
      } else {
        assert.deepEqual(actual, fixture.expected, path)
      }
    }))
  }
})
