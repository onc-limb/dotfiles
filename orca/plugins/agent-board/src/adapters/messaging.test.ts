// Conversation, send and step-log adapters with stand-ins for the command runner and the
// takt-mcp process: no real orca, takt or agent is reached here.
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { assert, test } from 'orca/testing'
import { AdapterTimeoutError, CommandFailedError, SendOutcomeUnknownError } from './exec'
import { listWorktrees, readConversation, sendToChat, sendToTerminal } from './orca'
import { readStepLog, readTaktProject, tellRun } from './takt'
import { TaktMcpError } from './mcp'
import { fakeExec, fixtureFiles } from './test-fixtures'

const PROJECT = '/home/example/src/example-root/sample-app'
const SLUG = '20260115-100000-ols-g001-e1-abc123'

test('keeps the agent pane, session and parent from orca worktree ps and tells chats from terminals', async () => {
  const { exec } = fakeExec([JSON.stringify({ result: { worktrees: [{
    repo: 'sample-app', displayName: 'sample-app', path: PROJECT, branch: 'main', workspaceKind: 'git', agents: [
      { agentType: 'claude', state: 'working', paneKey: 'structured-agent-session-abc', orcaSessionId: 'sess-1',
        parentPaneKey: null, address: 'tab-1' },
      { agentType: 'codex', state: 'waiting', paneKey: 'tab-1:pane-2', orcaSessionId: 'sess-2',
        parentPaneKey: 'structured-agent-session-abc', address: 'terminal-7' }
    ]
  }] } })])
  const [tree] = await listWorktrees(exec)
  assert.deepEqual(tree.agents.map(({ paneKey, orcaSessionId, parentPaneKey, channel, terminalId }) =>
    [paneKey, orcaSessionId, parentPaneKey ?? null, channel, terminalId]), [
    ['structured-agent-session-abc', 'sess-1', null, 'chat', undefined],
    ['tab-1:pane-2', 'sess-2', 'structured-agent-session-abc', 'terminal', 'terminal-7']
  ])
})

test('reads a bounded chat history with the display messages, state and cut-off flag', async () => {
  const { exec, calls } = fakeExec([JSON.stringify({ result: {
    entries: [
      { kind: 'message', role: 'user', text: 'テストを先に直して' },
      { kind: 'tool', name: 'example-tool' },
      { kind: 'message', role: 'assistant', text: '', tools: [{ name: 'Bash' }, { name: 'Read' }, { other: 1 }] },
      { kind: 'message', role: 'assistant', text: '<b>直しました</b>' }
    ],
    state: 'working', limited: true
  } })])
  const { entries, state, limited } = await readConversation('sess-1', 40, exec)
  assert.equal(calls[0].file, 'orca')
  assert.deepEqual(calls[0].args, ['agent', 'read', 'orca_session_id:sess-1', '--limit', '40', '--json'])
  assert.ok(calls[0].options.timeoutMs > 0)
  assert.deepEqual({ entries, state, limited }, {
    entries: [{ role: 'user', text: 'テストを先に直して' }, { role: 'assistant', text: '', tools: ['Bash', 'Read'] },
      { role: 'assistant', text: '<b>直しました</b>' }],
    state: 'working', limited: true
  })

  const unknown = await readConversation('sess-1', 20, fakeExec([JSON.stringify({ result: { entries: [] } })]).exec)
  assert.deepEqual(unknown, { entries: [], items: [], state: null, limited: false })
})

test('keeps the order and kind of non-message items for matching without exposing them as messages', async () => {
  const { exec } = fakeExec([JSON.stringify({ result: { entries: [
    { kind: 'message', role: 'user', text: 'hello' },
    { kind: 'tool', name: 'example-tool', state: 'running' },
    { kind: 'approval', text: 'Example approval', pending: true },
    { kind: 'tool', name: 'another-tool', state: 'completed' },
    { kind: 'message', role: 'assistant', text: 'done' }
  ] } })])
  const conversation = await readConversation('sess-1', 20, exec)
  assert.deepEqual(conversation.items, [
    { role: 'user', text: 'hello' },
    { kind: 'tool', name: 'example-tool' },
    { kind: 'approval', name: null },
    { kind: 'tool', name: 'another-tool' },
    { role: 'assistant', text: 'done' }
  ])
  assert.deepEqual(conversation.entries, [
    { role: 'user', text: 'hello' },
    { role: 'assistant', text: 'done' }
  ])
})

test('sends to a chat as separate arguments, with --now only when interrupting', async () => {
  const interrupt = fakeExec(['{}'])
  await sendToChat('sess-1', 'テストを先に直して', true, interrupt.exec)
  assert.equal(interrupt.calls[0].file, 'orca')
  assert.deepEqual(interrupt.calls[0].args,
    ['agent', 'send', 'orca_session_id:sess-1', '--text=テストを先に直して', '--now', '--json'])
  assert.ok(interrupt.calls[0].options.timeoutMs > 0)

  for (const [text, argument] of [
    ['--now と書いた文', '--text=--now と書いた文'],
    ['--now', '--text=--now'],
    ['--environment=other-host', '--text=--environment=other-host'],
    ['$(rm -rf ~)', '--text=$(rm -rf ~)']
  ]) {
    const queued = fakeExec(['{}'])
    await sendToChat('sess-1', text, false, queued.exec)
    assert.deepEqual(queued.calls[0].args, ['agent', 'send', 'orca_session_id:sess-1', argument, '--json'])
    assert.ok(!queued.calls[0].args.includes('--now'))
  }
})

