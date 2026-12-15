// The worker's conversation, step-log and send requests with every outside call swapped:
// the chat send, takt-mcp and logs are stand-ins and terminal.sendText is answered by mockHost.
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { AdapterTimeoutError } from './adapters/exec'
import { createActivate } from './worker'
import { CONVERSATION, SEND, SNAPSHOT, TAKT_STEPS } from './requests.js'
import { listSessions, listWorkspaces } from './adapters/host'
import { CommandFailedError, SOURCE_TIMEOUT } from './adapters/exec'
import { listWorktrees, sendToChat } from './adapters/orca'
import { TaktMcpError } from './adapters/mcp'
import type { tellRun } from './adapters/takt'
import type { Agent, BoardSnapshot, Conversation, SendInput, TaktProject, TaskLedger, Worktree } from './protocol'
import { createSender } from './sender.js'
import { resolveSelection, selectTiles, sendAddress, splitOverall, targetKey } from './tiles.js'
import { selectedTargetLabel, targetLabels } from './tile-view.js'

const HOME = '/home/example'
const ROOT = `${HOME}/src/example-root`
const MAIN = `${ROOT}/sample-app`
const NOW = Date.UTC(2026, 0, 15)
const SLUG = '20260115-100000-ols-g001-e1-abc123'
const RUN_PATH = `${HOME}/takt-clones/ols-g001-e1/.takt/runs/${SLUG}`
const CLONE = `${HOME}/takt-clones/ols-g001-e1`
const rootsSetting = 'example | work | ~/src/example-root'

const CHAT_AGENT = {
  agent: 'claude', state: 'working', title: null, message: null, updatedAt: NOW,
  paneKey: 'structured-agent-session-1', orcaSessionId: 'sess-1', parentPaneKey: null, channel: 'chat'
} satisfies Agent
const TERMINAL_AGENT = {
  agent: 'codex', state: 'waiting', title: null, message: null, updatedAt: NOW - 1000,
  paneKey: 'tab-1:pane-2', orcaSessionId: 'sess-2', parentPaneKey: null, channel: 'terminal'
} satisfies Agent

const CHAT = { kind: 'chat', orcaSessionId: CHAT_AGENT.orcaSessionId, paneKey: CHAT_AGENT.paneKey } as const
const TERMINAL = { kind: 'terminal', paneKey: TERMINAL_AGENT.paneKey, terminalId: 'terminal-7' } as const
const TAKT = { kind: 'takt', projectPath: MAIN, runSlug: SLUG } as const

function worktree(agents: Agent[]): Worktree {
  return { path: MAIN, repo: 'sample-app', kind: 'git', displayName: 'sample-app', branch: 'main', agents, lastActivityAt: NOW }
}

function project(kind: string, clone: boolean): TaktProject {
  return {
    projectPath: MAIN,
    tasks: [{
      name: 'ols-g001-e1', kind, branch: 'ols/g001-e1', worktreePath: clone ? CLONE : null, prUrl: null, startedAt: NOW,
      completedAt: null, runSlug: SLUG, runPath: RUN_PATH
    }]
  }
}

type Calls = { chat: unknown[][]; tell: unknown[][]; read: unknown[][]; steps: unknown[]; terminal: unknown[]; trees: number; takt: number }

