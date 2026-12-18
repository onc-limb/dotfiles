// The board page as shipped: what the header holds, the menu button and the drawer it opens, the message field,
// and how the drawer and its count change in the same frame as snapshots are refreshed.
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'orca/testing'
import { modelFixture } from './test-data/model-fixture'
import type { Agent, BoardSnapshot, Root } from './protocol'
import { LAST_SNAPSHOT, SNAPSHOT } from './requests.js'

const { buildTasks, groupAndSort } = modelFixture('board-markup')

const read = (name: string) => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8')
const html = read('board.html')
const css = read('board.css')
const script = read('board.js')

/** The markup between an opening tag that matches and its closing tag (no nesting of the same tag). */
function section(source: string, opening: RegExp, tag: string) {
  const start = source.search(opening)
  assert.ok(start >= 0, `no ${opening}`)
  const end = source.indexOf(`</${tag}>`, start)
  assert.ok(end > start, `no </${tag}> after ${opening}`)
  return source.slice(start, end)
}

const ids = (markup: string) => [...markup.matchAll(/\sid="([^"]+)"/g)].map(([, id]) => id)
const openingTag = (markup: string, id: string) => new RegExp(`<[a-z]+[^>]*\\sid="${id}"[^>]*>`).exec(markup)?.[0] ?? ''

