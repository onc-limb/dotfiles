// The connector in worker.ts, run against a stand-in core: a small node script written to a temporary folder and named
// in the coreBinary setting. It answers on stdout one JSON value per line, as agent-board-core serve does, and records
// what it receives, so the tests see the lines the connector writes. The real home, orca, takt and git are not used.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import * as workerModule from './worker'
import { createConnector } from './worker'
import {
  ANSWER_DIALOG, CONVERSATION, LAST_SNAPSHOT, READ_DIALOG, REFRESH_WORKSPACE, RENAME_TILE, SAVE_TILE_NUMBERS, SEND,
  SNAPSHOT, TAKT_STEPS, TILE_MEMORY
} from './requests.js'

type FakeMode = {
  /** Answer every request with its method and params, board.snapshot included. */
  echoAll?: boolean
  /** End with code 1 on a request of this method ('*' for every request), without answering. */
  crashOn?: string
  /** Write a line that is not JSON to stdout at start. */
  junkLine?: boolean
  /** Keep running when stdin closes. */
  ignoreEof?: boolean
  /** The guidance returned by board.checkBoardFiles, or null for a readable board. */
  boardFileGuidance?: { message: string }
  /** The error returned if board.checkBoardFiles could not read the settings. */
  boardFileError?: { code: string; message: string }
  /** The result of board.openTarget. */
  openTarget?: unknown
  /** Ask for settings on the open-board path and support probes for independent settings reads. */
  queryBoardSettings?: boolean
  /** Send a refresh settings query alongside the open-target settings query. */
  queryRefreshSettings?: boolean
}

type Line = { id?: unknown; method?: string; params?: unknown; result?: unknown; error?: unknown }

const FAKE_CORE = String.raw`
const fs = require('node:fs')
const readline = require('node:readline')
const log = (file, value) => fs.appendFileSync(DIR + '/' + file, JSON.stringify(value) + '\n')
const write = (value) => process.stdout.write(JSON.stringify(value) + '\n')
log('starts.jsonl', { pid: process.pid, path: process.argv[1] })
process.stderr.write('fake core says hello\n')
if (MODE.junkLine) process.stdout.write('this is not json\n')
const waiting = new Map()
let next = 0
const ask = (method, params) => {
  const id = 'host-' + (next += 1)
  write({ id, method, params })
  return new Promise((resolve) => waiting.set(id, resolve))
}
const lines = readline.createInterface({ input: process.stdin })
lines.on('line', async (line) => {
  const message = JSON.parse(line)
  log('received.jsonl', message)
  if (typeof message.id === 'string' && waiting.has(message.id) && message.method === undefined) {
    waiting.get(message.id)(message)
    waiting.delete(message.id)
    return
  }
  if (typeof message.method !== 'string' || message.method === 'cancel') return
  if (MODE.crashOn === '*' || MODE.crashOn === message.method) process.exit(1)
  const echo = { method: message.method, params: message.params }
  if (MODE.echoAll) return write({ id: message.id, result: echo })
  switch (message.method) {
    case 'board.snapshot': {
      const settings = await ask('host.settings', {})
      const workspaces = await ask('host.workspaceList', { includeStatus: true })
      const sessions = await ask('host.listSessions', { workspaceId: 'ws-1', limit: 200 })
      return write({ id: message.id, result: { settings, workspaces, sessions } })
    }
    case 'board.renameTile':
      return write({ id: message.id, error: { code: 'invalid_params', message: 'タイルの名前が無効です' } })
    case 'board.conversation':
      return
    case 'board.checkBoardFiles':
      if (MODE.queryBoardSettings) await ask('host.settings', { request: message.method })
      if (MODE.boardFileError) return write({ id: message.id, error: MODE.boardFileError })
      return write({ id: message.id, result: MODE.boardFileGuidance ?? null })
    case 'board.openTarget': {
      const refresh = MODE.queryRefreshSettings ? ask('host.settings', {}) : undefined
      if (MODE.queryBoardSettings) await ask('host.settings', { request: message.method })
      await refresh
      return write({ id: message.id, result: MODE.openTarget })
    }
    case 'board.lastSnapshot': {
      const result = MODE.queryBoardSettings ? (await ask('host.settings', { request: 'board.openTarget' })).result : echo
      return write({ id: message.id, result })
    }
    default:
      return write({ id: message.id, result: echo })
  }
})
lines.on('close', () => {
  log('events.jsonl', 'eof')
  if (!MODE.ignoreEof) process.exit(0)
})
if (MODE.ignoreEof) setInterval(() => {}, 1000)
`

class FakeCore {
  readonly dir: string
  readonly binary: string

