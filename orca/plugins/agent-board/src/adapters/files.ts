import { lstat, readdir, readFile, stat } from 'node:fs/promises'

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
