// One tile's conversation feed, kept across refreshes: how many messages it asks for and how a
// failure stays inside the tile. The worker request is a stand-in.
import { assert, test } from 'orca/testing'
import { setImmediate } from 'node:timers/promises'
import { createTileFeeds } from './feeds.js'
import type { Agent, Conversation, ConversationItem, ConversationMessage, RowSummary, TaktRun } from './protocol'

const historyEntry = (row: { key: string; agents: Agent[]; taktRuns: TaktRun[]; tileRoot?: string }, run: RowSummary['run'] = null) =>
  ({ row: { tileRoot: null, ...row }, summary: { run } })
const chatAgent: Agent = {
  agent: 'claude', state: 'working', title: null, message: null, updatedAt: 1,
  paneKey: 'structured-agent-session-1', orcaSessionId: 'sess-1', channel: 'chat'
}

test('two tiles in one root read only their own conversations and refresh by pane', async () => {
  const calls: string[] = []
  const feeds = createTileFeeds({
    conversation: async (id) => {
      calls.push(id)
      return { entries: [], items: [], state: null, limited: false }
    },
    steps: async () => { throw new Error('agent tiles should read conversations') }
  }, () => {})
  const first = chatAgent
  const second = { ...first, paneKey: 'structured-agent-session-2', orcaSessionId: 'sess-other' }
  const tiles = [first, second].map((agent) => historyEntry({
    key: agent.paneKey!, agents: [agent], taktRuns: [], tileRoot: '/home/example/src/example-root'
  }))
  feeds.sync(tiles, false)
  await setImmediate()
  assert.deepEqual(calls, ['sess-1', 'sess-other'])
  feeds.refreshAgent(second.paneKey)
  await setImmediate()
  assert.deepEqual(calls, ['sess-1', 'sess-other', 'sess-other'])
})

function conversationFeed(load: (limit: number) => Promise<Conversation>) {
  const feeds = createTileFeeds({ conversation: (_id, limit) => load(limit), steps: async () => [] }, () => {})
  const task = { key: 'task', agents: [chatAgent], taktRuns: [] }
  feeds.sync([historyEntry(task)], false)
  const history = feeds.get(task.key)
  assert.ok(history?.kind === 'conversation')
  return history.feed
}

function messages(first: number, last: number): ConversationMessage[] {
  return Array.from({ length: last - first + 1 }, (_, index) => ({ role: 'user', text: `m${first + index}` }))
}

const toolItem = { kind: 'tool', name: 'example-tool' }
const toolItems = (count: number) => Array.from({ length: count }, () => toolItem)
const historyWithToolTail = [...messages(1, 21), ...toolItems(20)]
const repeatedExchange: ConversationMessage[] = [
  { role: 'user', text: '続けて' },
  { role: 'assistant', text: '了解' }
]

function conversationSource(initial: ConversationItem[]) {
  const limits: number[] = []
  const history = [...initial]
  return {
    limits,
    append(items: ConversationItem[]) { history.push(...items) },
    load: async (limit: number) => {
      limits.push(limit)
      const items = history.slice(-limit)
      return { entries: items.filter((item) => 'role' in item), items, limited: history.length > limit, state: null }
    }
  }
}

test('starts with the latest 20 and adds 20 older messages per page', async () => {
  const source = conversationSource(messages(1, 80))
  const feed = conversationFeed(source.load)
  await feed.start()
  assert.deepEqual(feed.current().entries, messages(61, 80))

  await feed.loadOlder()
  assert.deepEqual(feed.current().entries, messages(41, 80))
  await feed.loadOlder()
  assert.deepEqual(source.limits, [20, 100, 100])
  assert.deepEqual(feed.current().entries, messages(21, 80))
})

test('does not ask for older messages when the conversation was not cut off', async () => {
  const source = conversationSource(messages(1, 12))
  const feed = conversationFeed(source.load)
  await feed.start()
  await feed.loadOlder()
  assert.deepEqual(source.limits, [20])
})

