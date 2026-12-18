import { readFileSync } from 'node:fs'
import type { BoardSnapshot, RunProgress, StepExecution, TaskRow } from '../protocol'

type Entry = { operation: string; args: unknown[]; output: unknown }
type RunMeta = {
  status: string
  currentIteration: number
  startTime: string
  updatedAt: string
  endTime?: string
  stepExecutions: StepExecution[]
  resume_point?: { stack: { workflow: string; step: string }[] }
}

function fixtureKey(operation: string, args: unknown[]) {
  return JSON.stringify([operation, args], (_key, value: unknown) => {
    if (value instanceof Map) return { $map: [...value] }
    if (value instanceof Set) return { $set: [...value] }
    return value
  })
}

export function modelFixture(name: string) {
  const file = new URL(`./${name}.json`, import.meta.url)
  const entries: Entry[] = JSON.parse(readFileSync(file, 'utf8'))
  const outputs = new Map(entries.map(({ operation, args, output }) => [fixtureKey(operation, args), output]))

  function output<T>(operation: string, args: unknown[]) {
    const key = fixtureKey(operation, args)
    if (!outputs.has(key)) throw new Error(`No ${operation} fixture for ${name}: ${key}`)
    return structuredClone(outputs.get(key)) as T
  }

  return {
    buildTasks: (input: Record<string, unknown>) => output<TaskRow[]>('buildTasks', [input]),
    groupAndSort: (rows: TaskRow[], now: number, cleanupDays: number) =>
      output<Pick<BoardSnapshot, 'tiles' | 'pinned' | 'groups'>>('groupAndSort', [rows, now, cleanupDays]),
    buildRunProgress: (meta: RunMeta, now: number) => output<RunProgress>('buildRunProgress', [meta, now])
  }
}