function setup(options: {
  agents?: () => Agent[]
  listWorktrees?: () => Promise<Worktree[]>
  taktKind?: () => string
  taktClone?: () => boolean
  sendToChat?: (id: string, text: string, now: boolean) => Promise<void>
  tellRun?: typeof tellRun
  readConversation?: (id: string, limit: number) => Promise<Conversation>
  listWorktreesFails?: () => boolean
  terminal?: (params: { terminalId: string; text: string; enter?: boolean }) => unknown
  ledgers?: () => TaskLedger[]
} = {}) {
  const calls: Calls = { chat: [], tell: [], read: [], steps: [], terminal: [], trees: 0, takt: 0 }
  const host = mockHost({
    settings: { roots: rootsSetting },
    capabilities: ['workspace:read', 'history:read', 'agent:read', 'settings:own'],
    results: {
      'workspace.list': () => ({ workspaces: [], truncated: false })
    }
  })
  const activate = createActivate({
    home: () => HOME, now: () => NOW, sourceTimeoutMs: SOURCE_TIMEOUT, githubTimeoutMs: SOURCE_TIMEOUT,
    listWorktrees: async () => {
      calls.trees += 1
      if (options.listWorktreesFails?.()) throw new Error('example orca list failure')
      return options.listWorktrees?.() ?? [worktree(options.agents?.() ?? [CHAT_AGENT, TERMINAL_AGENT])]
    },
    listSessions, listWorkspaces,
    readTaktProject: async (path: string) => {
      calls.takt += 1
      return path === MAIN ? project(options.taktKind?.() ?? 'running', options.taktClone?.() ?? true) : null
    },
    listGoals: async () => [], readQuota: async () => null,
    readGitHubRepository: async () => null, readGitStatus: async () => ({ dirty: false, unpushed: 0 }),
    listPullRequests: async () => [], listLedgers: async () => options.ledgers?.() ?? [],
    readLastSnapshot: async () => null, writeLastSnapshot: async () => {}
  }, {
    sendToChat: async (id: string, text: string, now: boolean) => {
      calls.chat.push([id, text, now])
      await options.sendToChat?.(id, text, now)
    },
    sendToTerminal: async (terminalId: string, text: string) => {
      const params = { terminalId, text, enter: true }
      calls.terminal.push(params)
      const answer = await (options.terminal ?? (() => ({ accepted: true })))(params) as { accepted?: boolean }
      if (answer?.accepted === false) throw new Error('ターミナルが送信を受け付けませんでした')
    },
    tellRun: async (projectPath: string, runSlug: string, content: string) => {
      calls.tell.push([projectPath, runSlug, content])
      return options.tellRun ? options.tellRun(projectPath, runSlug, content)
        : { runSlug, instructionId: 1, target: 'next-step' }
    },
    readConversation: async (id: string, limit: number) => {
      calls.read.push([id, limit])
      if (options.readConversation) return options.readConversation(id, limit)
      const entries: Conversation['entries'] = [{ role: 'assistant', text: 'hello' }]
      return { entries, items: [{ kind: 'tool', name: 'example-tool' }, ...entries], state: 'working', limited: false }
    },
    readStepLog: async (runPath: string) => {
      calls.steps.push(runPath)
      return [{ at: NOW, step: 'plan', kind: 'start', status: null }]
    }
  })
  return { host, calls, mount: () => mountWorker({ default: activate }, { host }) }
}

const invalid = (error: unknown) => (error as { code?: string }).code === 'invalid_params'

const rowsIn = (snapshot: BoardSnapshot) => [...snapshot.pinned, ...snapshot.groups.flatMap(({ rows }) => rows)]

async function withWorker(context: ReturnType<typeof setup>, body: (worker: Awaited<ReturnType<typeof mountWorker>>) => Promise<void>) {
  const worker = await context.mount()
  try {
    await worker.request(SNAPSHOT, { scope: 'all' })
    await body(worker)
  } finally {
    await worker.deactivate()
  }
}

test('chat: an accepted send re-reads the agent list first and passes the text and interrupt choice', async () => {
  const context = setup()
  await withWorker(context, async (worker) => {
    const before = context.calls.trees
    const result = await worker.request(SEND, { target: CHAT, text: 'テストを先に直して', mode: 'now' }) as { status: string }
    assert.equal(result.status, 'accepted')
    assert.ok(context.calls.trees > before, 'the agent list is read again right before sending')
    assert.deepEqual(context.calls.chat, [['sess-1', 'テストを先に直して', true]])

    await worker.request(SEND, { target: CHAT, text: 'after this turn', mode: 'queue' })
    assert.deepEqual(context.calls.chat.at(-1), ['sess-1', 'after this turn', false])
  })
})