  constructor(mode: FakeMode = {}, name = 'fake-core') {
    this.dir = mkdtempSync(join(tmpdir(), 'agent-board-connector-'))
    this.binary = join(this.dir, name)
    this.install(this.binary, mode)
  }

  /** Writes the stand-in core as an executable at `path`. */
  install(path: string, mode: FakeMode) {
    mkdirSync(join(path, '..'), { recursive: true })
    const header = `#!${process.execPath}\nconst DIR = ${JSON.stringify(this.dir)}\nconst MODE = ${JSON.stringify(mode)}\n`
    writeFileSync(path, header + FAKE_CORE)
    chmodSync(path, 0o700)
  }

  private read(file: string): unknown[] {
    const path = join(this.dir, file)
    if (!existsSync(path)) return []
    return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  }

  received(): Line[] {
    return this.read('received.jsonl') as Line[]
  }

  requests(): Line[] {
    return this.received().filter((line) => typeof line.method === 'string' && line.method !== 'cancel')
  }

  starts(): { pid: number; path: string }[] {
    return this.read('starts.jsonl') as { pid: number; path: string }[]
  }

  sawEof(): boolean {
    return this.read('events.jsonl').includes('eof')
  }

  remove() {
    rmSync(this.dir, { recursive: true, force: true })
  }
}

