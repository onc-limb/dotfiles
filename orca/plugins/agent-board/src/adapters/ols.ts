import { join } from 'node:path'
import type { OlsGoal } from '../protocol'
import { optionalString, parseJson, record, string } from './exec'
import { readDirectory, readOptional } from './files'

export async function listGoals(home: string): Promise<OlsGoal[]> {
  const directory = join(home, '.ol-soldiers', 'goals')
  const goals = (await readDirectory(directory)).filter((entry) => entry.isDirectory())
  return (await Promise.all(goals.map(async ({ name: gid }) => {
    const path = join(directory, gid)
    const [goal, state] = await Promise.all([
      readOptional(join(path, 'goal.json')), readOptional(join(path, 'state.json'))
    ])
    if (goal === null) return null
    const executionsPath = join(path, 'executions')
    const executions = (await readDirectory(executionsPath)).filter((entry) => entry.isDirectory())
    return {
      gid, title: string(record(parseJson(goal, 'ols goal')).title),
      status: state === null ? 'unknown' : string(record(parseJson(state, 'ols state')).status),
      executions: await Promise.all(executions.map(async ({ name: eid }) => {
        const evaluation = await readOptional(join(executionsPath, eid, 'evaluation', 'evaluation.json'))
        return { eid, conclusion: evaluation === null ? null : optionalString(record(parseJson(evaluation, 'ols evaluation')).conclusion) }
      }))
    }
  }))).filter((goal) => goal !== null)
}
