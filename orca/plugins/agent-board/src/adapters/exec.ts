import { execFile, spawn } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const COMMAND_TIMEOUT = 8_000
export const GH_TIMEOUT = 20_000
export const SOURCE_TIMEOUT = 20_000
// gh needs longer than the other sources; keep the worst-case refresh under the editor's 120 s request.
export const GITHUB_SOURCE_TIMEOUT = 30_000

export class AdapterTimeoutError extends Error {
  readonly source: string
  constructor(source: string, options?: ErrorOptions) {
    super(`${source} timed out`, options)
    this.name = 'AdapterTimeoutError'
    this.source = source
  }
}

// The send may or may not have reached the recipient (a timeout, or Orca saying it cannot tell).
export class SendOutcomeUnknownError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SendOutcomeUnknownError'
  }
}

export class CommandFailedError extends Error {
  readonly stdout?: string

  constructor(command: string, readonly code: string | number | null, options: ErrorOptions & { stdout?: string }) {
    super(`${command} failed (${code ?? 'no exit code'})`, options)
    this.name = 'CommandFailedError'
    this.stdout = options.stdout
  }
}

export class JsonParseError extends Error {
  constructor(source: string, options: ErrorOptions) {
    super(`${source} returned invalid JSON`, options)
    this.name = 'JsonParseError'
  }
}

export type Exec = (file: string, args: string[], options: {
  cwd?: string
  timeoutMs: number
  env?: NodeJS.ProcessEnv
  // Write stdout to a temporary file instead of a pipe. Node programs that call process.exit
  // (takt) drop the end of large output written to a pipe; a file gets all of it.
  stdoutToFile?: boolean
}) => Promise<string>

export const exec: Exec = (file, args, { cwd, timeoutMs, env, stdoutToFile }) => stdoutToFile
  ? execToFile(file, args, { cwd, timeoutMs, env })
  : new Promise((resolve, reject) => {
  execFile(file, args, { cwd, env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024 },
    (error, stdout) => {
      if (!error) resolve(stdout)
      else if (error.killed) reject(new AdapterTimeoutError(file, { cause: error }))
      else reject(new CommandFailedError(file, error.code ?? null, { cause: error, stdout }))
    })
})

function execToFile(file: string, args: string[], { cwd, timeoutMs, env }: { cwd?: string; timeoutMs: number; env?: NodeJS.ProcessEnv }) {
  return new Promise<string>((resolve, reject) => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-board-'))
    const path = join(dir, 'stdout')
    const fd = openSync(path, 'w')
    const cleanup = () => {
      try { closeSync(fd) } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true })
    }
    let timedOut = false
    const child = spawn(file, args, { cwd, env, stdio: ['ignore', fd, 'ignore'] })
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, timeoutMs)
    child.on('error', (error) => { clearTimeout(timer); cleanup(); reject(new CommandFailedError(file, null, { cause: error })) })
    child.on('close', (code) => {
      clearTimeout(timer)
      let stdout = ''
      try { stdout = readFileSync(path, 'utf8') } finally { cleanup() }
      if (timedOut) reject(new AdapterTimeoutError(file))
      else if (code === 0) resolve(stdout)
      else reject(new CommandFailedError(file, code, { stdout }))
    })
  })
}

export async function withTimeout<T>(work: Promise<T>, timeoutMs: number, source: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new AdapterTimeoutError(source)), timeoutMs)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

export function parseJson(text: string, source: string): unknown {
  try {
    return JSON.parse(text)
  } catch (cause) {
    throw new JsonParseError(source, { cause })
  }
}

export function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Expected a JSON object')
  return value as Record<string, unknown>
}

export function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Expected a JSON array')
  return value
}

export function string(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Expected a string')
  return value
}

export function optionalString(value: unknown): string | null {
  return value == null ? null : string(value)
}

export function timestamp(value: unknown): number | null {
  const time = typeof value === 'string' ? Date.parse(value) : value
  return typeof time === 'number' && Number.isFinite(time) ? time : null
}
export function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && timestamp(value) !== null
}
