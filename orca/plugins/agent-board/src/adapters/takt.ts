import { open } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { Step, StepLogEntry, TaktProject, TaktTask } from '../protocol'
import { buildRunProgress, countInterventions, parseStepLogLine } from '../model'
import {
  array, COMMAND_TIMEOUT, exec, JsonParseError, optionalString, parseJson, record, string, timestamp, type Exec
} from './exec'
import { lstatOptional, readDirectory, readOptional, statOptional } from './files'
import { callTaktTool, TaktMcpError } from './mcp'

type TaskEntry = { task: TaktTask; content: string | null }

/** Remembers what `takt list` printed for each project, keyed by the state of its tasks.yaml.
 * `takt list` takes about three seconds a call, and TAKT writes every task state change to tasks.yaml.
 * An unchanged list is still read again after a minute, in case TAKT judges a task by its process. */
export type TaskListCache = Map<string, { stamp: string; readAt: number; entries: TaskEntry[] }>

const TASK_LIST_MAX_AGE_MS = 60_000

export function createTaskListCache(): TaskListCache {
  return new Map()
}

export class UnsafeTaktPathError extends Error {
  constructor(path: string) {
    super(`TAKT path is a symbolic link: ${path}`)
    this.name = 'UnsafeTaktPathError'
  }
}

async function readTaskEntries(projectPath: string, run: Exec): Promise<TaskEntry[]> {
  const fetch = async () => parseJson(await run('takt', ['list', '--non-interactive', '--format', 'json'], {
    cwd: projectPath, timeoutMs: COMMAND_TIMEOUT, env: { ...process.env, TAKT_NO_ARCHIVE: '1' }, stdoutToFile: true
  }), 'takt')
  let value: unknown
  try {
    value = await fetch()
  } catch (error) {
    if (!(error instanceof JsonParseError)) throw error
    value = await fetch()
  }
  return array(record(value).tasks).map((value) => {
    const entry = record(value)
    const data = entry.data == null ? null : record(entry.data)
    const task: TaktTask = {
      name: string(entry.name), kind: string(entry.kind), branch: optionalString(entry.branch),
      worktreePath: optionalString(entry.worktreePath), prUrl: optionalString(entry.prUrl),
      startedAt: timestamp(entry.startedAt), completedAt: timestamp(entry.completedAt)
    }
    return { task, content: optionalString(data?.task) }
  })
}

export async function listTaktTasks(projectPath: string, run: Exec = exec): Promise<TaktTask[]> {
  return (await readTaskEntries(projectPath, run)).map(({ task }) => task)
}

// TAKT uses the first 80 characters of the task input to build a report directory name.
function slugify(input: string) {
  return input.slice(0, 80).toLowerCase().replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 30).replace(/-+$/, '')
}

function orderedRunSlugs({ task, content }: TaskEntry, names: string[]) {
  const nameSlug = slugify(task.name)
  const contentSlug = slugify(content ?? '') || 'task'
  // slugify only produces ASCII letters, digits and hyphens, which are literal here.
  const suffix = '[a-z0-9]{6}(?:-\\d+)?'
  const candidate = new RegExp(`^(\\d{8}-\\d{6})-(?:${nameSlug}-${suffix}|${contentSlug}(?:-${suffix})?)$`)
  const startedAt = task.startedAt === null ? null : new Date(task.startedAt).toISOString()
    .replace(/[-:T]/g, '').slice(0, 14).replace(/(\d{8})(\d{6})/, '$1-$2')
  const matches = [...new Set(names)].filter((name) => {
    const date = candidate.exec(name)?.[1]
    return date !== undefined && (startedAt === null || date >= startedAt)
  }).sort()
  return startedAt === null ? matches.reverse() : matches
}

