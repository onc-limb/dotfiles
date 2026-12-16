import { join } from 'node:path'
import type { TileMemory, TileNumberEntry } from '../protocol'
import { readOptional, replacePrivateFile } from './files'

// What the board keeps between openings: the number (so the place) of each tile, per view, and the names given to
// tiles on the board. It stays on this machine, readable by its owner only.

export const TILE_MEMORY_FORMAT = 1
export const MAX_TILE_NAME = 40
const MAX_NAMES = 300
const MAX_VIEWS = 20
const MAX_NUMBERS = 30

export function tileMemoryPath(home: string) {
  return join(home, '.local', 'state', 'agent-board', 'tile-memory.json')
}

export function emptyTileMemory(): TileMemory {
  return { numbers: {}, names: {} }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The entries of one view that are well formed, at most MAX_NUMBERS of them. */
export function cleanNumberEntries(value: unknown): TileNumberEntry[] | null {
  if (!Array.isArray(value)) return null
  const entries: TileNumberEntry[] = []
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 3) return null
    const [key, number, seenAt] = entry
    if (typeof key !== 'string' || !key || !Number.isInteger(number) || number < 1 || number > 99 ||
      typeof seenAt !== 'number' || !Number.isFinite(seenAt)) return null
    entries.push([key, number, seenAt])
  }
  return entries.slice(0, MAX_NUMBERS)
}

/** A name as stored: one line, trimmed, at most MAX_TILE_NAME characters; empty means no name. */
export function cleanTileName(value: unknown) {
  if (typeof value !== 'string') return null
  const name = Array.from(value.replace(/\s+/g, ' ').trim()).slice(0, MAX_TILE_NAME).join('')
  return name || null
}

/** The memory in the file, or an empty one when there is none, it is broken, or it has another format. */
export async function readTileMemory(path: string): Promise<TileMemory> {
  const text = await readOptional(path)
  if (text === null) return emptyTileMemory()
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return emptyTileMemory()
  }
  if (!isRecord(value) || value.format !== TILE_MEMORY_FORMAT || !isRecord(value.numbers) || !isRecord(value.names)) {
    return emptyTileMemory()
  }
  const memory = emptyTileMemory()
  for (const [view, entries] of Object.entries(value.numbers)) {
    const clean = cleanNumberEntries(entries)
    if (clean) memory.numbers[view] = clean
  }
  for (const [key, entry] of Object.entries(value.names)) {
    if (!isRecord(entry) || typeof entry.savedAt !== 'number') continue
    const name = cleanTileName(entry.name)
    if (name) memory.names[key] = { name, savedAt: entry.savedAt }
  }
  return memory
}

/** Keeps the newest names and views, so the file does not grow without end. */
export function trimTileMemory(memory: TileMemory, view?: string): TileMemory {
  const names = Object.entries(memory.names).sort(([, a], [, b]) => b.savedAt - a.savedAt).slice(0, MAX_NAMES)
  const views = Object.entries(memory.numbers)
  const newest = (entries: TileNumberEntry[]) => Math.max(0, ...entries.map(([, , seenAt]) => seenAt))
  views.sort(([a, x], [b, y]) => Number(b === view) - Number(a === view) || newest(y) - newest(x))
  return { numbers: Object.fromEntries(views.slice(0, MAX_VIEWS)), names: Object.fromEntries(names) }
}

export async function writeTileMemory(path: string, memory: TileMemory) {
  await replacePrivateFile(path, JSON.stringify({ format: TILE_MEMORY_FORMAT, ...memory }))
}