test('chat: a failed send reports the reason and does not touch the source errors', async () => {
  const text = 'テストを先に直して'
  const message = 'Chat is closed. Nothing was sent.'
  let stdout = JSON.stringify({ id: 'local', ok: false, error: { code: 'refused', message }, text })
  const context = setup({ sendToChat: (id, body, now) => sendToChat(id, body, now, async () => {
    throw new CommandFailedError('orca', 1, { stdout })
  }) })
  await withWorker(context, async (worker) => {
    const sender = createSender((input) => worker.request(SEND, input))
    sender.setText(text)
    assert.deepEqual(await sender.submit(CHAT, 'queue'), { status: 'failed', message })
    assert.equal(sender.text, text)
    for (stdout of ['', "Orca isn't running"]) {
      assert.deepEqual(await sender.submit(CHAT, 'queue'), { status: 'failed', message: 'orca failed (1)' })
      assert.equal(sender.text, text)
    }
    assert.deepEqual((await worker.request(SNAPSHOT, { scope: 'slow' })).errors, [])
  })
})

test('chat: an agent gone from the fresh list is not sent to, even though the cached snapshot still had it', async () => {
  let present = true
  const context = setup({ agents: () => present ? [CHAT_AGENT, TERMINAL_AGENT] : [TERMINAL_AGENT] })
  await withWorker(context, async (worker) => {
    present = false
    const result = await worker.request(SEND, { target: CHAT, text: 'hello', mode: 'queue' }) as { status: string; message: string }
    assert.equal(result.status, 'gone')
    assert.ok(result.message.length > 0)
    assert.deepEqual(context.calls.chat, [])
  })
})

test('chat: a failed fresh read of the agent list fails the send without sending or recording a source error', async () => {
  let failing = false
  const context = setup({ listWorktreesFails: () => failing })
  await withWorker(context, async (worker) => {
    failing = true
    const result = await worker.request(SEND, { target: CHAT, text: 'hello', mode: 'queue' }) as { status: string }
    assert.equal(result.status, 'failed')
    assert.deepEqual(context.calls.chat, [])
    failing = false
    assert.deepEqual((await worker.request(SNAPSHOT, { scope: 'slow' })).errors, [])
  })
})

test('chat: an interrupt is refused if the fresh state no longer permits it on the same agent', async () => {
  let state: Agent['state'] = 'working'
  const context = setup({ agents: () => [{ ...CHAT_AGENT, state }, TERMINAL_AGENT] })
  await withWorker(context, async (worker) => {
    state = 'waiting'
    const result = await worker.request(SEND, { target: CHAT, text: 'hello', mode: 'now' })
    assert.equal(result.status, 'failed')
    assert.match(result.message, /作業中ではありません/)
    assert.deepEqual(context.calls.chat, [])
    assert.equal((await worker.request(SEND, { target: CHAT, text: 'hello', mode: 'queue' })).status, 'accepted')
    assert.deepEqual(context.calls.chat, [['sess-1', 'hello', false]])
  })
})

test('terminal: an accepted send types the text and Enter into the terminal', async () => {
  const context = setup()
  await withWorker(context, async (worker) => {
    const result = await worker.request(SEND, { target: TERMINAL, text: 'run the checks', mode: 'queue' }) as { status: string }
    assert.equal(result.status, 'accepted')
    assert.deepEqual(context.calls.terminal, [{ terminalId: 'terminal-7', text: 'run the checks', enter: true }])
    assert.deepEqual(worker.refusals, [])
  })
})