test('a chat send failure is returned as the command error', async () => {
  await assert.rejects(sendToChat('sess-1', 'hello', false, async () => {
    throw new CommandFailedError('orca', 1, {})
  }), (error: unknown) => error instanceof CommandFailedError)
})

test('only structured chat refusal reasons replace the command diagnostic', async () => {
  const text = 'テストを先に直して'
  for (const stdout of ['', "Orca isn't running", '{"error":{"message":false}}']) {
    await assert.rejects(sendToChat('sess-1', text, false, async () => {
      throw new CommandFailedError('orca', 1, { stdout })
    }), (error: unknown) => error instanceof CommandFailedError && error.message === 'orca failed (1)')
  }
  await assert.rejects(sendToChat('sess-1', text, false, async () => {
    throw new CommandFailedError('orca', 1, { stdout: JSON.stringify({ error: { message: `Chat is closed. ${text}` } }) })
  }), (error: unknown) => error instanceof Error && error.name === 'OrcaSendError' &&
    error.message.includes('Chat is closed.') && !error.message.includes(text))
})

test('a send whose outcome Orca cannot tell, or that times out, is unknown rather than failed', async () => {
  for (const code of ['runtime_timeout', 'runtime_unavailable', 'operation_unknown']) {
    await assert.rejects(sendToChat('sess-1', 'hello', false, async () => {
      throw new CommandFailedError('orca', 1, { stdout: JSON.stringify({ error: { code, message: 'The message may have been accepted.' } }) })
    }), (error: unknown) => error instanceof SendOutcomeUnknownError)
  }
  await assert.rejects(sendToTerminal('term_1', 'hello', async () => { throw new AdapterTimeoutError('orca') }),
    (error: unknown) => error instanceof SendOutcomeUnknownError)
})

test('sends to a terminal with the CLI, which reaches terminals outside the active worktree', async () => {
  const sent = fakeExec(['{}'])
  await sendToTerminal('term_1', '--continue the checks', sent.exec)
  assert.deepEqual(sent.calls[0].args,
    ['terminal', 'send', '--terminal', 'term_1', '--text=--continue the checks', '--enter', '--json'])
  await assert.rejects(sendToTerminal('term_1', 'hello', async () => {
    throw new CommandFailedError('orca', 1, { stdout: JSON.stringify({ error: { code: 'not_found', message: 'terminal not found' } }) })
  }), (error: unknown) => error instanceof Error && error.message === 'terminal not found' && !(error instanceof SendOutcomeUnknownError))
})

test('returns the run slug and the run folder it read for each TAKT task', async () => {
  await fixtureFiles(async (base, write) => {
    const project = join(base, 'sample-app')
    const clone = join(base, 'sample-clone')
    const startTime = '2026-01-15T10:00:00.000Z'
    const content = 'Verify the sample application'
    await write('sample-app/.takt/tasks.yaml', 'tasks: []')
    await write(`sample-clone/.takt/runs/${SLUG}/meta.json`, {
      task: content, status: 'running', currentIteration: 1, startTime, updatedAt: startTime,
      stepExecutions: [{ workflow: 'example-workflow', step: 'verify', count: 1 }]
    })
    const answer = JSON.stringify({ tasks: [
      { name: 'ols-g001-e1', kind: 'running', worktreePath: clone, data: { task: content } },
      { name: 'ols-g002-e1', kind: 'pending', data: { task: 'Not started yet' } }
    ] })
    const tasks = (await readTaktProject(project, Date.parse(startTime), fakeExec([answer]).exec))?.tasks ?? []
    assert.equal(tasks[0].runSlug, SLUG)
    assert.equal(tasks[0].runPath, join(clone, '.takt', 'runs', SLUG))
    assert.equal(tasks[1].runSlug, undefined)
    assert.equal(tasks[1].runPath, undefined)
  })
})

