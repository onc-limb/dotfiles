import { execFile } from 'node:child_process'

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
}) => Promise<string>

export const exec: Exec = (file, args, { cwd, timeoutMs, env }) => new Promise((resolve, reject) => {
  execFile(file, args, { cwd, env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024 },
    (error, stdout) => {
      if (!error) resolve(stdout)
      else if (error.killed) reject(new AdapterTimeoutError(file, { cause: error }))
      else reject(new CommandFailedError(file, error.code ?? null, { cause: error, stdout }))
    })
})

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