test('the latest 100 items stop pagination even when the server says there is more', async () => {
  const source = conversationSource(messages(1, 101))
  const feed = conversationFeed(source.load)
  await feed.start()
  for (let page = 0; page < 4; page += 1) await feed.loadOlder()
  assert.deepEqual(feed.current().entries, messages(2, 101))
  assert.equal(feed.current().limited, true)
  assert.equal(feed.current().canLoadOlder, false)
  await feed.loadOlder()
  assert.deepEqual(source.limits, [20, 100, 100, 100, 100])

  source.append(messages(102, 102))
  await feed.refresh()
  assert.deepEqual(feed.current().entries, messages(3, 102))
  assert.equal(feed.current().canLoadOlder, false)
  assert.deepEqual(source.limits, [20, 100, 100, 100, 100, 100])
})

test('a failed read stays on this feed, keeps the messages already shown and clears on the next success', async () => {
  const source = conversationSource(messages(1, 20))
  let failing = false
  const feed = conversationFeed(async (limit) => {
    if (failing) throw new Error('example read failure')
    return source.load(limit)
  })
  const other = conversationFeed(conversationSource(messages(1, 20)).load)
  await feed.start()
  await other.start()

  failing = true
  await feed.refresh()
  assert.match(feed.current().error ?? '', /example read failure/)
  assert.deepEqual(feed.current().entries, messages(1, 20))
  assert.equal(other.current().error, null)

  failing = false
  source.append(messages(21, 21))
  await feed.refresh()
  assert.equal(feed.current().error, null)
  assert.deepEqual(feed.current().entries, messages(1, 21))
})

test('a status refresh waits for pagination and keeps its displayed messages', async () => {
  let release: () => void = () => {}
  const waiting = new Promise<void>((resolve) => { release = resolve })
  const source = conversationSource(messages(1, 80))
  const feed = conversationFeed(async (limit) => {
    const page = await source.load(limit)
    if (source.limits.length === 2) {
      await waiting
      source.append(messages(81, 81))
    }
    return page
  })
  await feed.start()
  const older = feed.loadOlder()
  const refresh = feed.refresh()
  await setImmediate()
  assert.deepEqual(source.limits, [20, 100])
  release()
  await Promise.all([older, refresh])
  assert.deepEqual(source.limits, [20, 100, 100])
  assert.deepEqual(feed.current().entries, messages(41, 81))
})

test('the same board refreshes a matching pane and retains pages until the tile leaves', async () => {
  const requests: [string, number][] = []
  const source = conversationSource(messages(1, 80))
  const boards = createTileFeeds({
    conversation: async (id, limit) => {
      requests.push([id, limit])
      return source.load(limit)
    },
    steps: async () => []
  }, () => {})
  const task = { key: 'task', agents: [chatAgent], taktRuns: [] }
  boards.sync([historyEntry(task)], false)
  await setImmediate()
  const original = boards.get(task.key)
  assert.ok(original?.kind === 'conversation')
  await original.feed.loadOlder()

  source.append(messages(81, 81))
  boards.refreshAgent('another-pane')
  boards.refreshAgent(chatAgent.paneKey!)
  await setImmediate()
  assert.deepEqual(original.feed.current().entries, messages(41, 81))

  source.append(messages(82, 82))
  boards.sync([historyEntry({ ...task })], true)
  await setImmediate()
  assert.equal(boards.get(task.key), original)
  assert.deepEqual(original.feed.current().entries, messages(41, 82))

  boards.sync([], false)
  assert.equal(boards.get(task.key), undefined)
  boards.sync([historyEntry(task)], false)
  await setImmediate()
  assert.notEqual(boards.get(task.key), original)
  assert.deepEqual(requests, [['sess-1', 20], ['sess-1', 100], ['sess-1', 100], ['sess-1', 100], ['sess-1', 20]])
})