test('terminal: snapshot address is selectable without notifications and reaches host input after refresh', async () => {
  let address: string | undefined = 'terminal-from-ps'
  let state: Agent['state'] = 'waiting'
  const context = setup({ taktClone: () => false, listWorktrees: () => listWorktrees(async () => JSON.stringify({ result: { worktrees: [{
    ...worktree([]), workspaceKind: 'git', agents: [{
      agentType: TERMINAL_AGENT.agent, state, updatedAt: NOW,
      paneKey: TERMINAL_AGENT.paneKey, orcaSessionId: TERMINAL_AGENT.orcaSessionId, address
    }]
  }] } })) })
  await withWorker(context, async (worker) => {
    const notificationIds = new Map<string, string>()
    for (const [scope, id, nextState] of [
      ['fast', 'terminal-from-ps', 'waiting'],
      ['all', 'terminal-from-refresh', 'working']
    ] as const) {
      address = id
      state = nextState
      const rows = rowsIn(await worker.request(SNAPSHOT, { scope }))
      const selection = resolveSelection(selectTiles(rows).tiles, MAIN, undefined, notificationIds)
      assert.equal(selection.candidates.length, 1)
      assert.ok(selection.target?.kind === 'terminal')
      assert.equal(selection.target.terminalId, id)
      assert.equal((await worker.request(SEND, { target: sendAddress(selection.target), text: 'hello', mode: 'queue' })).status, 'accepted')
    }
    assert.deepEqual(context.calls.terminal, [
      { terminalId: 'terminal-from-ps', text: 'hello', enter: true },
      { terminalId: 'terminal-from-refresh', text: 'hello', enter: true }
    ])
    notificationIds.set(TERMINAL_AGENT.paneKey, 'terminal-from-notification')
    const rows = rowsIn(await worker.request(SNAPSHOT, { scope: 'fast' }))
    const override = resolveSelection(rows, MAIN, undefined, notificationIds).target
    assert.ok(override?.kind === 'terminal')
    assert.equal(override.terminalId, 'terminal-from-notification')
    notificationIds.clear()
    address = undefined
    const withoutId = rowsIn(await worker.request(SNAPSHOT, { scope: 'all' }))
    assert.deepEqual(resolveSelection(withoutId, MAIN, undefined, notificationIds).candidates, [])
  })
})

for (const [scenario, firstTitle, secondTitle, labelEnd] of [
  ['SCN-U6-P1: different titles', 'First', 'Second', ' · Second'],
  ['SCN-U6-N1: a title matching the other session identifier', null, 'sess-a', ' · sess-a · sess-b']
] as const) {
  test(`chat: ${scenario} shows the selected recipient and sends to its session`, async () => {
    const first = { ...CHAT_AGENT, title: firstTitle, orcaSessionId: 'sess-a' }
    const second = { ...CHAT_AGENT, title: secondTitle, paneKey: 'structured-agent-session-2', orcaSessionId: 'sess-b' }
    const context = setup({ agents: () => [first, second], taktClone: () => false })
    await withWorker(context, async (worker) => {
      const rows = rowsIn(await worker.request(SNAPSHOT, { scope: 'fast' }))
      const terminalIds = new Map<string, string>()
      const initial = resolveSelection(rows, MAIN, undefined, terminalIds)
      const labels = targetLabels(initial.candidates)
      assert.equal(labels.size, 2)
      assert.equal(new Set(labels.values()).size, 2)
      const selected = [...labels].find(([, label]) => label.endsWith(labelEnd))
      assert.ok(selected)
      const [selectedKey, optionLabel] = selected
      const chosen = resolveSelection(rows, MAIN, selectedKey, terminalIds)
      assert.ok(chosen.row && chosen.target)
      assert.equal(targetKey(chosen.target), selectedKey)
      const heading = selectedTargetLabel(chosen, targetLabels(chosen.candidates))
      assert.equal(heading, `送り先 ［${chosen.number}］ ${chosen.row.name} → ${optionLabel}`)
      assert.ok(heading.includes(secondTitle))
      assert.notEqual(heading, selectedTargetLabel(initial, labels))
      assert.equal((await worker.request(SEND, { target: sendAddress(chosen.target), text: 'second', mode: 'queue' })).status, 'accepted')
      assert.deepEqual(context.calls.chat, [['sess-b', 'second', false]])
    })
  })
}