async function waitFor(what: string, condition: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function running(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const ROOTS = 'example | work | ~/src/example-root'

async function mountConnector(
  core: { binary: string } | string,
  options: Parameters<typeof mockHost>[0] = {},
  get?: OrcaWorkerApi['settings']['get']
) {
  const coreBinary = typeof core === 'string' ? core : core.binary
  const host = mockHost({ ...options, settings: { roots: ROOTS, coreBinary, ...options.settings } })
  const connector = createConnector()
  const worker = await mountWorker({
    default: get ? (orca) => connector.activate({ ...orca, settings: { ...orca.settings, get } }) : connector.activate,
    deactivate: connector.deactivate
  }, { host })
  return { worker, host }
}

async function rejection(promise: Promise<unknown>): Promise<Error & { code?: unknown }> {
  try {
    await promise
  } catch (error) {
    return error as Error & { code?: unknown }
  }
  throw new Error('expected the request to be rejected')
}

test('the worker module exports activate as default and a deactivate function for Orca', () => {
  assert.equal(typeof workerModule.default, 'function')
  assert.equal(typeof (workerModule as { deactivate?: unknown }).deactivate, 'function')
})

test('the eleven requests reach the core under the same names and params, with ids of their own, and the result comes back as it is', async () => {
  const core = new FakeCore({ echoAll: true })
  const { worker } = await mountConnector(core)
  const requests: [string, unknown][] = [
    [SNAPSHOT, { scope: 'all' }],
    [LAST_SNAPSHOT, {}],
    [REFRESH_WORKSPACE, { workspaceId: 'ws-1' }],
    [CONVERSATION, { orcaSessionId: 'session-1', limit: 10 }],
    [TAKT_STEPS, { projectPath: '/home/example/src/example-root', runSlug: '20260115-000000-example-abc123' }],
    [SEND, { target: { kind: 'chat', orcaSessionId: 'session-1', paneKey: 'structured-agent-session-1' }, text: 'hello', mode: 'queue' }],
    [TILE_MEMORY, {}],
    [SAVE_TILE_NUMBERS, { view: 'all', numbers: [['tile-a', 1, 100]] }],
    [RENAME_TILE, { key: 'tile-a', name: 'first' }],
    [READ_DIALOG, { orcaSessionId: 'session-1' }],
    [ANSWER_DIALOG, { orcaSessionId: 'session-1', id: '0123456789abcdef', answer: 1 }]
  ]
  try {
    for (const [method, params] of requests) {
      const result = await worker.request(method as never, params as never)
      assert.deepEqual(result, { method, params }, method)
    }
    const seen = core.requests()
    assert.deepEqual(seen.map(({ method, params }) => [method, params]), requests)
    const ids = seen.map(({ id }) => id)
    assert.ok(ids.every((id) => typeof id === 'number'), `request ids are numbers: ${JSON.stringify(ids)}`)
    assert.equal(new Set(ids).size, ids.length, `every request has its own id: ${JSON.stringify(ids)}`)
  } finally {
    await worker.deactivate()
    core.remove()
  }
})

test('the core host queries are answered with the settings, the workspace list and the sessions from Orca', async () => {
  const core = new FakeCore()
  const workspaces = { workspaces: [{ id: 'ws-1', kind: 'folder', name: 'example', path: '/home/example/src/example-root', branch: null, hostId: null }], truncated: false }
  const sessions = { sessions: [{ sessionId: 'history-1', agent: 'claude', title: 'Example session', workspaceId: 'ws-1', hostId: 'local', branch: 'main', createdAt: null, updatedAt: 1, messageCount: 2, totalTokens: 32, running: false }], truncated: false }
  const { worker, host } = await mountConnector(core, {
    results: { 'workspace.list': () => workspaces, 'agent.listSessions': () => sessions }
  })
  try {
    const result = await worker.request(SNAPSHOT, { scope: 'all' }) as unknown as Record<string, Line>
    assert.equal((result.settings.result as { roots?: unknown }).roots, ROOTS)
    assert.equal(result.settings.id, 'host-1')
    assert.deepEqual(result.workspaces, { id: 'host-2', result: workspaces })
    assert.deepEqual(result.sessions, { id: 'host-3', result: sessions })
    assert.deepEqual(host.callsOf('workspace.list'), [{ includeStatus: true }])
    assert.deepEqual(host.callsOf('agent.listSessions'), [{ workspaceId: 'ws-1', limit: 200 }])
  } finally {
    await worker.deactivate()
    core.remove()
  }
})

test('a host call Orca refuses goes back to the core as an error answer to that query', async () => {
  const core = new FakeCore()
  const { worker } = await mountConnector(core, {
    results: {
      'workspace.list': () => ({ workspaces: [], truncated: false }),
      'agent.listSessions': () => { throw hostError('unavailable', 'history is unavailable') }
    }
  })
  try {
    const result = await worker.request(SNAPSHOT, { scope: 'all' }) as unknown as Record<string, Line>
    assert.equal(result.sessions.id, 'host-3')
    assert.equal(result.sessions.result, undefined)
    const error = result.sessions.error as { message?: unknown } | undefined
    assert.ok(error && typeof error.message === 'string' && error.message.includes('history is unavailable'),
      JSON.stringify(result.sessions))
  } finally {
    await worker.deactivate()
    core.remove()
  }
})

test('an error of the core reaches the board as an Error with its code and message', async () => {
  const core = new FakeCore()
  const { worker } = await mountConnector(core)
  try {
    const error = await rejection(worker.request(RENAME_TILE, { key: ' ', name: 'x' }))
    assert.equal(error.code, 'invalid_params')
    assert.equal(error.message, 'タイルの名前が無効です')
  } finally {
    await worker.deactivate()
    core.remove()
  }
})

async function activateWithSettings(
  get: () => Promise<unknown>,
  call = async (method: string): Promise<unknown> => { throw new Error(`unexpected host call ${method}`) }
) {
  const handlers = new Map<string, (input: unknown, context: { signal: AbortSignal }) => unknown>()
  const commands = new Map<string, (input: unknown, context: { signal: AbortSignal }) => unknown>()
  const logs: string[] = []
  const orca = {
    settings: { get, onDidChange: () => ({ dispose() {} }) },
    host: { call },
    panels: {
      handle: (name: string, handler: (input: unknown, context: { signal: AbortSignal }) => unknown) => {
        handlers.set(name, handler)
        return { dispose() {} }
      },
      post: () => {}
    },
    commands: {
      register: (name: string, handler: (input: unknown, context: { signal: AbortSignal }) => unknown) => {
        commands.set(name, handler)
        return { dispose() {} }
      }
    },
    log: (message: string) => { logs.push(message) }
  } as unknown as OrcaWorkerApi
  const connector = createConnector()
  await connector.activate(orca)
  return { connector, handlers, commands, logs }
}

test('a cancelled request sends cancel with its id to the core', async () => {
  const core = new FakeCore()
  const { connector, handlers } = await activateWithSettings(async () => ({ roots: ROOTS, coreBinary: core.binary }))
  try {
    const handler = handlers.get(CONVERSATION)
    assert.ok(handler, 'the connector handles board.conversation')
    const controller = new AbortController()
    const answer = Promise.resolve(handler({ orcaSessionId: 'session-1', limit: 10 }, { signal: controller.signal }))
    answer.catch(() => {})
    await waitFor('the conversation request', () => core.requests().some(({ method }) => method === CONVERSATION))
    const request = core.requests().find(({ method }) => method === CONVERSATION)!
    controller.abort()
    await rejection(answer)
    await waitFor('the cancel line', () => core.received().some(({ method }) => method === 'cancel'))
    assert.deepEqual(core.received().filter(({ method }) => method === 'cancel'),
      [{ method: 'cancel', params: { id: request.id } }])
  } finally {
    await connector.deactivate()
    core.remove()
  }
})

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

test('rejected startup settings still allow lastSnapshot and tileMemory through the default core', async () => {
  const core = new FakeCore()
  const home = join(core.dir, 'home')
  const binary = join(home, '.local/bin/agent-board-core')
  core.install(binary, { echoAll: true })
  const savedHome = process.env.HOME
  process.env.HOME = home
  const { connector, handlers, logs } = await activateWithSettings(async () => { throw new Error('settings unavailable') })
  try {
    for (const method of [LAST_SNAPSHOT, TILE_MEMORY]) {
      const handle = handlers.get(method)
      assert.ok(handle)
      assert.deepEqual(await handle({}, { signal: new AbortController().signal }), { method, params: {} })
    }
    assert.deepEqual(core.starts().map(({ path }) => path), [binary])
    assert.ok(logs.some((message) => message.includes('settings unavailable')))
  } finally {
    await connector.deactivate()
    restoreEnv('HOME', savedHome)
    core.remove()
  }
})

test('a request can be aborted while its startup settings never answer', async () => {
  const core = new FakeCore()
  const savedHome = process.env.HOME
  process.env.HOME = core.dir
  core.install(join(core.dir, '.local/bin/agent-board-core'), {})
  let requestedSettings = false
  const { connector, handlers } = await activateWithSettings(() => {
    requestedSettings = true
    return new Promise(() => {})
  })
  try {
    const handle = handlers.get(LAST_SNAPSHOT)
    assert.ok(handle)
    const controller = new AbortController()
    const reason = new Error('request cancelled')
    const failure = rejection(Promise.resolve(handle({}, { signal: controller.signal })))
    let rejected = false
    void failure.then(() => { rejected = true }, () => {})
    assert.ok(requestedSettings)
    controller.abort(reason)
    await waitFor('the cancelled settings wait to reject', () => rejected, 1000)
    assert.equal(await failure, reason)
    assert.deepEqual(core.starts(), [])
  } finally {
    await connector.deactivate()
    restoreEnv('HOME', savedHome)
    core.remove()
  }
})

test('without the core executable the board gets a Japanese message that points to install.sh and the setting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-board-connector-'))
  const notExecutable = join(dir, 'not-executable')
  writeFileSync(notExecutable, '#!/bin/sh\n')
  chmodSync(notExecutable, 0o600)
  try {
    for (const binary of [join(dir, 'missing-core'), notExecutable]) {
      const { worker } = await mountConnector(binary)
      try {
        const error = await rejection(worker.request(TILE_MEMORY, {}))
        assert.match(error.message, /install\.sh/, binary)
        assert.match(error.message, /[ぁ-んァ-ン]/, `the message is in Japanese: ${error.message}`)
        assert.equal(/^spawn /.test(error.message), false, binary)
      } finally {
        await worker.deactivate()
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('when the core ends, the waiting request fails, the next one starts the core again, and ids are not used again', async () => {
  const core = new FakeCore({ crashOn: LAST_SNAPSHOT })
  const { worker } = await mountConnector(core)
  try {
    await worker.request(TILE_MEMORY, {})
    await worker.request(TILE_MEMORY, {})
    const waiting = worker.request(CONVERSATION, { orcaSessionId: 'session-1', limit: 10 })
    const failedWaiting = rejection(waiting)
    await waitFor('the outstanding conversation', () => core.requests().some(({ method }) => method === CONVERSATION))
    await rejection(worker.request(LAST_SNAPSHOT, {}))
    assert.match((await failedWaiting).message, /中核が終了/)
    const before = core.requests().map(({ id }) => id as number)
    assert.equal(core.starts().length, 1)
    assert.deepEqual(await worker.request(TILE_MEMORY, {}), { method: TILE_MEMORY, params: {} })
    assert.equal(core.starts().length, 2, 'the next request starts the core again')
    const after = core.requests().at(-1)!.id as number
    assert.ok(!before.includes(after), `the new request has a new id: ${after} after ${JSON.stringify(before)}`)
    assert.ok(after > Math.max(...before), `ids keep growing after a restart: ${after} after ${JSON.stringify(before)}`)
  } finally {
    await worker.deactivate()
    core.remove()
  }
})

test('a core that keeps ending is started at most three times in a row', async () => {
  const core = new FakeCore({ crashOn: '*' })
  const { worker } = await mountConnector(core)
  try {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const error = await rejection(worker.request(TILE_MEMORY, {}))
      assert.ok(error instanceof Error, `attempt ${attempt + 1}`)
    }
    assert.equal(core.starts().length, 3)
  } finally {
    await worker.deactivate()
    core.remove()
  }
})

test('a valid response resets the consecutive crash count', async () => {
  const core = new FakeCore({ crashOn: '*' })
  const { worker } = await mountConnector(core)
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) await rejection(worker.request(TILE_MEMORY, {}))
    core.install(core.binary, { crashOn: LAST_SNAPSHOT })
    assert.deepEqual(await worker.request(TILE_MEMORY, {}), { method: TILE_MEMORY, params: {} })
    await rejection(worker.request(LAST_SNAPSHOT, {}))
    core.install(core.binary, { crashOn: '*' })
    for (let attempt = 0; attempt < 3; attempt += 1) await rejection(worker.request(TILE_MEMORY, {}))
    assert.equal(core.starts().length, 5)
  } finally {
    await worker.deactivate()
    core.remove()
  }
})

test('the core stderr and its lines that are not JSON go to the log, and requests still get their answers', async () => {
  const core = new FakeCore({ junkLine: true })
  const { worker } = await mountConnector(core)
  try {
    assert.deepEqual(await worker.request(TILE_MEMORY, {}), { method: TILE_MEMORY, params: {} })
    await waitFor('the stderr line in the log', () => worker.logs.some((line) => line.includes('fake core says hello')))
    await waitFor('the broken line in the log', () => worker.logs.some((line) => line.includes('this is not json')))
    assert.deepEqual(await worker.request(LAST_SNAPSHOT, {}), { method: LAST_SNAPSHOT, params: {} })
  } finally {
    await worker.deactivate()
    core.remove()
  }
})

test('deactivate closes the core stdin and the core ends', async () => {
  const core = new FakeCore()
  const { worker } = await mountConnector(core)
  try {
    await worker.request(TILE_MEMORY, {})
    const [{ pid }] = core.starts()
    await worker.deactivate()
    assert.ok(core.sawEof(), 'the core read the end of its stdin')
    await waitFor('the core to end', () => !running(pid), 1000)
  } finally {
    core.remove()
  }
})

test('deactivate stops a core that does not end within two seconds after its stdin closes', async () => {
  const core = new FakeCore({ ignoreEof: true })
  const { worker } = await mountConnector(core)
  try {
    await worker.request(TILE_MEMORY, {})
    const [{ pid }] = core.starts()
    const started = Date.now()
    await worker.deactivate()
    assert.ok(Date.now() - started < 3000, 'deactivate does not wait past its two seconds')
    await waitFor('the core to be killed', () => !running(pid), 1000)
    assert.ok(core.sawEof(), 'stdin was closed before the core was stopped')
  } finally {
    core.remove()
  }
})

test('an empty coreBinary runs ~/.local/bin/agent-board-core, and a leading ~ is the home folder', async () => {
  const core = new FakeCore()
  const home = join(core.dir, 'home')
  const defaultBinary = join(home, '.local/bin/agent-board-core')
  const configuredBinary = join(home, 'cores/agent-board-core')
  core.install(defaultBinary, {})
  core.install(configuredBinary, {})
  const savedHome = process.env.HOME
  process.env.HOME = home
  try {
    for (const setting of ['', '~/cores/agent-board-core']) {
      const { worker } = await mountConnector(setting)
      try {
        assert.deepEqual(await worker.request(TILE_MEMORY, {}), { method: TILE_MEMORY, params: {} }, setting)
      } finally {
        await worker.deactivate()
      }
    }
    assert.deepEqual(core.starts().map(({ path }) => path), [defaultBinary, configuredBinary])
  } finally {
    process.env.HOME = savedHome
    core.remove()
  }
})

const OPEN_WORKSPACES = [
  { id: 'ws-work', kind: 'folder', name: 'work-root', path: '/home/example/src/work-root', branch: null, hostId: null },
  { id: 'ws-work-app', kind: 'worktree', name: 'work-app', path: '/home/example/src/work-root/projects/work-app', branch: 'main', hostId: null }
]

function openBoardHost() {
  return {
    results: {
      'workspace.list': () => ({ workspaces: OPEN_WORKSPACES, truncated: false }),
      'workspace.readContext': () => ({ workspaceId: 'ws-work-app', branch: 'main', displayName: '', terminals: [] }),
      'workspace.open': () => ({ opened: true }),
      'editor.open': () => ({ opened: true })
    }
  }
}

const OPENING_CALLS = new Set(['workspace.list', 'workspace.readContext', 'workspace.open', 'editor.open'])
const OPEN_TARGET_PARAMS = { workspaces: OPEN_WORKSPACES, workspaceId: 'ws-work-app' }

test('open-board checks board files before requesting the target with the workspaces and focused ID', async () => {
  const core = new FakeCore({ openTarget: { workspaceId: 'ws-work', path: 'data/board.agentboard' } })
  const { worker, host } = await mountConnector(core, openBoardHost())
  try {
    assert.equal(await worker.command('open-board'), undefined)
    const calls = host.calls.filter(({ method }) => OPENING_CALLS.has(method))
    assert.deepEqual(calls.map(({ method }) => method), ['workspace.list', 'workspace.readContext', 'workspace.open', 'editor.open'])
    assert.deepEqual(calls[2].params, { workspaceId: 'ws-work' })
    assert.deepEqual(calls[3].params, { workspaceId: 'ws-work', path: 'data/board.agentboard' })
    assert.deepEqual(core.requests().map(({ method, params }) => [method, params]), [
      ['board.checkBoardFiles', {}],
      ['board.openTarget', OPEN_TARGET_PARAMS]
    ])
  } finally {
    await worker.deactivate()
    core.remove()
  }
})

const NO_BOARD_SETTING = 'プラグイン設定の「ボードのファイル」に、.agentboard ファイルのパスを 1 行に 1 つずつ入れてください'
const MISSING_BOARD_FILES = 'ボードのファイルが見つかりません'

test('open-board returns the settings guidance even if workspace.list would never respond', async () => {
  const core = new FakeCore({ boardFileGuidance: { message: NO_BOARD_SETTING } })
  const { results } = openBoardHost()
  let rejectList: ((error: Error) => void) | undefined
  const { worker, host } = await mountConnector(core, {
    results: { ...results, 'workspace.list': () => new Promise<never>((_resolve, reject) => { rejectList = reject }) }
  })
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      deadline = setTimeout(() => reject(new Error('open-board did not return the settings guidance')), 2000)
    })
    assert.equal(await Promise.race([worker.command('open-board'), timeout]), NO_BOARD_SETTING)
    assert.deepEqual(core.requests().map(({ method, params }) => [method, params]), [['board.checkBoardFiles', {}]])
    assert.deepEqual(host.calls.filter(({ method }) => OPENING_CALLS.has(method)), [])
  } finally {
    clearTimeout(deadline)
    rejectList?.(hostError('unavailable', 'workspace.list did not respond'))
    await worker.deactivate()
    core.remove()
  }
})

