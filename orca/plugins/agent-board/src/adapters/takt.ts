import { basename, join } from 'node:path'
import type { Step, TaktProject, TaktTask } from '../protocol'
import { buildRunProgress, countInterventions } from '../model'
import {
  array, COMMAND_TIMEOUT, exec, JsonParseError, optionalString, parseJson, record, string, timestamp, type Exec
} from './exec'
import { lstatOptional, readDirectory, readOptional, statOptional } from './files'

type TaskEntry = { task: TaktTask; content: string | null }

export class UnsafeTaktPathError extends Error {
  constructor(path: string) {
    super(`TAKT path is a symbolic link: ${path}`)
    this.name = 'UnsafeTaktPathError'
  }
}

async function readTaskEntries(projectPath: string, run: Exec): Promise<TaskEntry[]> {
  const fetch = async () => parseJson(await run('takt', ['list', '--non-interactive', '--format', 'json'], {
    cwd: projectPath, timeoutMs: COMMAND_TIMEOUT, env: { ...process.env, TAKT_NO_ARCHIVE: '1' }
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

export async function readTaktProject(projectPath: string, now: number, run: Exec = exec): Promise<TaktProject | null> {
  const directory = join(projectPath, '.takt')
  for (const path of [directory, join(directory, '.gitignore')]) {
    if ((await lstatOptional(path))?.isSymbolicLink()) throw new UnsafeTaktPathError(path)
  }
  if (!(await statOptional(join(directory, 'tasks.yaml')))?.isFile()) return null

  const entries = await readTaskEntries(projectPath, run)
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
        const text = await readOptional(join(clone, slug, 'meta.json')) ??
          (clone === parent ? null : await readOptional(join(parent, slug, 'meta.json')))
        if (text === null) continue
        const meta = record(parseJson(text, 'TAKT run metadata'))
        if (!matchesTask(entry.content, meta.task)) continue

        const instructions = await readOptional(join(parent, slug, 'interventions.jsonl')) ??
          (clone === parent ? null : await readOptional(join(clone, slug, 'interventions.jsonl')))
        return { ...task, progress: parseRunMeta(meta, now), instructions: countInterventions(instructions) }
      }
      return { ...task, instructions: countInterventions(null) }
    }))
  }
}