for (const [label, answer, reason] of [
  ['not accepted', () => ({ accepted: false }), 'ターミナルが送信を受け付けませんでした'],
  ['refused by Orca', () => { throw new Error('terminal not found') }, 'terminal not found']
] as const) {
  test(`terminal: a send ${label} is a failure with a reason`, async () => {
    const context = setup({ terminal: answer })
    await withWorker(context, async (worker) => {
      const sender = createSender((input) => worker.request(SEND, input))
      sender.setText('run the checks')
      assert.deepEqual(await sender.submit(TERMINAL, 'queue'), { status: 'failed', message: reason })
      assert.equal(sender.text, 'run the checks')
      assert.deepEqual((await worker.request(SNAPSHOT, { scope: 'slow' })).errors, [])
    })
  })
}

test('a timeout while sending is unknown, but a timeout while rechecking the target is a failure', async () => {
  const sendTimeout = setup({ sendToChat: async () => { throw new AdapterTimeoutError('orca') } })
  await withWorker(sendTimeout, async (worker) => {
    const sender = createSender((input) => worker.request(SEND, input))
    sender.setText('hello')
    const result = await sender.submit(CHAT, 'queue')
    assert.equal(result?.status, 'unknown')
    assert.equal(sender.text, 'hello')
  })
  const tellTimeout = setup({ tellRun: async () => { throw new AdapterTimeoutError('takt-mcp') } })
  await withWorker(tellTimeout, async (worker) => {
    assert.equal((await worker.request(SEND, { target: TAKT, text: 'hello', mode: 'queue' })).status, 'unknown')
  })
  let failing = false
  const recheck = setup({ listWorktreesFails: () => failing })
  await withWorker(recheck, async (worker) => {
    failing = true
    assert.equal((await worker.request(SEND, { target: CHAT, text: 'hello', mode: 'queue' })).status, 'failed')
    assert.deepEqual(recheck.calls.chat, [])
  })
})

test('terminal: the send uses the handle Orca lists now, not the one the screen remembered', async () => {
  const context = setup({ agents: () => [CHAT_AGENT, { ...TERMINAL_AGENT, terminalId: 'terminal-now' }] })
  await withWorker(context, async (worker) => {
    const result = await worker.request(SEND, { target: { ...TERMINAL, terminalId: 'terminal-stale' }, text: 'hello', mode: 'queue' })
    assert.equal(result.status, 'accepted')
    assert.deepEqual(context.calls.terminal, [{ terminalId: 'terminal-now', text: 'hello', enter: true }])
  })
})

test('terminal: a terminal agent gone from the fresh list is not sent to', async () => {
  let present = true
  const context = setup({ agents: () => present ? [CHAT_AGENT, TERMINAL_AGENT] : [CHAT_AGENT] })
  await withWorker(context, async (worker) => {
    present = false
    const result = await worker.request(SEND, { target: TERMINAL, text: 'run the checks', mode: 'queue' }) as { status: string }
    assert.equal(result.status, 'gone')
    assert.deepEqual(context.calls.terminal, [])
  })
})

test('terminal: a new session in the same pane cannot receive a stale send', async () => {
  let session = TERMINAL_AGENT.orcaSessionId
  const context = setup({ agents: () => [CHAT_AGENT, { ...TERMINAL_AGENT, orcaSessionId: session }] })
  await withWorker(context, async (worker) => {
    session = 'replacement-session'
    const result = await worker.request(SEND, { target: TERMINAL, text: 'run the checks', mode: 'queue' })
    assert.equal(result.status, 'gone')
    assert.deepEqual(context.calls.terminal, [])
  })
})

