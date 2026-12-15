// State marks: each agent state, drawer group and TAKT run gets a shape and a colour tone, shown with its word,
// and board.css holds the colours of every tone with readable contrast in the light and the dark palette.
// Pure functions, a stand-in document and the stylesheet read as text; no Orca.
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { describe, test } from 'orca/testing'
import { agentMark, GROUP_LABELS, groupMark, renderMark, runMark } from './marks.js'
import type { Agent, Group, TaktRun } from './protocol'
import { AGENT_LABELS, RUN_LABELS } from './tile-view.js'

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0)
const STATES: Agent['state'][] = ['working', 'permission', 'waiting', 'done', 'unknown']
const GROUPS: Group[] = ['attention', 'active', 'recent', 'idle']

function run(kind: string, extra: Partial<TaktRun> = {}): TaktRun {
  return {
    name: 'login-fix', kind, branch: 'takt/login-fix', worktreePath: null, prUrl: null, startedAt: NOW, completedAt: null,
    key: JSON.stringify(['/home/example/src/example-root/example-project', 'login-fix']), sessions: [], pr: null, ...extra
  }
}

describe('agentMark', () => {
  test('each agent state has its own shape and colour: blue dot, orange triangle and bubble, green check, grey dash', () => {
    assert.deepEqual(STATES.map((state) => [state, agentMark(state).shape, agentMark(state).tone]), [
      ['working', 'dot', 'working'],
      ['permission', 'triangle', 'attention'],
      ['waiting', 'bubble', 'attention'],
      ['done', 'check', 'done'],
      ['unknown', 'dash', 'unknown']
    ])
  })

  test('the two states that share the orange colour still differ in shape, so colour is never the only cue', () => {
    assert.equal(new Set(STATES.map((state) => agentMark(state).shape)).size, STATES.length)
  })

  test('a mark carries the word of the state', () => {
    for (const state of STATES) assert.equal(agentMark(state).label, AGENT_LABELS[state], state)
  })
})

describe('groupMark', () => {
  test('the drawer groups use the same pairs: orange triangle, blue dot, green check and grey dash', () => {
    assert.deepEqual(GROUPS.map((group) => [group, groupMark(group).shape, groupMark(group).tone]), [
      ['attention', 'triangle', 'attention'],
      ['active', 'dot', 'working'],
      ['recent', 'check', 'done'],
      ['idle', 'dash', 'unknown']
    ])
    for (const group of GROUPS) assert.equal(groupMark(group).label, GROUP_LABELS[group], group)
  })
})

describe('runMark', () => {
  test('a TAKT run shows as a purple bar unless it needs attention', () => {
    for (const kind of ['running', 'pending', 'completed', 'aborted']) {
      assert.deepEqual([runMark(run(kind)).shape, runMark(run(kind)).tone], ['bar', 'takt'], kind)
    }
  })

  test('a failed run, one over its limit, one whose PR failed to open and one whose PR checks failed need attention', () => {
    const failing = { branch: 'takt/login-fix', url: 'https://github.com/example/example-project/pull/7', state: 'open' as const,
      draft: false, checks: 'failure' as const, changesRequested: false, completedAt: null }
    for (const value of [run('failed'), run('exceeded'), run('pr_failed'), run('running', { pr: failing, prUrl: failing.url })]) {
      assert.deepEqual([runMark(value).shape, runMark(value).tone], ['triangle', 'attention'], value.kind)
    }
  })

  test('a run mark carries the word of the run state', () => {
    for (const kind of ['running', 'completed', 'failed']) assert.equal(runMark(run(kind)).label, RUN_LABELS[kind], kind)
  })
})

class FakeElement {
  children: FakeElement[] = []
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  className = ''
  hidden = false
  title = ''
  private text = ''
  classList = {
    add: (...names: string[]) => { this.className = [...new Set([...this.className.split(' ').filter(Boolean), ...names])].join(' ') },
    contains: (name: string) => this.className.split(' ').includes(name)
  }
  constructor(public tagName: string) {}
  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join('')
  }
  set textContent(value: string) {
    this.children = []
    this.text = value
  }
  set innerHTML(_value: string) { throw new Error('innerHTML must not be used') }
  set outerHTML(_value: string) { throw new Error('outerHTML must not be used') }
  insertAdjacentHTML() { throw new Error('insertAdjacentHTML must not be used') }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value)
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())] = value
  }
  getAttribute(name: string) {
    if (name.startsWith('data-')) return this.dataset[name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())] ?? null
    return this.attributes.get(name) ?? null
  }
  append(...nodes: (FakeElement | string)[]) {
    for (const node of nodes) {
      if (typeof node === 'string') this.text += node
      else this.children.push(node)
    }
  }
  appendChild(node: FakeElement) { this.children.push(node); return node }
  replaceChildren(...nodes: (FakeElement | string)[]) { this.children = []; this.text = ''; this.append(...nodes) }
}

const fakeDocument = {
  createElement: (tag: string) => new FakeElement(tag.toUpperCase()),
  createTextNode: (text: string) => {
    const node = new FakeElement('#text')
    node.textContent = text
    return node
  }
}

function elements(node: FakeElement): FakeElement[] {
  return [node, ...node.children.flatMap(elements)]
}