function matchesTask(content: string | null, task: unknown) {
  if (content === null || typeof task !== 'string') return false
  if (task === content) return true
  const taskDir = /^Implement using only the files in `([^`\r\n]+)`\.(?:\r?\n|$)/.exec(content)?.[1]
  if (!taskDir) return false
  // The saved prompt uses the source task directory name above the staged instruction.
  const header = /^Task: [^\r\n]*\r?\nTask directory: ([^\r\n]+)\r?\n\r?\n/.exec(task)
  return header?.[1] === basename(taskDir)
}

function parseStep(value: unknown): Step {
  const { workflow, step } = record(value)
  return { workflow: string(workflow), step: string(step) }
}

function parseRunMeta(meta: Record<string, unknown>, now: number) {
  const startTime = string(meta.startTime)
  const updatedAt = string(meta.updatedAt)
  const endTime = optionalString(meta.endTime)
  if ([startTime, updatedAt, endTime].some((value) => value !== null && timestamp(value) === null)) {
    throw new Error('Invalid TAKT run timestamp')
  }
  const stack = meta.resume_point == null ? null : record(meta.resume_point).stack
  return buildRunProgress({
    status: string(meta.status), startTime, updatedAt, ...(endTime ? { endTime } : {}),
    currentIteration: Number(meta.currentIteration ?? meta.iterations ?? 0),
    stepExecutions: array(meta.stepExecutions ?? []).map((step) => ({
      ...parseStep(step), count: Number(record(step).count)
    })),
    ...(stack ? { resume_point: { stack: array(stack).map(parseStep) } } : {})
  }, now)
}

export async function readTaktProject(
  projectPath: string, now: number, run: Exec = exec, cache?: TaskListCache
): Promise<TaktProject | null> {
  const directory = join(projectPath, '.takt')
  for (const path of [directory, join(directory, '.gitignore')]) {
    if ((await lstatOptional(path))?.isSymbolicLink()) throw new UnsafeTaktPathError(path)
  }
  const tasks = await statOptional(join(directory, 'tasks.yaml'))
  if (!tasks?.isFile()) return null

  const stamp = [tasks.ino, tasks.size, tasks.mtimeMs, tasks.ctimeMs].join(':')
  const cached = cache?.get(projectPath)
  const reuse = cached?.stamp === stamp && now - cached.readAt < TASK_LIST_MAX_AGE_MS
  const entries = reuse ? cached.entries : await readTaskEntries(projectPath, run)
  if (!reuse) cache?.set(projectPath, { stamp, readAt: now, entries })
  const runsDirectory = (path: string) => join(path, '.takt', 'runs')
  const parent = runsDirectory(projectPath)
  const dirs = new Map<string, Promise<string[]>>()
  function runSlugs(path: string) {
    let names = dirs.get(path)
    if (!names) {
      names = readDirectory(path).then((entries) => entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name))
      dirs.set(path, names)
    }
    return names
  }

  return {
    projectPath,
    tasks: await Promise.all(entries.map(async (entry) => {
      const { task } = entry
      const clone = task.worktreePath ? runsDirectory(task.worktreePath) : parent
      const locations = clone === parent ? [parent] : [clone, parent]
      const candidates = await Promise.all(locations.map(runSlugs))
      for (const slug of orderedRunSlugs(entry, candidates.flat())) {
        let runPath = join(clone, slug)
        let text = await readOptional(join(runPath, 'meta.json'))
        if (text === null && clone !== parent) {
          runPath = join(parent, slug)
          text = await readOptional(join(runPath, 'meta.json'))
        }
        if (text === null) continue
        const meta = record(parseJson(text, 'TAKT run metadata'))
        if (!matchesTask(entry.content, meta.task)) continue

        const instructions = await readOptional(join(parent, slug, 'interventions.jsonl')) ??
          (clone === parent ? null : await readOptional(join(clone, slug, 'interventions.jsonl')))
        return { ...task, runSlug: slug, runPath, progress: parseRunMeta(meta, now), instructions: countInterventions(instructions) }
      }
      return { ...task, instructions: countInterventions(null) }
    }))
  }
}

// How many of a worktree's pipeline runs are read, newest first.
export const PIPELINE_RUNS = 5
const TASK_DIRECTORY = /^Implement using only the files in `([^`\r\n]+)`/

/** The branch a worktree has checked out and the main checkout it belongs to, from its .git file
 * (gitdir: <main>/.git/worktrees/<name>) and that folder's HEAD. */
async function worktreeGit(worktreePath: string) {
  const link = /^gitdir: (.+)$/m.exec(await readOptional(join(worktreePath, '.git')) ?? '')?.[1].trim()
  if (!link) return { branch: null, checkoutPath: null }
  const gitDirectory = isAbsolute(link) ? link : resolve(worktreePath, link)
  const head = await readOptional(join(gitDirectory, 'HEAD'))
  const branch = /^ref: refs\/heads\/(.+)$/m.exec(head ?? '')?.[1].trim() ?? null
  const worktrees = dirname(gitDirectory)
  const checkoutPath = basename(worktrees) === 'worktrees' && basename(dirname(worktrees)) === '.git'
    ? dirname(dirname(worktrees)) : null
  return { branch, checkoutPath }
}

/** The runs takt-wt started in a linked worktree with `takt --pipeline`: they are in no tasks.yaml, so they are read
 * from the worktree's .takt/runs (the newest PIPELINE_RUNS). null when the worktree has no such runs, or has a
 * tasks.yaml (readTaktProject reads it then). */
export async function readPipelineRuns(worktreePath: string, now: number): Promise<TaktProject | null> {
  const directory = join(worktreePath, '.takt')
  const runs = join(directory, 'runs')
  for (const path of [directory, runs]) {
    if ((await lstatOptional(path))?.isSymbolicLink()) throw new UnsafeTaktPathError(path)
  }
  if ((await statOptional(join(directory, 'tasks.yaml')))?.isFile()) return null
  const slugs = (await readDirectory(runs)).filter((entry) => entry.isDirectory()).map(({ name }) => name).sort().reverse()
  const tasks: TaktTask[] = []
  let git: Awaited<ReturnType<typeof worktreeGit>> | undefined
  for (const slug of slugs) {
    if (tasks.length === PIPELINE_RUNS) break
    const runPath = join(runs, slug)
    const text = await readOptional(join(runPath, 'meta.json'))
    if (text === null) continue
    let meta: Record<string, unknown>
    let progress: ReturnType<typeof parseRunMeta>
    try {
      meta = record(parseJson(text, 'TAKT run metadata'))
      progress = parseRunMeta(meta, now)
    } catch {
      // A run TAKT is still writing, or one this reader does not know: the others still show.
      continue
    }
    git ??= await worktreeGit(worktreePath)
    const taskDirectory = TASK_DIRECTORY.exec(typeof meta.task === 'string' ? meta.task : '')?.[1]
    tasks.push({
      name: taskDirectory ? basename(taskDirectory) : slug, kind: typeof meta.status === 'string' ? meta.status : 'unknown',
      branch: git.branch, worktreePath, prUrl: null, startedAt: timestamp(meta.startTime), completedAt: timestamp(meta.endTime),
      runSlug: slug, runPath, progress,
      instructions: countInterventions(await readOptional(join(runPath, 'interventions.jsonl')))
    })
  }
  return tasks.length ? { projectPath: worktreePath, tasks, pipeline: { checkoutPath: git?.checkoutPath ?? null } } : null
}

export async function readStepLog(runPath: string): Promise<StepLogEntry[]> {
  const directory = join(runPath, 'logs')
  if ((await lstatOptional(directory))?.isSymbolicLink()) throw new UnsafeTaktPathError(directory)
  const files = (await readDirectory(directory)).filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
  const steps: StepLogEntry[] = []
  for (const { name } of files) {
    const file = await open(join(directory, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (!file) continue
    try {
      for await (const line of file.readLines()) {
        const step = parseStepLogLine(line)
        if (!step) continue
        if (steps.length === 50) {
          if (step.at < steps[0].at) continue
          steps.shift()
        }
        steps.push(step)
        steps.sort((a, b) => a.at - b.at)
      }
    } finally {
      await file.close()
    }
  }
  return steps
}

export async function tellRun(projectPath: string, runSlug: string, content: string,
  options?: Parameters<typeof callTaktTool>[3]) {
  const result = record(await callTaktTool(projectPath, 'takt_tell_run', { cwd: projectPath, runSlug, content }, options))
  const messages = array(result.content).map(record)
  const text = messages.find((item) => item.type === 'text' && typeof item.text === 'string')?.text
  if (result.isError === true) throw new TaktMcpError(typeof text === 'string' ? text : 'takt_tell_run failed')
  try {
    const acknowledgement = record(parseJson(string(text), 'takt_tell_run'))
    if (acknowledgement.runSlug !== runSlug || typeof acknowledgement.instructionId !== 'number') {
      throw new Error('Unexpected TAKT acknowledgement')
    }
    return { runSlug, instructionId: acknowledgement.instructionId, target: acknowledgement.target }
  } catch (cause) {
    throw new TaktMcpError('takt_tell_run returned an invalid acknowledgement', { cause })
  }
}