test('TAKT: an accepted send re-reads the project and tells the run in the project folder', async () => {
  const context = setup()
  await withWorker(context, async (worker) => {
    const before = context.calls.takt
    const result = await worker.request(SEND, { target: TAKT, text: 'テストを先に直して', mode: 'queue' }) as { status: string }
    assert.equal(result.status, 'accepted')
    assert.ok(context.calls.takt > before, 'the TAKT project is read again right before sending')
    assert.deepEqual(context.calls.tell, [[MAIN, SLUG, 'テストを先に直して']])
  })
})

test('TAKT: a takt-mcp failure is a failure with its reason', async () => {
  const context = setup({ tellRun: async () => { throw new TaktMcpError('run is not running') } })
  await withWorker(context, async (worker) => {
    const result = await worker.request(SEND, { target: TAKT, text: 'hello', mode: 'queue' }) as { status: string; message: string }
    assert.equal(result.status, 'failed')
    assert.match(result.message, /run is not running/)
    assert.deepEqual((await worker.request(SNAPSHOT, { scope: 'slow' })).errors, [])
  })
})

test('TAKT: a run that is no longer running is not sent to', async () => {
  let kind = 'running'
  const context = setup({ taktKind: () => kind })
  await withWorker(context, async (worker) => {
    kind = 'completed'
    const result = await worker.request(SEND, { target: TAKT, text: 'hello', mode: 'queue' }) as { status: string }
    assert.equal(result.status, 'gone')
    assert.deepEqual(context.calls.tell, [])
  })
})

test('TAKT: a running task without a clone on the fresh read fails without calling MCP', async () => {
  let clone = true
  const context = setup({ taktClone: () => clone })
  await withWorker(context, async (worker) => {
    clone = false
    const result = await worker.request(SEND, { target: TAKT, text: 'hello', mode: 'queue' })
    assert.equal(result.status, 'failed')
    assert.match(result.message, /ワークツリークローンがありません/)
    assert.deepEqual(context.calls.tell, [])
  })
})

test('refuses blank text, interrupting a terminal or TAKT, an unknown mode and an unknown project', async () => {
  const context = setup()
  await withWorker(context, async (worker) => {
    const refused = [
      { target: CHAT, text: '  \n ', mode: 'queue' },
      { target: TERMINAL, text: 'hello', mode: 'now' },
      { target: TAKT, text: 'hello', mode: 'now' },
      { target: CHAT, text: 'hello', mode: 'later' },
      { target: { ...TAKT, projectPath: `${HOME}/elsewhere` }, text: 'hello', mode: 'queue' }
    ]
    for (const input of refused) {
      await assert.rejects(worker.request(SEND, input as SendInput), invalid)
    }
    assert.deepEqual(context.calls.chat, [])
    assert.deepEqual(context.calls.tell, [])
    assert.deepEqual(context.calls.terminal, [])
  })
})

test('reads a conversation at the asked size and refuses sizes outside 1 to 100 without rounding', async () => {
  const context = setup()
  await withWorker(context, async (worker) => {
    const conversation = await worker.request(CONVERSATION, { orcaSessionId: 'sess-1', limit: 40 }) as Conversation
    assert.deepEqual(conversation.entries, [{ role: 'assistant', text: 'hello' }])
    assert.deepEqual(conversation.items, [{ kind: 'tool', name: 'example-tool' }, ...conversation.entries])
    assert.deepEqual(context.calls.read, [['sess-1', 40]])
    for (const limit of [0, 101, 20.5]) {
      await assert.rejects(worker.request(CONVERSATION, { orcaSessionId: 'sess-1', limit }), invalid)
    }
    await assert.rejects(worker.request(CONVERSATION, { orcaSessionId: 'sess-unknown', limit: 20 }), invalid)
    assert.deepEqual(context.calls.read, [['sess-1', 40]])
  })
})

