import { join } from 'node:path'
import type { Quota } from '../protocol'
import { parseJson, record } from './exec'
import { readDirectory, readOptional } from './files'

export async function readQuota(home: string): Promise<Quota | null> {
  const dir = join(home, '.local', 'state', 'agents')
  const profiles = (await readDirectory(dir)).filter((entry) =>
    entry.isFile() && /^quota-claude-.+\.json$/.test(entry.name))
  const quotas = await Promise.all(profiles.map(async ({ name }) => {
    const text = await readOptional(join(dir, name))
    if (text === null) return null
    const { windows, updated_at } = record(parseJson(text, 'Claude quota'))
    const input = record(windows)
    const output: Quota['windows'] = {}
    for (const key of ['5h', 'week'] as const) {
      if (input[key] == null) continue
      const { pct, resets_at } = record(input[key])
      if (typeof pct !== 'number' || !Number.isFinite(pct)) throw new Error('Invalid quota percentage')
      output[key] = { pct, resetsAt: typeof resets_at === 'number' ? resets_at : null }
    }
    if (typeof updated_at !== 'number' || !Number.isFinite(updated_at)) throw new Error('Invalid quota update time')
    return { windows: output, updatedAt: updated_at }
  }))
  return quotas.filter((quota) => quota !== null).sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null
}
