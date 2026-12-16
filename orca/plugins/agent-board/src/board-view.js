import { LAST_SNAPSHOT, REFRESH_WORKSPACE, SNAPSHOT } from './requests.js'
import { pathKey } from './paths.js'

/** @typedef {import('./protocol').BoardSnapshot} BoardSnapshot */
/** @typedef {import('./protocol').BoardScope} BoardScope */
/** @typedef {import('./protocol').GroupedRow} GroupedRow */
/** @typedef {import('./protocol').SnapshotScope} SnapshotScope */
/** @typedef {import('./protocol').WorkspaceRefresh} WorkspaceRefresh */

const FAST_MS = 15_000
const SLOW_MS = 60_000

const REQUEST_OPTIONS = { timeoutMs: 120_000 }

/** @param {BoardSnapshot} snapshot @param {BoardScope} scope @param {boolean} cleanupOnly */
export function visibleRows(snapshot, scope, cleanupOnly) {
  /** @param {GroupedRow} entry */
  const inScope = ({ row }) => scope === 'all' || row.kind === scope
  const pinned = snapshot.pinned.filter(inScope)
  const groups = snapshot.groups.map(({ group, rows }) => ({
    group,
    rows: rows.filter((entry) => inScope(entry) && (group !== 'idle' || !cleanupOnly || entry.cleanupCandidate))
  }))
  return {
    pinned, groups,
    keys: [...pinned, ...groups.flatMap(({ rows }) => rows)].map(({ row }) => row.key)
  }
}

/** @param {BoardSnapshot} snapshot @param {BoardScope} scope @param {boolean} cleanupOnly @param {GroupedRow[]} overflow */
export function drawerRows(snapshot, scope, cleanupOnly, overflow) {
  const { pinned, groups } = visibleRows(snapshot, scope, cleanupOnly)
  const visibleGroups = groups.filter(({ rows }) => rows.length)
  const visibleOverflow = cleanupOnly ? overflow.filter(({ group }) => group !== 'idle') : overflow
  const rows = [...visibleOverflow, ...pinned, ...visibleGroups.flatMap((section) => section.rows)]
  return {
    overflow: visibleOverflow, pinned, groups: visibleGroups,
    keys: rows.map(({ row }) => row.key),
    attention: rows.filter(({ group }) => group === 'attention').length,
    cleanupCount: rows.filter(({ cleanupCandidate }) => cleanupCandidate).length
  }
}

/** While a detail is shown the drawer is hidden, so toggling it there means "show the drawer": the board closes the
 * detail and the drawer opens, instead of flipping a state the user cannot see.
 * @param {boolean} open @param {'toggle' | 'close'} action @param {boolean} [detailOpen] */
export function drawerOpenAfter(open, action, detailOpen = false) {
  if (action === 'close') return false
  return detailOpen || !open
}

/** @param {boolean} drawerOpen @param {boolean} detailOpen */
export function drawerShown(drawerOpen, detailOpen) {
  return drawerOpen && !detailOpen
}

/** @param {boolean} detailOpen @param {boolean} drawerOpen */
export function escapeTarget(detailOpen, drawerOpen) {
  return detailOpen ? 'detail' : drawerOpen ? 'drawer' : null
}

/** @param {GroupedRow[]} tiles @param {BoardScope} scope @param {import('./protocol').Root | null} root */
export function visibleTiles(tiles, scope, root) {
  if (root) {
    const rootPath = pathKey(root.path)
    return tiles.filter(({ row }) => row.tileRoot === rootPath)
  }
  return tiles.filter(({ row }) => scope === 'all' || row.kind === scope)
}

/** @param {string[]} keys @param {string | undefined} key @param {-1 | 1} direction */
export function moveSelection(keys, key, direction) {
  const index = key === undefined ? -1 : keys.indexOf(key)
  if (index === -1) return keys[0]
  return keys[Math.max(0, Math.min(keys.length - 1, index + direction))]
}

/** @param {string[]} keys @param {string | undefined} focusedKey @param {string | undefined} selectedKey */
export function focusTarget(keys, focusedKey, selectedKey) {
  if (focusedKey !== undefined && keys.includes(focusedKey)) return focusedKey
  if (selectedKey !== undefined && keys.includes(selectedKey)) return selectedKey
  return keys[0]
}

/** @param {string} key @param {string | undefined} selectedKey
 * @param {boolean} isTile @param {boolean} sending */
export function canOpenTaskDetail(key, selectedKey, isTile, sending) {
  return !sending || !isTile || key === selectedKey
}

/** @param {HTMLElement} tiles @returns {[string, HTMLElement][]} */
function tileHeadings(tiles) {
  const headings = /** @type {NodeListOf<HTMLElement>} */ (tiles.querySelectorAll('.tile-heading'))
  return Array.from(headings).flatMap((heading) => {
    const key = heading.querySelector('button[data-key]')?.getAttribute('data-key')
    return key == null ? [] : [[key, heading]]
  })
}

/** @param {HTMLElement} tiles */
export function rememberTileHeadingScroll(tiles) {
  return new Map(tileHeadings(tiles).map(([key, heading]) => [key, heading.scrollTop]))
}

/** @param {HTMLElement} tiles @param {ReadonlyMap<string, number>} positions */
export function restoreTileHeadingScroll(tiles, positions) {
  for (const [key, heading] of tileHeadings(tiles)) {
    const position = positions.get(key)
    if (position !== undefined) heading.scrollTop = position
  }
}