test('a failed conversation read rejects that request only and leaves the source errors alone', async () => {
  const context = setup({ readConversation: async () => { throw new Error('example read failure') } })
  await withWorker(context, async (worker) => {
    await assert.rejects(worker.request(CONVERSATION, { orcaSessionId: 'sess-1', limit: 20 }), /example read failure/)
    assert.deepEqual((await worker.request(SNAPSHOT, { scope: 'slow' })).errors, [])
  })
})

test('reads TAKT steps from the run folder the worker found, not from a path the editor sends', async () => {
  const context = setup()
  await withWorker(context, async (worker) => {
    const steps = await worker.request(TAKT_STEPS, { projectPath: MAIN, runSlug: SLUG }) as unknown[]
    assert.equal(steps.length, 1)
    assert.deepEqual(context.calls.steps, [RUN_PATH])
    await assert.rejects(worker.request(TAKT_STEPS, { projectPath: MAIN, runSlug: 'unknown-slug' }), invalid)
    assert.deepEqual(context.calls.steps, [RUN_PATH])
  })
})

test('terminal: an agent moved from the root to its task ledger row is sent to through the same path', async () => {
  const task = `${ROOT}/worktrees/example-project/login-fix`
  const rootWorkspace: Worktree = {
    path: ROOT, repo: 'example-root', kind: 'folder', displayName: 'example-root', branch: null,
    agents: [{ ...TERMINAL_AGENT, terminalId: 'terminal-7' }], lastActivityAt: NOW
  }
  const ledger = {
    paneKey: TERMINAL_AGENT.paneKey, terminalHandle: 'term_example', root: ROOT, project: 'example-project', slug: 'login-fix',
    name: 'Login fix', worktreePath: task, branch: 'login-fix', agent: 'codex', createdAt: new Date(NOW).toISOString()
  } as TaskLedger
  const context = setup({ listWorktrees: async () => [rootWorkspace], ledgers: () => [ledger] })
  await withWorker(context, async (worker) => {
    const snapshot = await worker.request(SNAPSHOT, { scope: 'fast' })
    const { tileEntries, panels } = splitOverall(rowsIn(snapshot))
    const { tiles } = selectTiles(tileEntries)
    assert.deepEqual(panels, [])
    const tile = tiles.find(({ row }) => row.path === task)
    assert.ok(tile, 'the task row is a tile')
    const selection = resolveSelection(tiles, tile.row.key, undefined, new Map())
    assert.ok(selection.target?.kind === 'terminal')
    const result = await worker.request(SEND, { target: sendAddress(selection.target), text: 'run the checks', mode: 'queue' })
    assert.equal(result.status, 'accepted')
    assert.deepEqual(context.calls.terminal, [{ terminalId: 'terminal-7', text: 'run the checks', enter: true }])
  })
})

test('terminal: the overall panel sends through the same worker path as a tile', async () => {
  const context = setup({
    listWorktrees: async () => [{
      path: ROOT, repo: 'example-root', kind: 'folder', displayName: 'example-root', branch: null,
      agents: [{ ...TERMINAL_AGENT, terminalId: TERMINAL.terminalId }], lastActivityAt: NOW
    }]
  })
  await withWorker(context, async (worker) => {
    const snapshot = await worker.request(SNAPSHOT, { scope: 'fast' })
    const { tileEntries, panels } = splitOverall(rowsIn(snapshot))
    const { tiles } = selectTiles(tileEntries)
    assert.equal(tiles.length, 0)
    assert.equal(panels.length, 1)
    const selection = resolveSelection(tiles, panels[0].row.key, undefined, new Map(), undefined, panels)
    assert.ok(selection.target?.kind === 'terminal')
    assert.equal(selection.target.orcaSessionId, TERMINAL_AGENT.orcaSessionId)
    const result = await worker.request(SEND, { target: sendAddress(selection.target), text: 'show the progress', mode: 'queue' })
    assert.equal(result.status, 'accepted')
    assert.deepEqual(context.calls.terminal, [{ terminalId: TERMINAL.terminalId, text: 'show the progress', enter: true }])
  })
})
