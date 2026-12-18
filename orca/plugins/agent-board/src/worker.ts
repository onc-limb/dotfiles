import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { homedir } from 'node:os'
import type { PluginRequestOutput } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  ANSWER_DIALOG, CONVERSATION, LAST_SNAPSHOT, READ_DIALOG, REFRESH_WORKSPACE, RENAME_TILE, SAVE_TILE_NUMBERS, SEND,
  SNAPSHOT, TAKT_STEPS, TILE_MEMORY
} from './requests.js'

const REQUESTS = [
  SNAPSHOT, LAST_SNAPSHOT, REFRESH_WORKSPACE, CONVERSATION, TAKT_STEPS, SEND,
  TILE_MEMORY, SAVE_TILE_NUMBERS, RENAME_TILE, READ_DIALOG, ANSWER_DIALOG
] as const
const CHECK_BOARD_FILES = 'board.checkBoardFiles'
const OPEN_TARGET = 'board.openTarget'
const MISSING_CORE = '中核を起動できません。install.sh を実行するか、設定の「中核の実行ファイル」を確認してください。'
const ENDED_CORE = 'Agent Board の中核が終了しました。'
const RESTART_LIMIT = 3
// Orca gives the deactivate hook two seconds, including its own dispatch overhead.
const SHUTDOWN_TIMEOUT_MS = 1950

type Pending = {
  resolve: (result: unknown) => void
  reject: (error: unknown) => void
  dispose: () => void
}

type RunningCore = {
  child: ChildProcessWithoutNullStreams
  pending: Map<number, Pending>
  closed: Promise<void>
  stopping: boolean
}

type Message = { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown }
type OpenBoardSettings = { signal: AbortSignal; value?: ReturnType<OrcaWorkerApi['settings']['get']> }
type BoardFileGuidance = { message: string }
type OpenTarget = { workspaceId: string; path: string } | BoardFileGuidance

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function coreBinary(setting: unknown) {
  const path = typeof setting === 'string' ? setting.trim() : ''
  return (path || '~/.local/bin/agent-board-core').replace(/^~(?=\/|$)/, () => homedir())
}

async function startupBinary(orca: OrcaWorkerApi, signal: AbortSignal) {
  let dispose: (() => void) | undefined
  try {
    const setting = await new Promise<unknown>((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      dispose = () => signal.removeEventListener('abort', abort)
      void orca.settings.get().then((settings) => settings.coreBinary).then(resolve, reject)
    })
    return coreBinary(setting)
  } catch (error) {
    signal.throwIfAborted()
    orca.log(`agent-board-core settings: ${errorMessage(error)}`)
    return coreBinary(undefined)
  } finally {
    dispose?.()
  }
}

function lines(stream: NodeJS.ReadableStream, consume: (line: string) => void) {
  let buffer = ''
  stream.setEncoding('utf8').on('data', (chunk: string) => {
    const parts = (buffer + chunk).split('\n')
    buffer = parts.pop() ?? ''
    parts.forEach(consume)
  })
  stream.on('end', () => { if (buffer) consume(buffer) })
}

async function answerHost(orca: OrcaWorkerApi, message: Message, openBoardSettings: OpenBoardSettings | undefined) {
  try {
    let result
    switch (message.method) {
      case 'host.settings': {
        const request = (message.params as { request?: unknown } | null | undefined)?.request
        result = openBoardSettings && !openBoardSettings.signal.aborted &&
          (request === CHECK_BOARD_FILES || request === OPEN_TARGET)
          ? await (openBoardSettings.value ??= orca.settings.get())
          : await orca.settings.get()
        break
      }
      case 'host.workspaceList':
        result = await orca.host.call('workspace.list', { includeStatus: true })
        break
      case 'host.listSessions':
        result = await orca.host.call('agent.listSessions', message.params as { workspaceId: string; limit: number })
        break
      default:
        throw new Error(`Unknown host method: ${String(message.method)}`)
    }
    return { id: message.id, result }
  } catch (error) {
    return { id: message.id, error: { message: errorMessage(error) } }
  }
}