test('a sync reads a conversation again only when the state Orca reports for its agent changed', async () => {
  let reads = 0
  const feeds = createTileFeeds({
    conversation: async () => {
      reads += 1
      return { entries: [], items: [], limited: false, state: 'waiting' as const }
    },
    steps: async () => []
  }, () => {})
  const task = { key: 'task', agents: [{ ...chatAgent, state: 'waiting' as const }], taktRuns: [] }
  feeds.sync([historyEntry(task)], false)
  await setImmediate()
  assert.equal(reads, 1)
  feeds.sync([historyEntry({ ...task })], false)
  await setImmediate()
  assert.equal(reads, 1, 'the same report reads nothing')
  feeds.sync([historyEntry({ ...task, agents: [{ ...chatAgent, state: 'done' as const, updatedAt: 2 }] })], false)
  await setImmediate()
  assert.equal(reads, 2, 'a new report reads the conversation again')
  feeds.sync([historyEntry({ ...task, agents: [{ ...chatAgent, state: 'done' as const, updatedAt: 2 }] })], true)
  await setImmediate()
  assert.equal(reads, 3, 'a refresh asked for reads it whatever the report')
})

test('SCN-U7-P1: refresh adds the new message to the 40 already displayed', async () => {
  const source = conversationSource(messages(1, 40))
  const feed = conversationFeed(source.load)
  await feed.start()
  await feed.loadOlder()
  assert.deepEqual(feed.current().entries, messages(1, 40))
  source.append(messages(41, 41))
  await feed.refresh()
  assert.deepEqual(feed.current().entries, messages(1, 41))
  assert.deepEqual(source.limits, [20, 100, 100])
})

test('SCN-U7-N1: refresh keeps all 64 messages when the same question and answer recur', async () => {
  const initial = Array.from({ length: 20 }, () => repeatedExchange).flat()
  const added = Array.from({ length: 12 }, () => repeatedExchange).flat()
  const source = conversationSource(initial)
  const feed = conversationFeed(source.load)
  await feed.start()
  await feed.loadOlder()
  assert.deepEqual(feed.current().entries, initial)
  source.append(added)
  await feed.refresh()
  assert.deepEqual(feed.current().entries, [...initial, ...added])
  assert.deepEqual(source.limits, [20, 100, 100])
})

test('SCN-U7-P2: loading older messages preserves the displayed prefix when unseen messages have arrived', async () => {
  const source = conversationSource(messages(1, 49))
  const feed = conversationFeed(source.load)
  await feed.start()
  source.append(messages(50, 70))
  await feed.refresh()
  assert.deepEqual(feed.current().entries, messages(30, 70))
  assert.equal(feed.current().canLoadOlder, true)
  assert.deepEqual(source.limits, [20, 100])

  source.append(messages(71, 92))
  await feed.loadOlder()
  assert.deepEqual(source.limits, [20, 100, 100])
  assert.deepEqual(feed.current().entries, messages(10, 92))
})

test('going back reveals the hidden prefix even if the full read window is already available', async () => {
  const source = conversationSource(messages(1, 30))
  const feed = conversationFeed(source.load)
  await feed.start()
  source.append(messages(31, 35))
  await feed.refresh()
  assert.deepEqual(feed.current().entries, messages(11, 35))
  assert.equal(feed.current().limited, false)
  assert.equal(feed.current().canLoadOlder, true)
  await feed.loadOlder()
  assert.deepEqual(feed.current().entries, messages(1, 35))
  assert.equal(feed.current().canLoadOlder, false)
  assert.deepEqual(source.limits, [20, 100, 100])
})

test('SCN-U7-N2: tool items count toward the limit and can leave fewer visible messages', async () => {
  const tools = toolItems(10)
  const source = conversationSource([...messages(1, 90), ...tools])
  const feed = conversationFeed(source.load)
  await feed.start()
  for (let page = 0; page < 4; page += 1) await feed.loadOlder()
  assert.deepEqual(feed.current().entries, messages(1, 90))
  assert.equal(feed.current().limited, false)

  source.append([toolItem])
  await feed.refresh()
  assert.deepEqual(feed.current().entries, messages(2, 90))
  assert.equal(feed.current().limited, true)
  assert.equal(feed.current().canLoadOlder, false)
  await feed.loadOlder()
  assert.deepEqual(source.limits, [20, 100, 100, 100, 100, 100])
})

