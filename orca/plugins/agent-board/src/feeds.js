import { preferredTaktTarget, runAddress } from './tiles.js'
import { MAX_CONVERSATION_MESSAGES } from './requests.js'

const PAGE_SIZE = 20
// A conversation read through Orca starts a command each time, so an agent at work is read again less often than
// one with a transcript (a file read in the worker).
export const ORCA_LIVE_MS = 5_000

/** @template {{entries: unknown[], limited: boolean}} T
 * @param {(previous: T | undefined, older: boolean) => Promise<{data: T, canLoadOlder: boolean}>} load
 * @param {(older: boolean) => void} changed */
function createFeed(load, changed) {
  /** @type {{data: T, canLoadOlder: boolean} | undefined} */
  let page
  /** @type {string | null} */
  let error = null
  /** @type {Promise<void> | undefined} */
  let pending
  let refreshQueued = false

  /** @param {boolean} older */
  function read(older) {
    pending = Promise.resolve().then(async () => {
      const before = page === undefined ? null : JSON.stringify([page, error])
      try {
        page = await load(page?.data, older)
        error = null
      } catch (reason) {
        error = reason instanceof Error ? reason.message : String(reason)
      }
      // A read that found nothing new draws nothing, so frequent reads keep the tile still.
      if (older || before !== JSON.stringify([page, error])) changed(older)
    }).finally(() => {
      pending = undefined
      if (refreshQueued) {
        refreshQueued = false
        return read(false)
      }
    })
    return pending
  }

  return {
    start: () => pending ?? read(false),
    refresh() {
      if (!pending) return read(false)
      refreshQueued = true
      return pending
    },
    loadOlder() {
      if (pending || !page?.canLoadOlder) return pending
      return read(true)
    },
    current: () => ({ ...(page?.data ?? { entries: [], limited: false, state: null }), error,
      canLoadOlder: page?.canLoadOlder ?? false, loaded: page !== undefined })
  }
}

/** @typedef {{row: Pick<import('./protocol').TaskRow, 'key' | 'agents' | 'taktRuns' | 'tileRoot'>,
 * summary: Pick<import('./protocol').RowSummary, 'run'>}} HistoryRow */
/** @typedef {import('./protocol').Conversation} Conversation */
/** @typedef {import('./protocol').TaktRunAddress} TaktRunAddress */
/** @typedef {import('./protocol').StepLogEntry} StepLogEntry */

/** @param {Conversation['items'][number]} previous @param {Conversation['items'][number]} current */
function sameConversationItem(previous, current) {
  if ('role' in previous) return 'role' in current && previous.role === current.role && previous.text === current.text &&
    String(previous.tools ?? '') === String(current.tools ?? '') && previous.at === current.at
  return 'kind' in current && previous.kind === current.kind && previous.name === current.name
}

/** @param {Conversation['entries']} previous @param {Conversation['entries']} window @param {boolean} limited */
function findDisplayedMessageStart(previous, window, limited) {
  // Prefer a position where every shown message is still in the window.
  for (let start = 0; start <= window.length - previous.length; start += 1) {
    if (previous.every((entry, index) => sameConversationItem(entry, window[start + index]))) return start
  }
  // A limited window may have cut off the oldest shown messages; try the largest overlap first.
  if (limited) {
    for (let skipped = 1; skipped < previous.length; skipped += 1) {
      const rest = previous.slice(skipped)
      if (rest.length <= window.length && rest.every((entry, index) => sameConversationItem(entry, window[index]))) return 0
    }
  }
  // No match (for example the last message was still being written): keep showing as many as before.
  return Math.max(0, window.length - previous.length)
}

/** @param {(limit: number) => Promise<Conversation>} load @param {(older: boolean) => void} changed */
function createConversationFeed(load, changed) {
  return createFeed(/** @param {Conversation | undefined} previous @param {boolean} older */ async (previous, older) => {
    if (!previous) {
      const latest = await load(PAGE_SIZE)
      if (latest.entries.length || !latest.limited) return { data: latest, canLoadOlder: latest.limited }

      // The newest items were all tool calls: read the wider window and show its newest messages
      // instead of an empty tile.
      const window = await load(MAX_CONVERSATION_MESSAGES)
      const start = Math.max(0, window.entries.length - PAGE_SIZE)
      return { data: { ...window, entries: window.entries.slice(start) }, canLoadOlder: start > 0 }
    }

    const window = await load(MAX_CONVERSATION_MESSAGES)
    const displayStart = previous.entries.length
      ? findDisplayedMessageStart(previous.entries, window.entries, window.limited)
      : Math.max(0, window.entries.length - PAGE_SIZE)
    const start = Math.max(0, displayStart - (older ? PAGE_SIZE : 0))
    return {
      data: { ...window, entries: window.entries.slice(start) },
      canLoadOlder: start > 0
    }
  }, changed)
}