test('the header holds only the scope switch, the update time, the refresh button and the menu button', () => {
  const header = section(html, /<header[\s>]/, 'header')
  assert.deepEqual([...header.matchAll(/data-scope="([^"]+)"/g)].map(([, scope]) => scope), ['all', 'work', 'private'])
  assert.deepEqual(ids(header).filter((id) => id !== 'menu-attention'), ['updated', 'refresh', 'menu'])
  for (const removed of ['board-scope', 'parallel', 'attention', 'quota']) assert.ok(!ids(html).includes(removed), removed)
})

test('the refresh button has an icon drawn in the page and the word 更新', () => {
  const refresh = section(html, /<button[^>]*\sid="refresh"/, 'button')
  assert.match(refresh, /<svg[\s>]/)
  assert.match(refresh, /更新/)
})

test('the menu button shows ≡ and タスク, the attention count, the Ctrl+Shift+B key and controls the drawer', () => {
  const menu = section(html, /<button[^>]*\sid="menu"/, 'button')
  const tag = openingTag(html, 'menu')
  assert.match(tag, /aria-controls="drawer"/)
  assert.match(tag, /aria-expanded="false"/)
  assert.match(menu, /≡/)
  assert.match(menu, /タスク/)
  assert.match(menu, /⌃⇧B/)
  assert.match(openingTag(menu, 'menu-attention'), /\shidden[\s>]/, 'the count starts hidden: nothing needs attention yet')
})

test('the errors of the sources stay under the header', () => {
  assert.ok(ids(html).includes('errors'))
  assert.ok(html.indexOf('id="errors"') > html.indexOf('</header>'))
})

test('the drawer sits in the main area over the tiles, starts closed and is not a modal dialog', () => {
  const main = section(html, /<main[\s>]/, 'main')
  const drawerTag = openingTag(main, 'drawer')
  assert.match(drawerTag, /^<aside[\s>]/)
  assert.match(drawerTag, /\shidden[\s>]/)
  for (const id of ['drawer-close', 'cleanup-only', 'tasks']) assert.ok(ids(section(main, /<aside[^>]*\sid="drawer"/, 'aside')).includes(id), id)
  assert.doesNotMatch(html, /<dialog[\s>]|aria-modal|\sinert[\s>=]/)
  assert.ok(!ids(html).includes('band') && !ids(html).includes('band-title'), 'the band under the tiles is gone')
})

test('the message field names every board key in its placeholder', () => {
  assert.match(openingTag(html, 'message'),
    /\splaceholder="指示（⌘Enter で送信・⌃⇧1〜7 \/ ⌃⇧H\/L でタイル・⌃⇧J\/K でスクロール・⌃⇧M でここへ・⌥↑↓ で送り先・⌃⇧B でタスクの一覧）"/)
})

test('every element the board script requires is in the page, so the board starts', () => {
  const required = [...script.matchAll(/required\('([^']+)'\)/g)].map(([, id]) => id)
  assert.ok(required.length > 0)
  for (const id of required) assert.ok(ids(html).includes(id), `board.js requires #${id}`)
})

test('the page loads only its own stylesheet and script, and no image, font or remote file', () => {
  assert.deepEqual([...html.matchAll(/<link[^>]*href="([^"]+)"/g)].map(([, href]) => href), ['./board.css'])
  assert.deepEqual([...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map(([, src]) => src), ['./board.js'])
  assert.doesNotMatch(html, /<img[\s>]|\s(?:src|href)="(?:https?:)?\/\//)
  assert.doesNotMatch(css, /url\(|@import|@font-face/)
})

test('a narrow view below about 900px has its own layout', () => {
  assert.match(css, /@media[^{]*max-width\s*:\s*(?:899|900)px/)
})

class FrameElement extends EventTarget {
  children: FrameElement[] = []
  parentElement: FrameElement | null = null
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  className = ''
  hidden = false
  textContent = ''
  scrollRequests: ScrollIntoViewOptions[] = []
  style = { setProperty: (name: string, value: string) => this.attributes.set(name, value) }
  classList = {
    add: (name: string) => this.classList.toggle(name, true),
    contains: (name: string) => this.className.split(' ').includes(name),
    toggle: (name: string, present: boolean) => {
      const names = new Set(this.className.split(' ').filter(Boolean))
      if (present) names.add(name)
      else names.delete(name)
      this.className = [...names].join(' ')
    }
  }

  constructor(readonly tagName: string) { super() }

  append(...nodes: FrameElement[]) {
    for (const node of nodes) {
      node.parentElement = this
      this.children.push(node)
    }
  }

  replaceChildren(...nodes: FrameElement[]) {
    for (const child of this.children) child.parentElement = null
    this.children = []
    this.append(...nodes)
  }

  insertBefore(node: FrameElement, before: FrameElement | null) {
    node.remove()
    const index = before ? this.children.indexOf(before) : -1
    node.parentElement = this
    this.children.splice(index < 0 ? this.children.length : index, 0, node)
    return node
  }

  remove() {
    if (!this.parentElement) return
    this.parentElement.children = this.parentElement.children.filter((child) => child !== this)
    this.parentElement = null
  }

  setAttribute(name: string, value: string) { this.attributes.set(name, value) }
  getAttribute(name: string) { return this.attributes.get(name) ?? null }
  contains(node: FrameElement | null): boolean {
    return this === node || this.children.some((child) => child.contains(node))
  }
  matches(selector: string): boolean {
    const [tag, data] = selector.split('[data-')
    if (tag.startsWith('.')) return this.classList.contains(tag.slice(1))
    return this.tagName === tag.toUpperCase() && (!data || data.slice(0, -1) in this.dataset)
  }
  closest(selector: string): FrameElement | null {
    return selector.split(',').some((part) => this.matches(part.trim())) ? this : this.parentElement?.closest(selector) ?? null
  }
  querySelectorAll(selector: string): FrameElement[] {
    return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)])
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null }
  get isHidden(): boolean { return this.hidden || (this.parentElement?.isHidden ?? false) }
  focus() {
    if (!this.isHidden) Object.defineProperty(document, 'activeElement', { configurable: true, value: this })
  }
  scrollIntoView(options: ScrollIntoViewOptions) { this.scrollRequests.push(options) }
}

class FrameButton extends FrameElement {}

function createFrameElement(tagName: string) {
  return tagName === 'BUTTON' ? new FrameButton(tagName) : new FrameElement(tagName)
}

function boardSnapshot(waiting: boolean, appearance: BoardSnapshot['appearance']): BoardSnapshot {
  const path = '/home/example/src/example-root'
  const roots: Root[] = [{ name: 'Example', kind: 'private', path }]
  const now = Date.UTC(2026, 0, 15)
  const agent = (state: Agent['state'], paneKey: string): Agent =>
    ({ agent: 'claude', title: paneKey, state, message: null, updatedAt: now, paneKey })
  const worktrees = [
    { path, agents: [agent('waiting', 'main-agent')] },
    { path: `${path}/task`, agents: [agent(waiting ? 'waiting' : 'working', 'child-agent')] }
  ].map((tree) => ({ ...tree, repo: 'example-project', branch: null, displayName: 'Example task', kind: 'git' as const, lastActivityAt: now }))
  const rows = buildTasks({ roots, worktrees, workspaces: [], sessions: [], goals: [], taktProjects: [] })
  return { ...groupAndSort(rows, now, 7), roots, appearance, updatedAt: now, errors: [] }
}

test('the same frame keeps the drawer open across refreshes, updates its badge, and closes detail before the drawer', async () => {
  const nodes = new Map(ids(html).map((id) => {
    const tag = openingTag(html, id)
    const element = createFrameElement(/^<([a-z]+)/.exec(tag)![1].toUpperCase())
    element.hidden = /\shidden[\s>]/.test(tag)
    const expanded = /aria-expanded="([^"]+)"/.exec(tag)
    if (expanded) element.setAttribute('aria-expanded', expanded[1])
    return [id, element]
  }))
  const node = (id: string) => {
    const found = nodes.get(id)
    assert.ok(found, id)
    return found
  }
  const drawer = node('drawer')
  const menu = node('menu')
  const badge = node('menu-attention')
  const field = node('message')
  const tasks = node('tasks')
  const tiles = node('tiles')
  const detail = node('detail')
  const back = node('back')
  node('board').append(tiles)
  detail.append(back, node('detail-content'), node('detail-history'))
  drawer.append(node('drawer-close'), tasks)

  const scopes = [...html.matchAll(/data-scope="([^"]+)"/g)].map(([, value]) => {
    const button = new FrameButton('BUTTON')
    button.setAttribute('data-scope', value)
    return button
  })
  const root = new FrameElement('HTML')
  const frame = Object.assign(new EventTarget(), { setInterval: () => 0, clearInterval: () => {} })
  const keydown = (target: FrameElement, keys: KeyboardEventInit) => {
    const event = Object.assign(new Event('keydown', { cancelable: true }), keys)
    Object.defineProperty(event, 'target', { value: target })
    frame.dispatchEvent(event)
    return event
  }
  const escape = () => keydown(back, { key: 'Escape' })
  const drawerKey = { key: 'x', code: 'KeyB', ctrlKey: true, shiftKey: true }
  const findTask = () => {
    const task = tasks.querySelectorAll('button[data-key]').find((row) => row.dataset.key.endsWith('/task'))
    assert.ok(task)
    return task
  }
  const mainTileButton = () => {
    const button = tiles.children[0].querySelector('.tile-select')
    assert.ok(button)
    return button
  }
  let snapshot = boardSnapshot(true, 'light')
  const globals = {
    window: frame, HTMLElement: FrameElement, HTMLButtonElement: FrameButton,
    document: {
      documentElement: root, activeElement: null, getElementById: (id: string) => nodes.get(id) ?? null,
      createElement: (tag: string) => createFrameElement(tag.toUpperCase()), querySelectorAll: () => scopes,
      querySelector: () => new FrameElement('FIELDSET'), hidden: false, addEventListener: () => {}
    },
    orca: {
      on: () => ({ dispose() {} }),
      plugin: { async request(method: string) {
        if (method === LAST_SNAPSHOT) return null
        assert.equal(method, SNAPSHOT)
        return snapshot
      } }
    }
  }
  const saved = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  try {
    await import('./board.js')
    await setImmediate()
    assert.equal(scopes[0].getAttribute('aria-pressed'), 'true')
    // Only the one root agent takes room: no empty slots are drawn.
    assert.equal(tiles.children.length, 1)
    assert.equal(tiles.children[0].textContent?.includes('メイン'), false, 'tile 1 is a tile like any other')
    assert.equal(badge.textContent, '1', 'a waiting tile must not add to the drawer count')
    assert.equal(badge.hidden, false)
    assert.equal(drawer.hidden, true)

    // A refresh that brings nothing new keeps the tile and its heading in the page, so nothing in them moves.
    const drawnTile = tiles.children[0]
    const drawnHeading = drawnTile.children[0]
    node('refresh').dispatchEvent(new Event('click'))
    await setImmediate()
    assert.equal(tiles.children[0], drawnTile)
    assert.equal(drawnTile.children[0], drawnHeading)

    field.focus()
    const shortcut = keydown(field, drawerKey)
    assert.equal(shortcut.defaultPrevented, true)
    assert.equal(drawer.hidden, false)
    assert.equal(menu.getAttribute('aria-expanded'), 'true')
    assert.equal(document.activeElement, field)

    snapshot = boardSnapshot(false, 'dark')
    node('refresh').dispatchEvent(new Event('click'))
    await setImmediate()
    assert.equal(root.dataset.appearance, 'dark')
    assert.equal(badge.hidden, true)
    assert.equal(drawer.hidden, false)
    assert.equal(menu.getAttribute('aria-expanded'), 'true')

    const task = findTask()
    const first = tasks.querySelector('button[data-key]')
    assert.ok(first)
    first.focus()
    const down = new Event('keydown', { cancelable: true })
    Object.defineProperty(down, 'target', { value: first })
    Object.assign(down, { key: 'ArrowDown' })
    tasks.dispatchEvent(down)
    assert.equal(down.defaultPrevented, true)
    assert.equal(document.activeElement, task)
    task.dispatchEvent(new Event('click'))
    assert.equal(detail.hidden, false)
    assert.equal(drawer.hidden, true)
    assert.equal(menu.getAttribute('aria-expanded'), 'false')
    assert.equal(document.activeElement, back)
    findTask().focus()
    assert.equal(document.activeElement, back, 'a task inside the hidden drawer cannot take focus')

    node('refresh').dispatchEvent(new Event('click'))
    await setImmediate()
    assert.equal(detail.hidden, false)
    assert.equal(drawer.hidden, true)
    assert.equal(menu.getAttribute('aria-expanded'), 'false')

    escape()
    assert.equal(detail.hidden, true)
    assert.equal(drawer.hidden, false)
    assert.equal(menu.getAttribute('aria-expanded'), 'true')
    assert.equal(document.activeElement, findTask())
    escape()
    assert.equal(drawer.hidden, true)
    assert.equal(menu.getAttribute('aria-expanded'), 'false')
    menu.dispatchEvent(new Event('click'))
    assert.equal(drawer.hidden, false)
    node('drawer-close').dispatchEvent(new Event('click'))
    assert.equal(drawer.hidden, true)

    menu.dispatchEvent(new Event('click'))
    assert.equal(document.activeElement, tasks.querySelectorAll('button[data-key]')[0], 'opening from the menu button moves focus to the first row')
    findTask().dispatchEvent(new Event('click'))
    keydown(back, drawerKey)
    assert.equal(detail.hidden, true, 'Ctrl+Shift+B in a detail closes the detail to show the drawer')
    assert.equal(drawer.hidden, false)
    assert.equal(menu.getAttribute('aria-expanded'), 'true')
    findTask().dispatchEvent(new Event('click'))
    assert.equal(detail.hidden, false)
    field.focus()
    keydown(field, drawerKey)
    assert.equal(detail.hidden, true)
    assert.equal(drawer.hidden, false)
    assert.equal(document.activeElement, field, 'Ctrl+Shift+B typed in the message field keeps the field focused')
    findTask().dispatchEvent(new Event('click'))
    assert.equal(detail.hidden, false)
    menu.dispatchEvent(new Event('click'))
    assert.equal(detail.hidden, true, 'the menu button in a detail also closes the detail to show the drawer')
    assert.equal(drawer.hidden, false)
    escape()
    assert.equal(drawer.hidden, true)
    assert.equal(document.activeElement, menu)

    const tile = tiles.children[0]
    const select = mainTileButton()
    const nearest = { block: 'nearest', inline: 'nearest' }
    assert.equal(select.textContent, 'main-agent')
    assert.equal(select.getAttribute('aria-label'), '1 main-agent')
    assert.equal(tile.querySelector('kbd')?.textContent, '⌃⇧1')
    tile.dispatchEvent(new Event('click'))
    assert.deepEqual(tile.scrollRequests, [])
    field.focus()
    const tileShortcut = { key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true }
    keydown(field, tileShortcut)
    assert.deepEqual(tile.scrollRequests, [nearest])
    assert.equal(tile.dataset.selected, 'true')
    assert.equal(document.activeElement, field)

    menu.focus()
    keydown(menu, { key: '1', code: 'Digit1' })
    assert.deepEqual(tile.scrollRequests, [nearest, nearest])
    assert.equal(document.activeElement, select)
    keydown(select, { key: '2', code: 'Digit2' })
    assert.deepEqual(tile.scrollRequests, [nearest, nearest])
    assert.equal(tiles.children.length, 1, 'there is no tile 2 to choose')
    assert.equal(document.activeElement, select)
    menu.focus()
    keydown(menu, tileShortcut)
    assert.deepEqual(tile.scrollRequests, [nearest, nearest, nearest])
    assert.equal(document.activeElement, select)

    // Enter on a tile shows it alone across the board, laid out as in the row; the drawer stays as it was.
    menu.dispatchEvent(new Event('click'))
    assert.equal(drawer.hidden, false)
    select.focus()
    keydown(select, { key: 'Enter' })
    assert.equal(detail.hidden, true, 'a tile does not open the split detail')
    assert.equal(tiles.dataset.zoomed, 'true')
    assert.equal(tiles.children[0].dataset.zoomed, 'true')
    assert.equal(document.activeElement, mainTileButton())
    // Esc closes the drawer first, then brings back the row.
    escape()
    assert.equal(drawer.hidden, true)
    assert.equal(tiles.dataset.zoomed, 'true')
    escape()
    assert.equal(tiles.dataset.zoomed, 'false')
    assert.equal(tiles.children[0].dataset.zoomed, 'false')
    assert.equal(document.activeElement, mainTileButton())

    // A double click shows the tile alone too, and Enter brings back the row.
    tiles.children[0].dispatchEvent(new Event('dblclick'))
    assert.equal(tiles.dataset.zoomed, 'true')
    assert.equal(detail.hidden, true)
    keydown(mainTileButton(), { key: 'Enter' })
    assert.equal(tiles.dataset.zoomed, 'false')
    assert.equal(document.activeElement, mainTileButton())
  } finally {
    frame.dispatchEvent(new Event('pagehide'))
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})