test('reads the step history from the run logs, newest 50 in time order', async () => {
  await fixtureFiles(async (base, write) => {
    const runPath = join(base, 'runs', SLUG)
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 15, 10, minute)).toISOString()
    const lines = Array.from({ length: 30 }, (_, index) => [
      JSON.stringify({ type: 'step_start', step: `step-${index}`, timestamp: at(index * 2) }),
      JSON.stringify({ type: 'step_complete', step: `step-${index}`, status: 'done', timestamp: at(index * 2 + 1) })
    ]).flat()
    await write(`runs/${SLUG}/logs/session-a.jsonl`, lines.slice(31).join('\n'))
    await write(`runs/${SLUG}/logs/session-b.jsonl`, lines.slice(0, 31).join('\n'))
    await write(`runs/${SLUG}/logs/notes.txt`, JSON.stringify({ type: 'step_start', step: 'ignored', timestamp: at(59) }))
    const steps = await readStepLog(runPath)
    assert.equal(steps.length, 50)
    assert.equal(steps[0].at, Date.parse(at(10)))
    assert.equal(steps.at(-1)?.at, Date.parse(at(59)))
    assert.ok(steps.every(({ step }) => step !== 'ignored'))
    assert.ok(steps.every((step, index) => index === 0 || steps[index - 1].at <= step.at))

    assert.deepEqual(await readStepLog(join(base, 'runs', 'missing')), [])
  })
})

type Message = { jsonrpc: string; id?: number; method: string; params?: Record<string, unknown> }

function fakeTaktMcp(answer: (message: Message) => unknown) {
  const spawned: { command: string; args: string[]; cwd: unknown }[] = []
  const received: Message[] = []
  const state = { killed: false, inputClosed: false }
  const spawn = (command: string, args: string[] = [], options: { cwd?: string } = {}) => {
    spawned.push({ command, args, cwd: options.cwd })
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 4242,
      killed: false,
      kill(signal?: string) {
        state.killed = true
        child.killed = true
        setImmediate(() => { child.emit('exit', null, signal ?? 'SIGTERM'); child.emit('close', null, signal ?? 'SIGTERM') })
        return true
      }
    })
    let buffer = ''
    child.stdin.setEncoding('utf8')
    child.stdin.on('data', (chunk: string) => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const text = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        if (!text) continue
        const message = JSON.parse(text) as Message
        received.push(message)
        const reply = answer(message)
        if (reply !== undefined) child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, ...reply as object })}\n`)
      }
    })
    child.stdin.on('finish', () => {
      state.inputClosed = true
      setImmediate(() => { child.emit('exit', 0, null); child.emit('close', 0, null) })
    })
    return child
  }
  return { spawn: spawn as never, spawned, received, state }
}

const initialized = { result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'takt', version: '0.75.0' } } }

test('tells a running TAKT run through takt-mcp started in the project folder: initialize, initialized, then the tool call', async () => {
  const server = fakeTaktMcp((message) => {
    if (message.method === 'initialize') return initialized
    if (message.method === 'tools/call') {
      return { result: { content: [{ type: 'text', text: JSON.stringify({ runSlug: SLUG, instructionId: 3, target: 'next-step' }) }] } }
    }
    return undefined
  })
  const result = await tellRun(PROJECT, SLUG, 'テストを先に直して', { spawn: server.spawn, timeoutMs: 1000 })
  assert.equal(server.spawned.length, 1)
  assert.equal(server.spawned[0].command, 'takt-mcp')
  assert.equal(server.spawned[0].cwd, PROJECT)
  assert.deepEqual(server.received.map(({ method }) => method), ['initialize', 'notifications/initialized', 'tools/call'])
  assert.equal(server.received[1].id, undefined, 'the initialized notification has no id')
  assert.deepEqual(server.received[2].params, {
    name: 'takt_tell_run', arguments: { cwd: PROJECT, runSlug: SLUG, content: 'テストを先に直して' }
  })
  assert.equal(result.instructionId, 3)
  assert.equal(result.runSlug, SLUG)
  assert.ok(server.state.killed || server.state.inputClosed, 'the process is stopped after the call')
})

test('a tool error or a JSON-RPC error from takt-mcp is a TaktMcpError with the reason', async () => {
  const toolError = fakeTaktMcp((message) => message.method === 'initialize' ? initialized
    : message.method === 'tools/call' ? { result: { isError: true, content: [{ type: 'text', text: 'run is not running' }] } }
      : undefined)
  await assert.rejects(tellRun(PROJECT, SLUG, 'hello', { spawn: toolError.spawn, timeoutMs: 1000 }),
    (error: unknown) => error instanceof TaktMcpError && error.message.includes('run is not running'))
  assert.ok(toolError.state.killed || toolError.state.inputClosed)

  const rpcError = fakeTaktMcp((message) => message.method === 'initialize'
    ? { error: { code: -32602, message: 'unsupported protocol version' } } : undefined)
  await assert.rejects(tellRun(PROJECT, SLUG, 'hello', { spawn: rpcError.spawn, timeoutMs: 1000 }),
    (error: unknown) => error instanceof TaktMcpError && error.message.includes('unsupported protocol version'))
  assert.deepEqual(rpcError.received.map(({ method }) => method), ['initialize'])
})

test('stops waiting for takt-mcp after the time limit and kills it', async () => {
  const silent = fakeTaktMcp((message) => message.method === 'initialize' ? initialized : undefined)
  await assert.rejects(tellRun(PROJECT, SLUG, 'hello', { spawn: silent.spawn, timeoutMs: 30 }),
    (error: unknown) => error instanceof AdapterTimeoutError)
  assert.equal(silent.state.killed, true)
})