for (const [condition, message] of [
  ['there is no usable board setting', NO_BOARD_SETTING],
  ['all board files are missing', MISSING_BOARD_FILES],
  ['no workspace owns the board file', 'ボードのファイルを含むワークスペースが Orca にありません']
] as const) {
  test(`open-board shows the target message and opens nothing when ${condition}`, async () => {
    const core = new FakeCore({ openTarget: { message } })
    const { worker, host } = await mountConnector(core, openBoardHost())
    try {
      assert.equal(await worker.command('open-board'), message)
      assert.deepEqual(core.requests().map(({ method, params }) => [method, params]), [
        ['board.checkBoardFiles', {}],
        ['board.openTarget', OPEN_TARGET_PARAMS]
      ])
      assert.deepEqual(host.calls.filter(({ method }) => OPENING_CALLS.has(method)).map(({ method }) => method),
        ['workspace.list', 'workspace.readContext'])
    } finally {
      await worker.deactivate()
      core.remove()
    }
  })
}

for (const [method, guidance, expectedCalls] of [
  ['workspace.list', MISSING_BOARD_FILES, ['workspace.list']],
  ['workspace.readContext', NO_BOARD_SETTING, ['workspace.list', 'workspace.readContext']]
] as const) {
  const message = `${method} failed`
  const { results } = openBoardHost()
  const hostOptions = { results: { ...results, [method]: () => { throw hostError('unavailable', message) } } }

  test(`open-board shows the core's file guidance before ${method} can reject`, async () => {
    const core = new FakeCore({ boardFileGuidance: { message: guidance } })
    const { worker, host } = await mountConnector(core, hostOptions)
    try {
      assert.equal(await worker.command('open-board'), guidance)
      assert.deepEqual(core.requests().map(({ method, params }) => [method, params]),
        [['board.checkBoardFiles', {}]])
      assert.deepEqual(host.calls.filter(({ method }) => OPENING_CALLS.has(method)), [])
    } finally {
      await worker.deactivate()
      core.remove()
    }
  })

  test(`open-board preserves the ${method} error when there is a readable board file`, async () => {
    const core = new FakeCore({ queryBoardSettings: true })
    let reads = 0
    const { worker, host } = await mountConnector(core, hostOptions, async () => ({
      coreBinary: core.binary, roots: String(++reads)
    }))
    try {
      await worker.request(TILE_MEMORY, {})
      reads = 0
      const error = await rejection(worker.command('open-board'))
      assert.equal(error.message, message)
      assert.equal(error.code, 'unavailable')
      assert.deepEqual(core.requests().map(({ method, params }) => [method, params]),
        [[TILE_MEMORY, {}], ['board.checkBoardFiles', {}]])
      assert.deepEqual(host.calls.filter(({ method }) => OPENING_CALLS.has(method)).map(({ method }) => method),
        expectedCalls)
      assert.equal(reads, 1)
      assert.deepEqual(await worker.request(LAST_SNAPSHOT, {}), { coreBinary: core.binary, roots: '2' })
      assert.equal(reads, 2)
    } finally {
      await worker.deactivate()
      core.remove()
    }
  })
}