/**
 * @param {import('orca/frame').OrcaFrameApi} orca
 * @param {(snapshot: BoardSnapshot, refreshFeeds: boolean) => void} render
 * @param {(error: unknown) => void} reportError
 * @param {{setInterval(callback: () => void, delay: number): number, clearInterval(id: number): void}} clock
 * @param {(payload: import('orca/frame').FrameEvents['agent.status.changed']) => void} [onAgentStatus]
 * @param {(text: string) => void} [onDocument]
 * @param {{isHidden(): boolean, onShown(callback: () => void): void}} [page] While the board is out of sight the timed
 *   snapshots wait; the board reads each one it missed once when it is shown again.
 */
export function connectBoard(orca, render, reportError, clock, onAgentStatus, onDocument, page) {
  let closed = false
  let draining = false
  // Set once a fresh snapshot is drawn, so a late last snapshot never replaces it.
  let fresh = false
  // The conversations of a last snapshot just started loading; the first fresh one need not reload them.
  let feedsStarted = false
  /** @type {unknown} */
  let requestError
  /** @type {Set<SnapshotScope>} */
  const scopes = new Set()
  /** @type {Map<string, WorkspaceRefresh>} */
  const targets = new Map()

  async function drain() {
    if (draining || closed) return
    draining = true
    try {
      while (!closed && (scopes.size || targets.size)) {
        const scope = scopes.has('all') ? 'all' : targets.size ? null : scopes.has('slow') ? 'slow' : 'fast'
        try {
          /** @type {BoardSnapshot} */
          let snapshot
          if (scope) {
            if (scope === 'all') scopes.clear()
            else scopes.delete(scope)
            snapshot = await orca.plugin.request(SNAPSHOT, { scope }, REQUEST_OPTIONS)
          } else {
            const key = targets.keys().next().value
            if (key === undefined) break
            const target = targets.get(key)
            targets.delete(key)
            if (!target) continue
            snapshot = await orca.plugin.request(REFRESH_WORKSPACE, target, REQUEST_OPTIONS)
          }
          if (!closed) {
            requestError = undefined
            // Conversations follow Orca's reports of the agents (feeds.sync, refreshAgent, refreshLive); only a refresh
            // the person asks for, or the first fresh snapshot, reads them all again.
            const reload = scope === 'all' && !(feedsStarted && !fresh)
            fresh = true
            render(snapshot, reload)
          }
        } catch (error) {
          if (!closed) {
            requestError = error
            reportError(error)
          }
        }
      }
    } finally {
      draining = false
    }
  }

  /** @param {SnapshotScope} scope */
  function refresh(scope) {
    scopes.add(scope)
    return drain()
  }

  // Orca expects a custom editor to ask for its document. The board file may name the scope it shows.
  const documentSubscription = orca.document?.onDidChange((document) => {
    if (!closed) onDocument?.(document.content.kind === 'text' ? document.content.text : '')
  })
  const subscriptions = /** @type {const} */ (['agent.status.changed', 'workspace.created', 'workspace.removed'])
    .map((event) => orca.on(event, (payload) => {
      if (closed) return
      if (event === 'agent.status.changed' && 'paneKey' in payload) onAgentStatus?.(payload)
      const { workspaceId, workspaceListId } = payload
      const path = 'path' in payload ? payload.path : undefined
      const key = workspaceListId ?? workspaceId ?? path ?? ''
      const target = {
        ...targets.get(key),
        ...(workspaceId ? { workspaceId } : {}),
        ...(workspaceListId ? { workspaceListId } : {}),
        ...(path ? { path } : {})
      }
      if (event === 'workspace.removed') target.removed = true
      else if (event === 'workspace.created') delete target.removed
      targets.set(key, target)
      return drain()
    }))
  /** @type {Set<'fast' | 'slow'>} */
  const missed = new Set()
  /** @param {'fast' | 'slow'} scope */
  function timed(scope) {
    if (page?.isHidden()) missed.add(scope)
    else void refresh(scope)
  }
  page?.onShown(() => {
    if (closed) return
    for (const scope of missed) scopes.add(scope)
    missed.clear()
    void drain()
  })
  const fast = clock.setInterval(() => timed('fast'), FAST_MS)
  const slow = clock.setInterval(() => timed('slow'), SLOW_MS)
  // Draw what the worker last saw at once; the fresh snapshot follows and replaces it.
  void Promise.resolve(orca.plugin.request(LAST_SNAPSHOT, {}, REQUEST_OPTIONS)).then((snapshot) => {
    if (closed || fresh || !snapshot) return
    feedsStarted = true
    try {
      render(snapshot, false)
    } catch {
      // A snapshot left by an older board may not draw; the fresh one follows and replaces it.
    }
  }, () => {})
  void refresh('all')

  return {
    refresh: () => refresh('all'),
    currentError: () => requestError,
    dispose() {
      closed = true
      clock.clearInterval(fast)
      clock.clearInterval(slow)
      for (const subscription of subscriptions) subscription.dispose()
      documentSubscription?.dispose()
    }
  }
}

/** Makes `nodes` the children of `parent`, in order, moving only what is out of place: a child that stays where it is
 * is not taken out of the page, so it keeps its scroll position and the focus.
 * @param {Element} parent @param {readonly Element[]} nodes */
export function syncChildren(parent, nodes) {
  const wanted = new Set(nodes)
  for (const child of [...parent.children]) if (!wanted.has(child)) child.remove()
  nodes.forEach((node, index) => {
    const current = parent.children[index]
    if (current !== node) parent.insertBefore(node, current ?? null)
  })
}