test('SCN-U7-N3: refresh keeps the first returned answer when repeated text matches later in the response', async () => {
  const [question, answer] = repeatedExchange
  const initial = Array.from({ length: 45 }, () => repeatedExchange).flat()
  const tools = toolItems(10)
  const source = conversationSource([question, ...tools.slice(0, 2), ...initial.slice(1), ...tools.slice(2)])
  const feed = conversationFeed(source.load)
  await feed.start()
  for (let page = 0; page < 4; page += 1) await feed.loadOlder()
  assert.deepEqual(feed.current().entries, initial)
  assert.equal(feed.current().limited, false)
  const requestsBeforeRefresh = source.limits.length

  source.append([question, toolItem, answer])
  await feed.refresh()
  // The shown 90 messages match from the second entry of the window, so the new exchange is shown and
  // the one older duplicate answer before it stays hidden until requested.
  const { entries, limited, canLoadOlder } = feed.current()
  assert.equal(entries.length, 90)
  assert.deepEqual(entries.slice(-2), [question, answer])
  assert.equal(limited, true)
  assert.equal(canLoadOlder, true)
  await feed.loadOlder()
  assert.equal(feed.current().entries.length, 91)
  assert.equal(feed.current().canLoadOlder, false)
  assert.deepEqual(source.limits.slice(requestsBeforeRefresh), [100, 100])
})

test('a refresh does not widen the view when the newest message matches the oldest one in the window', async () => {
  // The latest user message repeats one at the start of the 100-item window; with no new messages the
  // view must stay at its 20 messages.
  const source = conversationSource([{ role: 'user', text: '続けて' }, ...messages(1, 98), { role: 'user', text: '続けて' }, ...messages(99, 117)])
  const feed = conversationFeed(source.load)
  await feed.start()
  assert.equal(feed.current().entries.length, 20)
  await feed.refresh()
  assert.equal(feed.current().entries.length, 20)
})

test('a refresh keeps the view size when the last message changed while it was being written', async () => {
  const history: ConversationItem[] = [...messages(1, 60), { role: 'assistant', text: '途中まで' }]
  const load = async (limit: number) => {
    const items = history.slice(-limit)
    return { entries: items.filter((item) => 'role' in item), items, limited: history.length > limit, state: null }
  }
  const feed = conversationFeed(load)
  await feed.start()
  assert.equal(feed.current().entries.length, 20)
  history[history.length - 1] = { role: 'assistant', text: '途中まで書いた返事の全体' }
  await feed.refresh()
  assert.equal(feed.current().entries.length, 20)
  assert.deepEqual(feed.current().entries.at(-1), { role: 'assistant', text: '途中まで書いた返事の全体' })
})

test('SCN-U7-P3: refresh keeps unique older messages hidden until requested', async () => {
  const source = conversationSource(messages(1, 30))
  const feed = conversationFeed(source.load)
  await feed.start()
  assert.deepEqual(feed.current().entries, messages(11, 30))

  source.append(messages(31, 35))
  await feed.refresh()
  assert.deepEqual(feed.current().entries, messages(11, 35))
  assert.equal(feed.current().limited, false)
  assert.equal(feed.current().canLoadOlder, true)
  assert.deepEqual(source.limits, [20, 100])
})

