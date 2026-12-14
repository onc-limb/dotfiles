import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Exec } from './exec'

type Call = { file: string; args: string[]; options: Parameters<Exec>[2] }

export function fakeExec(outputs: string[]) {
  const calls: Call[] = []
  const exec: Exec = async (file, args, options) => {
    calls.push({ file, args, options })
    const output = outputs[calls.length - 1]
    if (output === undefined) throw new Error('called more often than expected')
    return output
  }
  return { exec, calls }
}

export async function fixtureFiles(operation: (base: string, write: (path: string, data: unknown) => Promise<void>) => Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), 'example-agent-board-'))
  try {
    await operation(base, async (path, data) => {
      const destination = join(base, path)
      await mkdir(dirname(destination), { recursive: true })
      await writeFile(destination, typeof data === 'string' ? data : JSON.stringify(data))
    })
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}