/** The agent whose conversation a row shows: a tile's own agent, or else the newest agent that is not a child.
 * @param {HistoryRow['row']} row */
function historyAgent(row) {
  return row.tileRoot !== null ? row.agents[0] : row.agents.reduce(
    /** @param {import('./protocol').Agent | undefined} newest */ (newest, candidate) =>
      !candidate.parentPaneKey && (!newest || (candidate.updatedAt ?? -Infinity) > (newest.updatedAt ?? -Infinity))
        ? candidate : newest, undefined)
}

/** @param {HistoryRow} entry */
function historySource(entry) {
  const { row } = entry
  const agent = historyAgent(row)
  if (agent?.orcaSessionId) {
    return { kind: /** @type {const} */ ('conversation'), id: agent.orcaSessionId, paneKey: agent.paneKey,
      terminal: agent.channel === 'terminal' }
  }
  if (!row.agents.length) {
    const run = preferredTaktTarget(entry)?.run ??
      row.taktRuns.find(({ kind, runSlug }) => kind === 'running' && runSlug)
    const address = run && runAddress(run)
    if (address) return { kind: /** @type {const} */ ('steps'), address }
  }
  return { kind: /** @type {const} */ ('unavailable'), terminal: agent?.channel === 'terminal' }
}

/** @param {{conversation: (id: string, limit: number) => Promise<Conversation>,
 * steps: (address: TaktRunAddress) => Promise<StepLogEntry[]>}} readers
 * @param {(rowKey: string, older: boolean) => void} changed */
export function createTileFeeds(readers, changed) {
  /** @type {Map<string, {identity: string, reported?: string, history: ReturnType<typeof createHistory>, liveAt?: number,
   * expectUntil?: number}>} */
  const histories = new Map()

  /** @param {ReturnType<typeof historySource>} source @param {(older: boolean) => void} notify */
  function createHistory(source, notify) {
    if (source.kind === 'conversation') return { ...source, feed: createConversationFeed((limit) => readers.conversation(source.id, limit), notify) }
    if (source.kind === 'steps') return { ...source, feed: createFeed(async () =>
      ({ data: { entries: await readers.steps(source.address), limited: false }, canLoadOlder: false }), notify) }
    return source
  }

  return {
    /** Starts reading the conversation or steps of each row. One already read is read again when `refresh`, or when
     * the state Orca reports for its agent changed since the last sync.
     * @param {HistoryRow[]} rows @param {boolean} refresh */
    sync(rows, refresh) {
      const visible = new Set(rows.map(({ row }) => row.key))
      for (const key of histories.keys()) if (!visible.has(key)) histories.delete(key)
      for (const entry of rows) {
        const { row } = entry
        const source = historySource(entry)
        const identity = JSON.stringify(source)
        const agent = historyAgent(row)
        const reported = agent && `${agent.state}:${agent.updatedAt ?? ''}`
        const previous = histories.get(row.key)
        if (previous?.identity === identity) {
          const moved = previous.reported !== reported
          previous.reported = reported
          if ((refresh || moved) && previous.history.kind !== 'unavailable') void previous.history.feed.refresh()
          continue
        }
        const history = createHistory(source, (older) => {
          if (histories.get(row.key)?.history === history) changed(row.key, older)
        })
        histories.set(row.key, { identity, reported, history })
        if (history.kind !== 'unavailable') void history.feed.start()
      }
    },
    /** After a send, reads the agent's conversation now and at each refreshLive until `until`, whatever its state, so
     * the message and the answer show without waiting for Orca to report the agent at work.
     * @param {string} paneKey @param {number} until */
    expect(paneKey, until) {
      for (const entry of histories.values()) {
        if (entry.history.kind !== 'conversation' || entry.history.paneKey !== paneKey) continue
        entry.expectUntil = until
        void entry.history.feed.refresh()
      }
    },
    /** @param {string} paneKey */
    refreshAgent(paneKey) {
      for (const { history } of histories.values()) {
        if (history.kind === 'conversation' && history.paneKey === paneKey) void history.feed.refresh()
      }
    },
    /** Reads again the conversations whose last turn is still going: one from a transcript at each call, one read
     * through Orca at most every ORCA_LIVE_MS. A finished turn is read again when Orca reports the agent's state.
     * @param {number} now */
    refreshLive(now) {
      for (const entry of histories.values()) {
        const { history } = entry
        if (history.kind !== 'conversation') continue
        const current = history.feed.current()
        const expecting = (entry.expectUntil ?? 0) > now
        if (!current.loaded || (current.state !== 'working' && !expecting)) continue
        if (!expecting && ('source' in current ? current.source : undefined) !== 'transcript' && now - (entry.liveAt ?? 0) < ORCA_LIVE_MS) continue
        entry.liveAt = now
        void history.feed.refresh()
      }
    },
    /** @param {string} rowKey */
    get(rowKey) { return histories.get(rowKey)?.history }
  }
}