export function createConnector() {
  let running: RunningCore | undefined
  let nextId = 0
  let crashes = 0
  let deactivated = false
  let shutdown: Promise<void> | undefined
  let openBoardSettings: OpenBoardSettings | undefined

  function finish(core: RunningCore, error: Error, crashed: boolean) {
    if (running === core) {
      running = undefined
      if (crashed && !core.stopping) crashes += 1
    }
    for (const request of core.pending.values()) {
      request.dispose()
      request.reject(error)
    }
    core.pending.clear()
  }

  function write(core: RunningCore, message: unknown) {
    if (running === core && !core.stopping && core.child.stdin.writable) {
      core.child.stdin.write(JSON.stringify(message) + '\n')
    }
  }

  function receive(orca: OrcaWorkerApi, core: RunningCore, line: string) {
    if (running !== core) return
    let message: Message
    try {
      const value: unknown = JSON.parse(line)
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object')
      message = value
    } catch {
      orca.log(`agent-board-core: invalid JSON: ${line}`)
      return
    }
    if (typeof message.method === 'string' && typeof message.id === 'string') {
      void answerHost(orca, message, openBoardSettings).then((answer) => write(core, answer))
      return
    }
    if (typeof message.id !== 'number' || !('result' in message || 'error' in message)) return
    const request = core.pending.get(message.id)
    if (!request) return
    core.pending.delete(message.id)
    crashes = 0
    request.dispose()
    if ('error' in message) {
      const error = message.error as { message?: string; code?: string } | undefined
      request.reject(Object.assign(new Error(error?.message ?? ENDED_CORE), { code: error?.code }))
    } else {
      request.resolve(message.result)
    }
  }

  function start(orca: OrcaWorkerApi, binary: string) {
    if (crashes >= RESTART_LIMIT) throw new Error('Agent Board の中核が繰り返し終了しました。プラグインを読み込み直してください。')
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn(binary, ['serve'], { stdio: 'pipe' })
    } catch {
      throw new Error(MISSING_CORE)
    }
    const closed = new Promise<void>((resolve) => {
      child.once('close', () => {
        finish(core, new Error(ENDED_CORE), child.pid !== undefined)
        resolve()
      })
    })
    const core: RunningCore = { child, pending: new Map(), closed, stopping: false }
    running = core
    child.on('error', () => {
      finish(core, new Error(child.pid === undefined ? MISSING_CORE : ENDED_CORE), child.pid !== undefined)
    })
    child.stdin.on('error', (error) => orca.log(`agent-board-core stdin: ${errorMessage(error)}`))
    lines(child.stdout, (line) => receive(orca, core, line))
    lines(child.stderr, (line) => orca.log(`agent-board-core: ${line}`))
    return core
  }

  async function request<Result>(orca: OrcaWorkerApi, method: string, params: unknown, signal: AbortSignal): Promise<Result> {
    signal.throwIfAborted()
    const binary = running ? undefined : await startupBinary(orca, signal)
    signal.throwIfAborted()
    if (deactivated) throw new Error(ENDED_CORE)
    const core = running ?? start(orca, binary!)
    const id = ++nextId
    return new Promise((resolve, reject) => {
      const abort = () => {
        core.pending.delete(id)
        dispose()
        write(core, { method: 'cancel', params: { id } })
        reject(signal.reason)
      }
      const dispose = () => signal.removeEventListener('abort', abort)
      core.pending.set(id, { resolve: (result) => resolve(result as Result), reject, dispose })
      signal.addEventListener('abort', abort, { once: true })
      write(core, { id, method, params })
    })
  }

  async function findOpenTarget(orca: OrcaWorkerApi, signal: AbortSignal) {
    const guidance = await request<BoardFileGuidance | null>(orca, CHECK_BOARD_FILES, {}, signal)
    if (guidance !== null) return guidance
    const { workspaces } = await orca.host.call('workspace.list', {})
    const context = await orca.host.call('workspace.readContext', {})
    return request<OpenTarget>(orca, OPEN_TARGET, { workspaces, workspaceId: context?.workspaceId ?? null }, signal)
  }

  function activate(orca: OrcaWorkerApi) {
    function handle<K extends (typeof REQUESTS)[number]>(method: K) {
      orca.panels.handle(method, (input, { signal }) =>
        request<PluginRequestOutput<K>>(orca, method, input, signal))
    }
    REQUESTS.forEach(handle)
    orca.commands.register('open-board', async (_args, { signal }) => {
      orca.log('open-board: run')
      const settings: OpenBoardSettings = { signal }
      openBoardSettings = settings
      try {
        const target = await findOpenTarget(orca, signal)
        if ('message' in target) {
          orca.log(`open-board: ${target.message}`)
          return target.message
        }
        await orca.host.call('workspace.open', { workspaceId: target.workspaceId })
        await orca.host.call('editor.open', target)
        return undefined
      } finally {
        if (openBoardSettings === settings) openBoardSettings = undefined
      }
    })
  }

  function deactivate() {
    deactivated = true
    const core = running
    if (shutdown || !core) return shutdown
    core.stopping = true
    core.child.stdin.end()
    shutdown = new Promise<void>((resolve) => {
      const deadline = setTimeout(() => {
        core.child.kill('SIGKILL')
        finish(core, new Error(ENDED_CORE), false)
        resolve()
      }, SHUTDOWN_TIMEOUT_MS)
      void core.closed.then(() => { clearTimeout(deadline); resolve() })
    })
    return shutdown
  }

  return { activate, deactivate }
}

const connector = createConnector()
export default connector.activate
export const deactivate = connector.deactivate
