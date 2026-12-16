import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  activityLabel, parseTranscript, readPaneTranscript, readTranscript, readTranscriptLink, resultSummary, toolDetail, toolName, transcriptLinkPath
} from './transcript'

const CWD = '/work/example-app'
const at = (second: number) => `2026-01-15T10:00:${String(second).padStart(2, '0')}.000Z`
const user = (content: unknown, second = 0, extra = {}) =>
  JSON.stringify({ type: 'user', timestamp: at(second), cwd: CWD, message: { role: 'user', content }, ...extra })
const assistant = (id: string, block: unknown, stop: string | null = 'tool_use', second = 1) =>
  JSON.stringify({ type: 'assistant', timestamp: at(second), cwd: CWD, message: { id, role: 'assistant', content: [block], stop_reason: stop } })
const result = (id: string, content: unknown, isError = false) =>
  user([{ type: 'tool_result', tool_use_id: id, content, is_error: isError }], 3)

test('joins the lines of one model message and attaches each tool result to its step', () => {
  const { messages, state } = parseTranscript([
    user('テストを直して'),
    assistant('m1', { type: 'thinking', thinking: 'hidden' }),
    assistant('m1', { type: 'text', text: '先にテストを流します' }),
    assistant('m1', { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test\n--silent' } }),
    assistant('m1', { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: `${CWD}/src/session.ts` } }),
    result('t1', 'FAIL session\n2 failed'),
    result('t2', [{ type: 'text', text: '1\tconst a = 1\n2\tconst b = 2' }]),
    assistant('m2', { type: 'tool_use', id: 't3', name: 'Edit', input: { file_path: '/elsewhere/x.ts' } }),
    result('t3', 'The file has been updated'),
    assistant('m3', { type: 'text', text: '**直しました**' }, 'end_turn', 9)
  ])
  assert.equal(state, 'done')
  assert.deepEqual(messages, [
    { role: 'user', text: 'テストを直して', at: Date.parse(at(0)) },
    { role: 'assistant', text: '先にテストを流します', at: Date.parse(at(1)), tools: ['Bash', 'Read'], steps: [
      { name: 'Bash', detail: 'npm test', result: 'FAIL session（ほか 1 行）', done: true },
      { name: 'Read', detail: 'src/session.ts', result: '2 行', done: true }
    ] },
    { role: 'assistant', text: '', at: Date.parse(at(1)), tools: ['Edit'], steps: [
      { name: 'Edit', detail: '/elsewhere/x.ts', result: null, done: true }
    ] },
    { role: 'assistant', text: '**直しました**', at: Date.parse(at(9)) }
  ])
})

test('a turn goes on until the model ends it; an interruption ends it', () => {
  assert.equal(parseTranscript([user('調べて')]).state, 'working')
  const running = parseTranscript([user('調べて'), assistant('m1', { type: 'tool_use', id: 't1', name: 'Grep', input: { pattern: 'expiresAt' } })])
  assert.equal(running.state, 'working')
  assert.deepEqual(running.messages[1].steps, [{ name: 'Grep', detail: 'expiresAt', result: null }])
  assert.equal(parseTranscript([user('調べて'), user('[Request interrupted by user]')]).state, 'done')
  assert.equal(parseTranscript([]).state, null)
})

test('says what is still running: a tool waiting for its result, then work left in the background until its notice', () => {
  const started = (id: string, second: number, content: string) =>
    JSON.stringify({ type: 'user', timestamp: at(second), cwd: CWD, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } })
  const notice = (body: string, second: number) => user(`<task-notification>\n${body}\n</task-notification>`, second)
  const lines = [
    user('CI を見ながら直して'),
    assistant('m1', { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test', description: 'Run the unit tests' } }, 'tool_use', 2)
  ]
  const waiting = parseTranscript(lines).activity
  assert.deepEqual(waiting.running, [{ label: 'Run the unit tests', since: Date.parse(at(2)) }])
  assert.deepEqual(waiting.background, [])

  lines.push(
    started('t1', 3, 'ok'),
    assistant('m2', { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'gh pr checks 12 --watch', description: 'Watch the CI checks', run_in_background: true } }, 'tool_use', 4),
    started('t2', 5, 'Command running in background with ID: bci1. Output is being written to: /tmp/example/bci1.output'),
    assistant('m3', { type: 'tool_use', id: 't3', name: 'Agent', input: { subagent_type: 'review', description: 'Review the change', prompt: 'Read the diff', run_in_background: true } }, 'tool_use', 6),
    started('t3', 7, 'Async agent launched successfully.\nagentId: a1b2c3 (internal ID)'),
    assistant('m4', { type: 'tool_use', id: 't4', name: 'Monitor', input: { description: 'Watch the deploy log', command: 'tail -f example.log' } }, 'tool_use', 8),
    started('t4', 9, 'Monitor started (task bmon1, expires in 30m unless the source ends first)'),
    assistant('m4b', { type: 'tool_use', id: 't6', name: 'Bash', input: { command: 'grep -r background logs', description: 'Search the logs' } }, 'tool_use', 9),
    started('t6', 9, 'logs/a.txt: Command running in background with ID: bfake1'),
    assistant('m5', { type: 'text', text: '待ちます' }, 'end_turn', 10)
  )
  const left = parseTranscript(lines)
  assert.equal(left.state, 'done')
  assert.deepEqual(left.activity.running, [])
  assert.deepEqual(left.activity.background, [
    { label: 'Watch the CI checks', since: Date.parse(at(5)) },
    { label: 'review「Review the change」', since: Date.parse(at(7)) },
    { label: 'Watch the deploy log', since: Date.parse(at(9)), until: Date.parse(at(9)) + 30 * 60_000 }
  ], 'output that only quotes Claude Code\'s words (Search the logs) leaves nothing in the background')

  lines.push(
    notice('<task-id>bmon1</task-id>\n<event>line 12: deployed</event>', 20),
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: at(21),
      content: '<task-notification>\n<task-id>bci1</task-id>\n<tool-use-id>t2</tool-use-id>\n<status>completed</status>\n</task-notification>' }),
    assistant('m6', { type: 'tool_use', id: 't5', name: 'TaskStop', input: { task_id: 'a1b2c3' } }, 'tool_use', 22),
    started('t5', 23, '{"message":"Successfully stopped task: a1b2c3"}')
  )
  assert.deepEqual(parseTranscript(lines).activity.background.map(({ label }) => label), ['Watch the deploy log'],
    'an event of a watch does not end it; a notice with a status (here one queued while it worked) or a stop does')
  const attached = JSON.stringify({ type: 'attachment', timestamp: at(30), attachment: { type: 'queued_command',
    prompt: '<task-notification>\n<task-id>bmon1</task-id>\n<status>completed</status>\n</task-notification>' } })
  assert.deepEqual(parseTranscript([...lines, attached]).activity.background, [])
})