test('open-board reuses its settings while a concurrent refresh reads current settings', async () => {
  const target = { workspaceId: 'ws-work', path: 'data/board.agentboard' }
  const core = new FakeCore({ queryBoardSettings: true, queryRefreshSettings: true, openTarget: target })
  let reads = 0
  const { worker } = await mountConnector(core, openBoardHost(), async () => ({
    coreBinary: core.binary, roots: String(++reads)
  }))
  try {
    await worker.request(TILE_MEMORY, {})
    reads = 0
    assert.equal(await worker.command('open-board'), undefined)
    assert.equal(reads, 2)
    assert.deepEqual(
      Object.fromEntries(core.received().filter(({ id }) => typeof id === 'string').map(({ id, result }) => [id, result])),
      Object.fromEntries(['1', '2', '1'].map((roots, index) => [`host-${index + 1}`, { coreBinary: core.binary, roots }]))
    )
    assert.deepEqual(await worker.request(LAST_SNAPSHOT, {}), { coreBinary: core.binary, roots: '3' })
  } finally {
    await worker.deactivate()
    core.remove()
  }
})

for (const phase of ['during the file check', 'before the target request'] as const) {
  test(`open-board releases its settings when cancelled ${phase}`, async () => {
    const core = new FakeCore({ queryBoardSettings: true })
    const reason = new Error('open-board cancelled')
    const controller = new AbortController()
    let opening = false
    let reads = 0
    let finishSettings: (() => void) | undefined
    const { connector, handlers, commands } = await activateWithSettings(async () => {
      const settings = { coreBinary: core.binary, roots: String(++reads) }
      if (opening && phase === 'during the file check' && reads === 1) {
        await new Promise<void>((resolve) => { finishSettings = resolve })
      }
      return settings
    }, async (method) => {
      if (method === 'workspace.list' && phase === 'before the target request') {
        controller.abort(reason)
        return { workspaces: OPEN_WORKSPACES, truncated: false }
      }
      if (method === 'workspace.readContext') return { workspaceId: 'ws-work-app' }
      throw new Error(`unexpected host call ${method}`)
    })
    try {
      await handlers.get(TILE_MEMORY)!({}, { signal: new AbortController().signal })
      reads = 0
      opening = true
      const failure = rejection(Promise.resolve(commands.get('open-board')!({}, { signal: controller.signal })))
      if (phase === 'during the file check') {
        await waitFor('the pending board settings read', () => finishSettings !== undefined)
        controller.abort(reason)
      }
      assert.equal(await failure, reason)
      const probe = handlers.get(LAST_SNAPSHOT)!
      assert.deepEqual(await probe({}, { signal: new AbortController().signal }), {
        coreBinary: core.binary, roots: '2'
      })
      finishSettings?.()
      assert.ok(!core.requests().some(({ method }) => method === 'board.openTarget'))
    } finally {
      finishSettings?.()
      await connector.deactivate()
      core.remove()
    }
  })
}