test('SCN-U7-N4: matching first and last messages in a full response still allow 20-message pages', async () => {
  const history = [...messages(1, 70), ...messages(1, 1)]
  const source = conversationSource(history)
  const feed = conversationFeed(source.load)
  await feed.start()
  assert.deepEqual(feed.current().entries, history.slice(51))

  await feed.loadOlder()
  assert.equal(feed.current().limited, false)
  assert.equal(feed.current().entries.length, 40)
  assert.deepEqual(feed.current().entries, history.slice(31))
  assert.equal(feed.current().canLoadOlder, true)
  assert.deepEqual(source.limits, [20, 100])

  await feed.loadOlder()
  assert.deepEqual(feed.current().entries, history.slice(11))
  assert.equal(feed.current().canLoadOlder, true)
  assert.deepEqual(source.limits, [20, 100, 100])
})

test('SCN-U7-E1: when the newest 20 items are all tool calls, the tile shows the newest 20 messages', async () => {
  const source = conversationSource(historyWithToolTail)
  const feed = conversationFeed(source.load)
  await feed.start()
  assert.deepEqual(feed.current().entries, messages(2, 21))
  assert.equal(feed.current().canLoadOlder, true)
  assert.deepEqual(source.limits, [20, 100])

  await feed.refresh()
  assert.deepEqual(feed.current().entries, messages(2, 21))
  assert.deepEqual(source.limits, [20, 100, 100])
})

test('SCN-U7-E2: going back from a tool-tail start reveals the remaining older messages', async () => {
  const source = conversationSource(historyWithToolTail)
  const feed = conversationFeed(source.load)
  await feed.start()
  await feed.loadOlder()
  assert.deepEqual(feed.current().entries, messages(1, 21))
  assert.equal(feed.current().canLoadOlder, false)
})

for (const [scenario, toolCount] of [['SCN-U7-E3', 0], ['SCN-U7-E4', 20], ['SCN-U7-E5', 19]] as const) {
  test(`${scenario}: a new message followed by ${toolCount} tool items is added below the shown messages`, async () => {
    const source = conversationSource(historyWithToolTail)
    const feed = conversationFeed(source.load)
    await feed.start()

    source.append([...messages(22, 22), ...toolItems(toolCount)])
    await feed.refresh()
    assert.deepEqual(feed.current().entries, messages(2, 22))
    assert.equal(feed.current().canLoadOlder, true)
  })
}

const acknowledgment: ConversationMessage = { role: 'assistant', text: '了解' }

test('SCN-U7-E6: a new identical message is shown when the older one has left the window', async () => {
  const source = conversationSource([...messages(1, 20), acknowledgment, ...toolItems(32)])
  const feed = conversationFeed(source.load)
  await feed.start()
  assert.deepEqual(feed.current().entries, [...messages(2, 20), acknowledgment])

  source.append([acknowledgment, ...toolItems(67)])
  await feed.refresh()
  assert.deepEqual(feed.current().entries, [acknowledgment])
  assert.equal(feed.current().canLoadOlder, false)
})

test('a TAKT-only task reads steps by its run address and a terminal without a session cannot read history', async () => {
  const addresses: unknown[] = []
  let step = 'plan'
  const feeds = createTileFeeds({
    conversation: async () => { throw new Error('Unexpected conversation request') },
    steps: async (address) => {
      addresses.push(address)
      return [{ at: 1, step, kind: 'start', status: null }]
    }
  }, () => {})
  const run: TaktRun = {
    key: '["/example/project","example-run"]', runSlug: 'example-slug', name: 'example-run', kind: 'running',
    branch: null, worktreePath: null, prUrl: null, startedAt: 1, completedAt: null, pr: null, sessions: []
  }
  const task = { key: 'task', agents: [], taktRuns: [run] }
  feeds.sync([historyEntry(task)], false)
  await setImmediate()
  const history = feeds.get(task.key)
  assert.ok(history?.kind === 'steps')
  assert.equal(history.feed.current().entries[0]?.step, 'plan')
  assert.deepEqual(addresses, [{ projectPath: '/example/project', runSlug: 'example-slug' }])

  step = 'implement'
  feeds.sync([historyEntry(task)], true)
  await setImmediate()
  assert.equal(feeds.get(task.key), history)
  assert.deepEqual(history.feed.current().entries.map((entry) => entry.step), ['implement'])
  assert.equal(history.feed.current().canLoadOlder, false)

  const terminal: Agent = { agent: 'codex', state: 'waiting', title: null, message: null, updatedAt: 2, channel: 'terminal' }
  feeds.sync([historyEntry({ ...task, agents: [terminal] })], true)
  assert.deepEqual(feeds.get(task.key), { kind: 'unavailable', terminal: true })
  assert.equal(addresses.length, 2)

  const summaryRun = { ...run, name: 'featured', runSlug: 'featured-slug', worktreePath: '/example/clone' }
  const summary = { name: summaryRun.name, kind: 'running', step: null, position: 0, total: 0 }
  feeds.sync([historyEntry({ ...task, taktRuns: [run, summaryRun] }, summary)], false)
  await setImmediate()
  assert.deepEqual(addresses.at(-1), { projectPath: '/example/project', runSlug: 'featured-slug' })
})

