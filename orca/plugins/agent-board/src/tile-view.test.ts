// Tile DOM building with a stand-in document: text from agents and TAKT goes in as text, never HTML.
import { assert, test } from 'orca/testing'
import { chatBlocks, renderConversation, renderHistory, renderStepLog, selectedTargetLabel, shortTitle, targetLabels, tileName, toolSummary } from './tile-view.js'
import { sendAddress, targetKey, type Target } from './tiles.js'

class FakeText {
  constructor(public textContent: string) {}
}

class FakeElement {
  children: (FakeElement | FakeText)[] = []
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  className = ''
  hidden = false
  title = ''
  private text = ''
  classList = {
    add: (...names: string[]) => { this.className = [...new Set([...this.className.split(' ').filter(Boolean), ...names])].join(' ') },
    remove: (...names: string[]) => { this.className = this.className.split(' ').filter((name) => !names.includes(name)).join(' ') },
    toggle: (name: string, force?: boolean) => {
      const has = this.className.split(' ').includes(name)
      if (force ?? !has) this.classList.add(name)
      else this.classList.remove(name)
      return force ?? !has
    },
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
  setAttribute(name: string, value: string) { this.attributes.set(name, value) }
  append(...nodes: (FakeElement | FakeText | string)[]) {
    for (const node of nodes) this.children.push(typeof node === 'string' ? new FakeText(node) : node)
  }
  appendChild(node: FakeElement | FakeText) { this.children.push(node); return node }
  replaceChildren(...nodes: (FakeElement | FakeText | string)[]) { this.children = []; this.text = ''; this.append(...nodes) }
  addEventListener() {}
}

const fakeDocument = {
  createElement: (tag: string) => new FakeElement(tag.toUpperCase()),
  createTextNode: (text: string) => new FakeText(text),
  createDocumentFragment: () => new FakeElement('#fragment')
}

function elements(node: FakeElement | FakeText): FakeElement[] {
  return node instanceof FakeElement ? [node, ...node.children.flatMap(elements)] : []
}

test('puts each message in as text with who said it, so markup in a message stays visible text', () => {
  const markup = '<img src=x onerror="alert(1)"> & <b>bold</b>'
  const view = renderConversation(fakeDocument as unknown as Document, [
    { role: 'user', text: 'テストを先に直して' },
    { role: 'assistant', text: markup }
  ]) as unknown as FakeElement
  const text = view.textContent
  assert.ok(text.includes('あなた'))
  assert.ok(text.includes('エージェント'))
  assert.ok(text.includes('テストを先に直して'))
  assert.ok(text.includes(markup), 'the markup is shown character for character')
  assert.ok(text.indexOf('テストを先に直して') < text.indexOf(markup), 'oldest first')
  assert.ok(elements(view).every(({ tagName }) => tagName !== 'IMG' && tagName !== 'B'))
})

test('splits a conversation into what the user said, the agent\'s answers and its steps of work', () => {
  const messages = [
    { role: 'user' as const, text: 'テストを直して' },
    { role: 'assistant' as const, text: '', tools: ['Read'] },
    { role: 'assistant' as const, text: 'テストを流します', tools: ['Bash'] },
    { role: 'assistant' as const, text: '原因を見つけました' },
    { role: 'assistant' as const, text: '', tools: ['Edit', 'Bash'] },
    { role: 'assistant' as const, text: '直しました。全件通ります' },
    { role: 'user' as const, text: 'ありがとう' },
    { role: 'assistant' as const, text: 'どういたしまして' }
  ]
  assert.deepEqual(chatBlocks(messages, 'done'), [
    { kind: 'user', text: 'テストを直して' },
    { kind: 'progress', working: false, steps: [
      { text: '', tools: ['Read'] }, { text: 'テストを流します', tools: ['Bash'] },
      { text: '原因を見つけました', tools: [] }, { text: '', tools: ['Edit', 'Bash'] }
    ] },
    { kind: 'answer', text: '直しました。全件通ります' },
    { kind: 'user', text: 'ありがとう' },
    { kind: 'answer', text: 'どういたしまして' }
  ])
  // While the agent is working, its latest message is a step, not an answer yet.
  const working = chatBlocks(messages.slice(0, 4), 'working')
  assert.deepEqual(working.map(({ kind }) => kind), ['user', 'progress'])
  assert.equal(working[1].kind === 'progress' && working[1].working, true)
  // An unknown state treats the last message as finished, as the board did before.
  assert.deepEqual(chatBlocks(messages.slice(0, 4)).map(({ kind }) => kind), ['user', 'progress', 'answer'])
  assert.equal(toolSummary(['Bash', 'Read', 'Bash', 'Bash']), 'Bash ×3 · Read')
})

test('draws the user, the answer and the steps of work as different chat parts', () => {
  const view = renderConversation(fakeDocument as unknown as Document, [
    { role: 'user', text: '調べて' },
    { role: 'assistant', text: '見ています', tools: ['Grep'] },
    { role: 'assistant', text: '分かりました' }
  ], 'done') as unknown as FakeElement
  const classes = elements(view).map(({ className }) => className)
  assert.ok(classes.includes('chat-user') && classes.includes('chat-answer') && classes.includes('chat-progress'))
  assert.ok(view.textContent.includes('Grep'))
  assert.ok(view.textContent.includes('作業の途中'))
})

test('puts TAKT step names in as text in time order', () => {
  const view = renderStepLog(fakeDocument as unknown as Document, [
    { at: Date.UTC(2026, 0, 15, 10, 0), step: 'plan', kind: 'start', status: null },
    { at: Date.UTC(2026, 0, 15, 10, 5), step: '<i>plan</i>', kind: 'complete', status: 'done' }
  ]) as unknown as FakeElement
  const text = view.textContent
  assert.ok(text.includes('<i>plan</i>'))
  assert.ok(text.indexOf('plan') < text.indexOf('<i>plan</i>'))
  assert.ok(elements(view).every(({ tagName }) => tagName !== 'I'))
})

test('shows an unreadable terminal conversation within its history', () => {
  const view = renderHistory(fakeDocument as unknown as Document, { kind: 'unavailable', terminal: true })
  assert.equal(view.textContent, 'ターミナルのやり取りを取得できません')
})

test('a long conversation title becomes its first sentence of at most 20 characters, and a given name comes first', () => {
  assert.equal(shortTitle('ClimbInsight の続き。動画は develop で完成していて、残りは'), 'ClimbInsight の続き')
  assert.equal(shortTitle('\n  こちらではダッシュボード全体のレイアウトを考えたい。 今の'), 'こちらではダッシュボード全体のレイアウ…')
  assert.equal(Array.from(shortTitle('x'.repeat(50))).length, 20)
  assert.equal(shortTitle('今日のタスク整理'), '今日のタスク整理')
  assert.equal(shortTitle(null), '')
  const row = { key: 'pane-a', name: 'ClimbInsight の続き。動画は' }
  assert.equal(tileName(row, new Map()), 'ClimbInsight の続き')
  assert.equal(tileName(row, new Map([['pane-a', '動画']])), '動画')
  assert.equal(tileName({ key: 'pane-b', name: '' }), 'エージェント')
})

test('the recipient line names the tile, and the agent only when the tile has more than one', () => {
  const agent = (title: string) => ({ agent: 'claude', state: 'working' as const, title, updatedAt: null, message: null })
  const long = 'ClimbInsight の続き。動画は develop で完成していて、残りは'
  const one: Target = { kind: 'chat', paneKey: 'pane-a', orcaSessionId: 'sess-a', agent: agent(long) }
  const two: Target = { kind: 'chat', paneKey: 'pane-b', orcaSessionId: 'sess-b', agent: agent('レビュー役') }
  const row = { key: 'pane-a', name: long } as Parameters<typeof selectedTargetLabel>[0]['row']
  const single = { target: one, row, number: 1, targetError: null, candidates: [one] }
  assert.equal(selectedTargetLabel(single, targetLabels([one])), '送り先 ［1］ ClimbInsight の続き')
  assert.equal(selectedTargetLabel(single, targetLabels([one]), new Map([['pane-a', '動画']])), '送り先 ［1］ 動画')
  const label = selectedTargetLabel({ ...single, target: two, candidates: [one, two] }, targetLabels([one, two]))
  assert.equal(label, '送り先 ［1］ ClimbInsight の続き → claude · チャット · 作業中 · レビュー役')
  assert.ok(![...targetLabels([one]).values()][0].includes('動画は'), 'a target label shortens the title too')
})

test('labels equal-state chats by conversation name and adds identifiers for missing or duplicate names', () => {
  for (const [firstTitle, secondTitle] of [['First', 'Second'], ['Same', 'Same'], [null, null]] as const) {
    const targets: Target[] = [firstTitle, secondTitle].map((title, index) => ({
      kind: 'chat', paneKey: `pane-${index}`, orcaSessionId: `session-${index}`,
      agent: { agent: 'claude', state: 'working', title, updatedAt: null, message: null }
    }))
    const labels = targetLabels(targets)
    const first = labels.get(targetKey(targets[0])) ?? ''
    const second = labels.get(targetKey(targets[1])) ?? ''
    assert.notEqual(first, second)
    if (secondTitle) assert.ok(second.includes(secondTitle))
    if (!secondTitle || firstTitle === secondTitle) assert.ok(second.includes('session-1'))
    const chosen = targets.find((target) => labels.get(targetKey(target)) === second)
    assert.ok(chosen)
    assert.deepEqual(sendAddress(chosen), { kind: 'chat', paneKey: 'pane-1', orcaSessionId: 'session-1' })
  }
})

test('disambiguates a missing title, a title matching its identifier, and titles matching generated labels', () => {
  const targets: Target[] = [null, 'sess-a', 'sess-a · sess-b', 'sess-a · sess-b · 2'].map((title, index) => ({
    kind: 'chat', paneKey: `pane-${index}`, orcaSessionId: ['sess-a', 'sess-b', 'sess-c', 'sess-d'][index],
    agent: { agent: 'claude', state: 'working', title, updatedAt: null, message: null }
  }))
  const labels = [...targetLabels(targets).values()]
  assert.equal(new Set(labels).size, targets.length)
  assert.ok(labels[0].endsWith('sess-a'))
  assert.ok(labels[1].includes('sess-a · sess-b'))
  assert.ok(labels[2].endsWith('sess-a · sess-b'))
  assert.ok(labels[3].endsWith('sess-a · sess-b · 2'))
})