test('a new prompt or an interruption leaves no tool waiting, and a /loop wake-up shows until it comes', () => {
  const call = assistant('m1', { type: 'tool_use', id: 't1', name: 'Grep', input: { pattern: 'expiresAt' } })
  assert.deepEqual(parseTranscript([user('調べて'), call, user('[Request interrupted by user]')]).activity.running, [])
  assert.deepEqual(parseTranscript([user('調べて'), call, user('やっぱり止めて', 5)]).activity.running, [])
  const wake = assistant('m2', { type: 'tool_use', id: 't2', name: 'ScheduleWakeup', input: { delaySeconds: 1200, reason: 'watching the CI run', prompt: '/loop' } }, 'tool_use', 2)
  assert.deepEqual(parseTranscript([user('見ていて'), wake]).activity.wakeup, { at: Date.parse(at(2)) + 1_200_000, reason: 'watching the CI run' })
  const stop = assistant('m3', { type: 'tool_use', id: 't3', name: 'ScheduleWakeup', input: { stop: true } }, 'tool_use', 3)
  assert.equal(parseTranscript([user('見ていて'), wake, stop]).activity.wakeup, null)
})

test('names a tool by the words it was given', () => {
  assert.equal(activityLabel('Bash', { command: 'npm test -- --watch=false\nmore', description: 'Run the tests' }), 'Run the tests')
  assert.equal(activityLabel('Bash', { command: 'npm test\nmore' }), 'npm test')
  assert.equal(activityLabel('Agent', { description: 'Find the callers', subagent_type: 'research' }), 'research「Find the callers」')
  assert.equal(activityLabel('Agent', { description: 'Find the callers' }), 'Find the callers')
  assert.equal(activityLabel('Read', { file_path: `${CWD}/src/a.ts` }, CWD), 'Read src/a.ts')
  assert.equal(activityLabel('mcp__example__fetch', {}), 'example:fetch')
})