test('follows a turn that goes on: a transcript at each tick, Orca at most every 5 s, nothing once it ends', async () => {
  let state: string = 'working'
  let source: 'transcript' | 'orca' = 'transcript'
  let text = 'first'
  const calls: string[] = []
  const changed: string[] = []
  const feeds = createTileFeeds({
    conversation: async (id) => {
      calls.push(id)
      const entries: ConversationMessage[] = [{ role: 'assistant', text }]
      return { entries, items: entries, state, limited: false, source }
    },
    steps: async () => []
  }, (key) => { changed.push(key) })
  feeds.sync([historyEntry({ key: 'tile', agents: [chatAgent], taktRuns: [] })], false)
  await setImmediate()
  assert.equal(calls.length, 1)
  assert.equal(changed.length, 1)

  feeds.refreshLive(10_000)
  await setImmediate()
  assert.equal(calls.length, 2)
  assert.equal(changed.length, 1, 'a read that found nothing new draws nothing')
  text = 'second'
  feeds.refreshLive(11_500)
  await setImmediate()
  assert.equal(changed.length, 2)

  source = 'orca'
  feeds.refreshLive(13_000)
  await setImmediate()
  assert.equal(calls.length, 4, 'the last read was from the transcript')
  feeds.refreshLive(14_500)
  await setImmediate()
  assert.equal(calls.length, 4, 'Orca is read again only after 5 s')
  feeds.refreshLive(18_000)
  await setImmediate()
  assert.equal(calls.length, 5)

  state = 'done'
  feeds.refreshLive(30_000)
  await setImmediate()
  const ended = calls.length
  feeds.refreshLive(40_000)
  await setImmediate()
  assert.equal(calls.length, ended, 'a finished turn waits for Orca to report the agent again')
})

test('after a send the conversation is read at once and at each tick for a while, even when the turn had ended', async () => {
  const calls: string[] = []
  const feeds = createTileFeeds({
    conversation: async (id) => {
      calls.push(id)
      const entries: ConversationMessage[] = [{ role: 'assistant', text: 'done' }]
      return { entries, items: entries, state: 'done', limited: false, source: 'orca' as const }
    },
    steps: async () => []
  }, () => undefined)
  feeds.sync([historyEntry({ key: 'tile', agents: [chatAgent], taktRuns: [] })], false)
  await setImmediate()
  feeds.refreshLive(1_000)
  await setImmediate()
  assert.equal(calls.length, 1, 'an ended turn is not followed')

  feeds.expect(chatAgent.paneKey ?? '', 10_000)
  await setImmediate()
  assert.equal(calls.length, 2, 'the send reads it at once')
  feeds.refreshLive(2_000)
  await setImmediate()
  feeds.refreshLive(3_500)
  await setImmediate()
  assert.equal(calls.length, 4, 'and at each tick, Orca too, while it waits for the answer')
  feeds.refreshLive(10_500)
  await setImmediate()
  assert.equal(calls.length, 4, 'then no longer')
})