describe('renderMark', () => {
  test('draws the shape from the shape and tone it is given and writes the word as text next to it', () => {
    const mark = agentMark('permission')
    const node = renderMark(fakeDocument as unknown as Document, mark, { label: mark.label }) as unknown as FakeElement
    const shaped = elements(node).filter((item) => item.getAttribute('data-shape') !== null)
    assert.equal(shaped.length, 1, 'one element draws the shape')
    assert.equal(shaped[0].getAttribute('data-shape'), 'triangle')
    assert.equal(shaped[0].getAttribute('data-tone') ?? node.getAttribute('data-tone'), 'attention')
    assert.ok(node.textContent.includes(AGENT_LABELS.permission), node.textContent)
  })

  test('a group heading word with its count stays plain text, without pictures or emoji', () => {
    const node = renderMark(fakeDocument as unknown as Document, groupMark('attention'), { label: `${GROUP_LABELS.attention} 3` }) as unknown as FakeElement
    assert.ok(node.textContent.includes(`${GROUP_LABELS.attention} 3`), node.textContent)
    assert.ok(elements(node).every(({ tagName }) => tagName !== 'IMG'))
    assert.doesNotMatch(node.textContent, /[⚠▶✓\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u)
  })
})

// The colours live in CSS variables of :root, written as a hex value, light-dark(light hex, dark hex), or var(--other).
const css = readFileSync(new URL('./board.css', import.meta.url), 'utf8')
const rootBlock = /:root\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
const declarations = new Map([...rootBlock.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]))

function colour(name: string, mode: 'light' | 'dark', seen: string[] = []): string {
  const value = declarations.get(name)
  assert.ok(value !== undefined, `board.css :root has no ${name}`)
  assert.ok(!seen.includes(name), `${name} refers to itself`)
  const reference = /^var\(\s*(--[\w-]+)\s*\)$/.exec(value)
  if (reference) return colour(reference[1], mode, [...seen, name])
  const pair = /^light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\)$/.exec(value)
  if (pair) return (mode === 'light' ? pair[1] : pair[2]).toUpperCase()
  assert.match(value, /^#[0-9a-fA-F]{6}$/, `${name} should be a hex colour, light-dark() of two, or var(): ${value}`)
  return value.toUpperCase()
}

function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16) / 255)
    .map((value) => value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a: string, b: string) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (light + 0.05) / (dark + 0.05)
}

const TONES = [...new Set([
  ...STATES.map((state) => agentMark(state).tone), ...GROUPS.map((group) => groupMark(group).tone),
  runMark(run('running')).tone, runMark(run('failed')).tone
])]

describe('the palette in board.css', () => {
  test('the light palette has the ground, surface, text and muted text colours of the design', () => {
    assert.deepEqual(['--bg', '--surface', '--text', '--text-muted'].map((name) => colour(name, 'light')),
      ['#F4F6FA', '#FFFFFF', '#1B2230', '#5B6678'])
  })

  test('the dark palette puts light text on a dark surface', () => {
    for (const name of ['--bg', '--surface']) {
      assert.ok(luminance(colour('--text', 'dark')) > luminance(colour(name, 'dark')), `dark ${name}`)
      assert.notEqual(colour(name, 'dark'), colour(name, 'light'), name)
    }
  })

  test('every tone the marks use has a shape colour, a word colour and a tinted background', () => {
    assert.deepEqual([...TONES].sort(), ['attention', 'done', 'takt', 'unknown', 'working'])
    for (const tone of TONES) {
      for (const suffix of ['', '-text', '-bg']) colour(`--tone-${tone}${suffix}`, 'light')
    }
  })

  for (const mode of ['light', 'dark'] as const) {
    test(`body text and state words reach 4.5:1 against what they sit on in the ${mode} palette`, () => {
      const pairs: [string, string][] = [
        ['--text', '--surface'], ['--text', '--bg'], ['--text-muted', '--surface'], ['--text-muted', '--bg'],
        ...TONES.flatMap((tone): [string, string][] =>
          [[`--tone-${tone}-text`, `--tone-${tone}-bg`], [`--tone-${tone}-text`, '--surface']])
      ]
      for (const [text, ground] of pairs) {
        const ratio = contrast(colour(text, mode), colour(ground, mode))
        assert.ok(ratio >= 4.5, `${mode} ${text} on ${ground}: ${ratio.toFixed(2)}`)
      }
    })
  }

  test('the appearance setting picks the light palette, the dark one, or follows the app', () => {
    assert.match(rootBlock, /color-scheme\s*:\s*light\s+dark\s*;/)
    assert.match(css, /:root\[data-appearance="light"\]\s*\{[^}]*color-scheme\s*:\s*light\s*;/)
    assert.match(css, /:root\[data-appearance="dark"\]\s*\{[^}]*color-scheme\s*:\s*dark\s*;/)
  })

  test('board.css draws every shape and colours every tone the marks hand out', () => {
    const shapes = new Set([
      ...STATES.map((state) => agentMark(state).shape), ...GROUPS.map((group) => groupMark(group).shape),
      runMark(run('running')).shape, runMark(run('failed')).shape
    ])
    for (const shape of shapes) assert.match(css, new RegExp(`\\[data-shape="${shape}"\\]`), shape)
    for (const tone of TONES) assert.match(css, new RegExp(`\\[data-tone="${tone}"\\]`), tone)
  })
})
