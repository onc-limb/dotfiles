import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

async function optional<T>(operation: Promise<T>): Promise<T | null> {
  try {
    return await operation
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export const readOptional = (path: string) => optional(readFile(path, 'utf8'))
export const statOptional = (path: string) => optional(stat(path))
export const lstatOptional = (path: string) => optional(lstat(path))
export const readDirectory = async (path: string) => (await optional(readdir(path, { withFileTypes: true }))) ?? []

let sequence = 0

/** Replaces a file of this machine's own state through a temporary file, so a reader never sees half of it.
 * The folder and the file are readable by their owner only. */
export async function replacePrivateFile(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  sequence += 1
  const temporary = `${path}.${process.pid}.${sequence}.tmp`
  try {
    await writeFile(temporary, text, { mode: 0o600 })
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

export async function readJsonRecords<T>(
  directory: string, parse: (text: string) => T | null | Promise<T | null>,
  onSkip: (file: string, error: unknown) => void
): Promise<T[]> {
  const entries = (await readDirectory(directory)).filter((entry) =>
    entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.json'))
  const records = await Promise.all(entries.map(async ({ name }) => {
    try {
      const text = await readOptional(join(directory, name))
      return text === null ? null : await parse(text)
    } catch (error) {
      onSkip(name, error)
      return null
    }
  }))
  return records.flatMap((record) => record === null ? [] : [record])
}