test('open-board preserves the board file check error without calling the workspace APIs', async () => {
  const boardFileError = { code: 'failed', message: 'settings request failed' }
  const core = new FakeCore({ boardFileError, openTarget: { message: NO_BOARD_SETTING } })
  const { worker, host } = await mountConnector(core, openBoardHost())
  try {
    const error = await rejection(worker.command('open-board'))
    assert.equal(error.code, boardFileError.code)
    assert.equal(error.message, boardFileError.message)
    assert.deepEqual(host.calls.filter(({ method }) => OPENING_CALLS.has(method)), [])
    assert.deepEqual(core.requests().map(({ method, params }) => [method, params]), [['board.checkBoardFiles', {}]])
  } finally {
    await worker.deactivate()
    core.remove()
  }
})

// --- the real core, when AGENT_BOARD_CORE names a built executable ----------------------------------------------------

const realCore = process.env.AGENT_BOARD_CORE
const realOpenBoardTest = 'open-board reuses the checked board with the real core when settings stop responding'

if (!realCore) {
  nodeTest('the real core answers lastSnapshot, tileMemory and snapshot through the connector with a temporary home',
    { skip: 'AGENT_BOARD_CORE is unset' }, () => {})
  nodeTest(realOpenBoardTest, { skip: 'AGENT_BOARD_CORE is unset' }, () => {})
} else {
  test('the real core answers lastSnapshot, tileMemory and snapshot through the connector with a temporary home', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agent-board-real-core-'))
    const saved = { HOME: process.env.HOME, PATH: process.env.PATH }
    const ledgerDir = process.env.AGENT_BOARD_LEDGER_DIR
    const launcherDir = process.env.AGENT_BOARD_TAKT_LAUNCHER_DIR
    process.env.HOME = home
    process.env.PATH = join(home, 'empty-bin')
    process.env.AGENT_BOARD_LEDGER_DIR = join(home, 'ledgers')
    process.env.AGENT_BOARD_TAKT_LAUNCHER_DIR = join(home, 'launchers')
    try {
      const { worker } = await mountConnector(realCore, {
        settings: { roots: '' },
        results: {
          'workspace.list': () => ({ workspaces: [], truncated: false }),
          'agent.listSessions': () => ({ sessions: [], truncated: false })
        }
      })
      try {
        assert.equal(await worker.request(LAST_SNAPSHOT, {}), null)
        assert.deepEqual(await worker.request(TILE_MEMORY, {}), { numbers: {}, names: {} })
        const snapshot = await worker.request(SNAPSHOT, { scope: 'all' })
        for (const key of ['tiles', 'pinned', 'groups', 'roots', 'errors'] as const) {
          assert.ok(Array.isArray(snapshot[key]), key)
        }
        assert.equal(snapshot.appearance, 'app')
        assert.equal(typeof snapshot.updatedAt, 'number')
      } finally {
        await worker.deactivate()
      }
    } finally {
      process.env.HOME = saved.HOME
      process.env.PATH = saved.PATH
      restoreEnv('AGENT_BOARD_LEDGER_DIR', ledgerDir)
      restoreEnv('AGENT_BOARD_TAKT_LAUNCHER_DIR', launcherDir)
      rmSync(home, { recursive: true, force: true })
    }
  })

  test(realOpenBoardTest, async () => {
    const home = mkdtempSync(join(tmpdir(), 'agent-board-real-open-'))
    const saved = {
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      AGENT_BOARD_SOURCE_TIMEOUT_MS: process.env.AGENT_BOARD_SOURCE_TIMEOUT_MS
    }
    try {
      process.env.HOME = home
      process.env.PATH = join(home, 'empty-bin')
      process.env.AGENT_BOARD_SOURCE_TIMEOUT_MS = '300'
      const boardPath = join(home, 'data', 'board.agentboard')
      mkdirSync(join(home, 'data'))
      writeFileSync(boardPath, 'work\n')

      const { results } = openBoardHost()
      const host = mockHost({
        results: {
          ...results,
          'workspace.list': () => ({
            workspaces: [{ ...OPEN_WORKSPACES[0], path: home }],
            truncated: false
          }),
          'workspace.readContext': () => ({ workspaceId: 'ws-work', branch: 'main', displayName: '', terminals: [] })
        }
      })
      const connector = createConnector()
      let opening = false
      let settingsReads = 0
      const worker = await mountWorker({
        default: (orca: OrcaWorkerApi) => connector.activate({
          ...orca,
          settings: {
            ...orca.settings,
            get: async () => {
              if (opening && ++settingsReads > 1) return new Promise<never>(() => {})
              return { coreBinary: realCore, boardFile: boardPath }
            }
          }
        }),
        deactivate: connector.deactivate
      }, { host })
      try {
        assert.equal(await worker.request(LAST_SNAPSHOT, {}), null)
        opening = true
        assert.equal(await worker.command('open-board'), undefined)
        assert.equal(settingsReads, 1)
        assert.deepEqual(host.calls.filter(({ method }) => OPENING_CALLS.has(method)).map(({ method, params }) => [method, params]), [
          ['workspace.list', {}],
          ['workspace.readContext', {}],
          ['workspace.open', { workspaceId: 'ws-work' }],
          ['editor.open', { workspaceId: 'ws-work', path: 'data/board.agentboard' }]
        ])
      } finally {
        await worker.deactivate()
      }
    } finally {
      for (const [name, value] of Object.entries(saved)) restoreEnv(name, value)
      rmSync(home, { recursive: true, force: true })
    }
  })
}
