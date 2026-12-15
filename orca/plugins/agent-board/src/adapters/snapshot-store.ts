import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { BoardSnapshot } from '../protocol'
import { readOptional } from './files'

// Orca reaps an idle worker, and with it the snapshot kept in memory. The last snapshot is also kept
// in a file so that a board opened after that draws at once. It holds work data: it stays on this
// machine, readable by its owner only.

/** Raise this when BoardSnapshot changes shape: a file written by an older board is then ignored. */
export const SNAPSHOT_FORMAT = 3

export function lastSnapshotPath(home: string) {
  return join(home, '.local', 'state', 'agent-board', 'last-snapshot.json')
}

function isSnapshot(value: unknown): value is BoardSnapshot {
  if (typeof value !== 'object' || value === null) return false
  const { tiles, roots, pinned, groups, updatedAt, errors } = value as Record<string, unknown>
  return Array.isArray(tiles) && Array.isArray(roots) && Array.isArray(pinned) && Array.isArray(groups) && Array.isArray(errors) &&
    typeof updatedAt === 'number' && Number.isFinite(updatedAt)
}

/** The last snapshot written, or null when there is none, it is broken, or it has another format. */
export async function readLastSnapshot(path: string): Promise<BoardSnapshot | null> {
  const text = await readOptional(path)
  if (text === null) return null
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const { format, snapshot } = value as Record<string, unknown>
  return format === SNAPSHOT_FORMAT && isSnapshot(snapshot) ? snapshot : null
}

let sequence = 0

/** Replaces the file through a temporary file, so a reader never sees half of it. */
export async function writeLastSnapshot(path: string, snapshot: BoardSnapshot) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  sequence += 1
  const temporary = `${path}.${process.pid}.${sequence}.tmp`
  try {
    await writeFile(temporary, JSON.stringify({ format: SNAPSHOT_FORMAT, snapshot }), { mode: 0o600 })
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}
