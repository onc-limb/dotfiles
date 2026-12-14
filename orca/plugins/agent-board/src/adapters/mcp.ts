import { spawn } from 'node:child_process'
import { parseJson, record, withTimeout } from './exec'

export class TaktMcpError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'TaktMcpError'
  }
}

type Options = { spawn?: typeof spawn; timeoutMs?: number }

export async function callTaktTool(cwd: string, name: string, args: Record<string, string>,
  { spawn: start = spawn, timeoutMs = 20_000 }: Options = {}) {
  const child = start('takt-mcp', [], { cwd, stdio: ['pipe', 'pipe', 'ignore'] })
  let settled = false
  const work = new Promise<unknown>((resolve, reject) => {
    let buffer = ''
    let expected = 1
    function fail(reason: unknown) {
      settled = true
      reject(reason instanceof TaktMcpError ? reason :
        new TaktMcpError(reason instanceof Error ? reason.message : String(reason), { cause: reason }))
    }

    function write(message: Record<string, unknown>) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
    }

    child.on('error', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    child.once('close', (code, signal) => fail(new TaktMcpError(`takt-mcp closed (${signal ?? code})`)))
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (settled) return
      buffer += chunk
      try {
        let newline: number
        while (!settled && (newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          if (!line) continue
          const response = record(parseJson(line, 'takt-mcp'))
          if (response.id !== expected) continue
          if (response.jsonrpc !== '2.0') throw new TaktMcpError('Invalid takt-mcp JSON-RPC response')
          if (response.error !== undefined) {
            const { message } = record(response.error)
            throw new TaktMcpError(typeof message === 'string' ? message : 'takt-mcp request failed')
          }
          const result = record(response.result)
          if (expected === 1) {
            if (result.protocolVersion !== '2025-06-18') throw new TaktMcpError('Unsupported takt-mcp protocol version')
            expected = 2
            write({ method: 'notifications/initialized' })
            write({ id: expected, method: 'tools/call', params: { name, arguments: args } })
          } else {
            settled = true
            resolve(result)
          }
        }
        if (buffer.length > 1024 * 1024) throw new TaktMcpError('takt-mcp response exceeded the buffer limit')
      } catch (error) {
        fail(error)
      }
    })
    write({
      id: expected, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'orca-agent-board', version: '1' } }
    })
  })

  try {
    return await withTimeout(work, timeoutMs, 'takt-mcp')
  } finally {
    settled = true
    child.stdin.destroy()
    child.stdout.destroy()
    child.kill('SIGKILL')
  }
}