test('shows what the user typed and leaves out what Claude Code adds', () => {
  const { messages } = parseTranscript([
    user('<bash-input>git status</bash-input>'),
    user('<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>'),
    user('<command-name>/review</command-name>\n<command-args>high</command-args>'),
    user('<local-command-stdout>done</local-command-stdout>'),
    user('reminder', 0, { isMeta: true }),
    user('subagent', 0, { isSidechain: true }),
    user([{ type: 'text', text: 'この画面を見て' }, { type: 'image', source: {} }]),
    'not json', '{"type":"summary"}', '{broken'
  ])
  assert.deepEqual(messages.map(({ text }) => text), ['! git status', '/review high', 'この画面を見て\n［画像］'])
})

test('names tools and their input as Claude Code does', () => {
  assert.equal(toolName('mcp__example__search_issues'), 'example:search_issues')
  assert.equal(toolDetail('Grep', { pattern: 'a.b', path: 'src' }), 'a.b')
  assert.equal(toolDetail('WebFetch', { url: 'https://example.com/a', prompt: 'x' }), 'https://example.com/a')
  assert.equal(toolDetail('Agent', { description: 'Find callers', prompt: 'long' }), 'Find callers')
  assert.equal(toolDetail('Bash', { command: 'x'.repeat(150) })?.length, 100)
  assert.equal(toolDetail('TodoWrite', { todos: [] }), null)
  assert.equal(toolDetail('Unknown', { value: '  first  ' }), 'first')
  assert.equal(resultSummary('Bash', 'boom\ntrace', true), 'boom')
  assert.equal(resultSummary('Bash', '', true), 'エラー')
  assert.equal(resultSummary('Bash', '\n\n', false), null)
  assert.equal(resultSummary('Write', 'ok', false), null)
})

test('reads the newest messages from the end of a large transcript and says whether there are older ones', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-board-transcript-'))
  const path = join(dir, 'session.jsonl')
  const filler = 'x'.repeat(4000)
  const lines: string[] = []
  for (let index = 0; index < 400; index += 1) {
    lines.push(user(`質問 ${index}`), assistant(`m${index}`, { type: 'text', text: `${filler} 回答 ${index}` }, 'end_turn'))
  }
  await writeFile(path, `${lines.join('\n')}\n`)
  const latest = await readTranscript(path, 20)
  assert.ok(latest)
  assert.equal(latest.entries.length, 20)
  assert.equal(latest.entries.at(-1)?.text, `${filler} 回答 399`)
  assert.equal(latest.limited, true)
  assert.equal(latest.state, 'done')
  assert.equal(latest.source, 'transcript')
  const all = await readTranscript(path, 100)
  assert.equal(all?.entries.length, 100)
  assert.equal(await readTranscript(join(dir, 'missing.jsonl'), 20), null)
})

test('follows the link bin/agent-state writes, only to a .jsonl file in the home folder', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agent-board-home-'))
  const path = join(home, '.claude/projects/example/session.jsonl')
  await mkdir(join(home, '.claude/projects/example'), { recursive: true })
  await writeFile(path, `${user('こんにちは')}\n`)
  const link = transcriptLinkPath(home, 'tab-1:pane-1')
  await mkdir(join(link, '..'), { recursive: true })
  const write = (transcriptPath: string, paneKey = 'tab-1:pane-1') =>
    writeFile(link, JSON.stringify({ paneKey, sessionId: 's-1', transcriptPath }))
  await write(path)
  assert.equal(await readTranscriptLink(home, 'tab-1:pane-1'), path)
  assert.deepEqual((await readPaneTranscript(home, 'tab-1:pane-1', 20))?.entries.map(({ text }) => text), ['こんにちは'])
  assert.equal(await readPaneTranscript(home, 'tab-9:pane-9', 20), null)
  for (const bad of ['/etc/example.jsonl', join(home, '../other/session.jsonl'), join(home, 'notes.txt'), 'relative/session.jsonl']) {
    await write(bad)
    assert.equal(await readTranscriptLink(home, 'tab-1:pane-1'), null, bad)
  }
  await write(path, 'tab-2:pane-1')
  assert.equal(await readTranscriptLink(home, 'tab-1:pane-1'), null, 'a link for another pane')
  await writeFile(link, '{broken')
  assert.equal(await readTranscriptLink(home, 'tab-1:pane-1'), null)
})
