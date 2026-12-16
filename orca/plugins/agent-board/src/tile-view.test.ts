// Tile DOM building with a stand-in document: text from agents and TAKT goes in as text, never HTML.
import { assert, test } from 'orca/testing'
import { PENDING_SEND_MS, SHOWN_STEPS, activityLines, chatBlocks, renderActivity, renderPendingSends, sentCount, stillPending, newestMessageKey, progressFold, progressSummary, renderDialog, renderConversation, renderHistory, renderStepLog, selectedTargetLabel, shortTitle, targetLabels, thinkingLabel, tileName, toolSummary } from './tile-view.js'
import { sendAddress, targetKey, type Target } from './tiles.js'
import { renderMarkdown } from './markdown.js'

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
  assert.ok(!text.includes('あなた'), 'the user\'s own bubble carries no name')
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
      { text: '', tools: ['Read'], actions: [] }, { text: 'テストを流します', tools: ['Bash'], actions: [] },
      { text: '原因を見つけました', tools: [], actions: [] }, { text: '', tools: ['Edit', 'Bash'], actions: [] }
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

const md = (text: string) => renderMarkdown(fakeDocument as unknown as Document, text) as unknown as FakeElement
const tags = (node: FakeElement) => elements(node).slice(1).map(({ tagName }) => tagName)

test('reads Markdown in an answer into elements: emphasis, code, headings, lists, quotes, code blocks and tables', () => {
  const inline = md('これは **太字** と *斜体* と `code` と [リンク](https://example.invalid/a) です')
  assert.deepEqual(tags(inline), ['P', 'STRONG', 'EM', 'CODE', 'SPAN'])
  assert.equal(inline.textContent, 'これは 太字 と 斜体 と code と リンク です')
  assert.equal(elements(inline).find(({ className }) => className === 'md-link')?.title, 'https://example.invalid/a')

  assert.deepEqual(tags(md('## 結果\n\n- 一つ目\n  - 入れ子\n- 二つ目\n\n1. 手順\n2. 次')),
    ['H5', 'UL', 'LI', 'UL', 'LI', 'LI', 'OL', 'LI', 'LI'])
  const fenced = md('```ts\nconst a = 1 < 2\n**not bold**\n```')
  assert.deepEqual(tags(fenced), ['PRE', 'CODE'])
  assert.equal(fenced.textContent, 'const a = 1 < 2\n**not bold**', 'a code block keeps its text as is')
  assert.deepEqual(tags(md('> 引用の **中**')), ['BLOCKQUOTE', 'P', 'STRONG'])

  const table = md('| 名前 | 件数 |\n|---|---:|\n| テスト | **374** |\n| 失敗 | 0 |')
  assert.deepEqual(tags(table).filter((tag) => tag === 'TH' || tag === 'TD').length, 6)
  assert.equal(elements(table).filter(({ tagName }) => tagName === 'TD')[1].dataset.align, 'end')
  assert.equal(table.textContent, '名前件数テスト374失敗0')

  assert.deepEqual(tags(md('- [x] 済み\n- [ ] まだ')), ['UL', 'LI', 'LI'])
  assert.deepEqual(tags(md('一行目\n二行目')), ['P', 'BR'], 'a line break inside a paragraph stays')
  assert.deepEqual(tags(md('2 * 3 * 4 と a_b_c はそのまま')), ['P'])
})

test('Markdown never turns markup into HTML', () => {
  const markup = '<img src=x onerror="alert(1)"> **<b>x</b>** `<script>`'
  const view = md(markup)
  assert.ok(elements(view).every(({ tagName }) => !['IMG', 'B', 'SCRIPT'].includes(tagName)))
  assert.equal(view.textContent, '<img src=x onerror="alert(1)"> <b>x</b> <script>')
})

test('a working conversation ends with the thinking mark, and a finished one does not', () => {
  const messages = [{ role: 'user' as const, text: '調べて' }, { role: 'assistant' as const, text: '', tools: ['Read'] }]
  const working = renderConversation(fakeDocument as unknown as Document, messages, 'working') as unknown as FakeElement
  const last = working.children.at(-1) as FakeElement
  assert.equal(last.className, 'chat-thinking')
  assert.ok(last.textContent.includes('考え中'))
  const permission = renderConversation(fakeDocument as unknown as Document, messages, 'working', false) as unknown as FakeElement
  assert.ok(!elements(permission).some(({ className }) => className === 'chat-thinking'), 'an open turn waiting for permission is not thinking')
  const done = renderConversation(fakeDocument as unknown as Document, [...messages, { role: 'assistant', text: '**済み**' }], 'done') as unknown as FakeElement
  assert.ok(!elements(done).some(({ className }) => className === 'chat-thinking'))
  assert.ok(elements(done).some(({ tagName }) => tagName === 'STRONG'), 'the answer is read as Markdown')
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
  assert.equal(shortTitle('ログイン画面の修正。原因はセッションの期限で、残りは確認だけ'), 'ログイン画面の修正')
  assert.equal(shortTitle('\n  こちらでは設定画面の項目の並びと説明の文言を見直したい。 今の'), 'こちらでは設定画面の項目の並びと説明の…')
  assert.equal(Array.from(shortTitle('x'.repeat(50))).length, 20)
  assert.equal(shortTitle('今日のタスク整理'), '今日のタスク整理')
  assert.equal(shortTitle(null), '')
  const row = { key: 'pane-a', name: 'ログイン画面の修正。原因は' }
  assert.equal(tileName(row, new Map()), 'ログイン画面の修正')
  assert.equal(tileName(row, new Map([['pane-a', '認証']])), '認証')
  assert.equal(tileName({ key: 'pane-b', name: '' }), 'エージェント')
})

test('the recipient line names the tile, and the agent only when the tile has more than one', () => {
  const agent = (title: string) => ({ agent: 'claude', state: 'working' as const, title, updatedAt: null, message: null })
  const long = 'ログイン画面の修正。原因はセッションの期限で、残りは確認だけ'
  const one: Target = { kind: 'chat', paneKey: 'pane-a', orcaSessionId: 'sess-a', agent: agent(long) }
  const two: Target = { kind: 'chat', paneKey: 'pane-b', orcaSessionId: 'sess-b', agent: agent('レビュー役') }
  const row = { key: 'pane-a', name: long } as Parameters<typeof selectedTargetLabel>[0]['row']
  const single = { target: one, row, number: 1, targetError: null, candidates: [one] }
  assert.equal(selectedTargetLabel(single, targetLabels([one])), '送り先 ［1］ ログイン画面の修正')
  assert.equal(selectedTargetLabel(single, targetLabels([one]), new Map([['pane-a', '認証']])), '送り先 ［1］ 認証')
  const label = selectedTargetLabel({ ...single, target: two, candidates: [one, two] }, targetLabels([one, two]))
  assert.equal(label, '送り先 ［1］ ログイン画面の修正 → claude · チャット · 作業中 · レビュー役')
  assert.ok(![...targetLabels([one]).values()][0].includes('原因は'), 'a target label shortens the title too')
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

test('lists each tool of a transcript with what it worked on and its result, as Claude Code does', () => {
  const since = Date.UTC(2026, 0, 15, 10, 0, 0)
  const view = renderConversation(fakeDocument as unknown as Document, [
    { role: 'user', text: 'テストを直して', at: since },
    { role: 'assistant', text: '先にテストを流します', tools: ['Bash', 'Read'], steps: [
      { name: 'Bash', detail: 'npm test', result: '2 failed', done: true, failed: true },
      { name: 'Read', detail: 'src/session.ts', result: '120 行', done: true }
    ] },
    { role: 'assistant', text: '', tools: ['Edit'], steps: [{ name: 'Edit', detail: 'src/session.ts', result: null }] }
  ], 'working', true) as unknown as FakeElement
  const steps = elements(view).filter(({ className }) => className === 'chat-step')
  assert.deepEqual(steps.map((step) => step.dataset.status), ['failed', 'done', 'running'])
  assert.equal(steps[0].textContent, '⏺Bash(npm test)⎿ 2 failed')
  assert.ok(!elements(view).some(({ className }) => className === 'chat-tools'), 'no tool counts beside the full steps')
  assert.ok(elements(view).some(({ className, textContent }) => className === 'chat-note' && textContent === '先にテストを流します'))
  const label = elements(view).find(({ className }) => className === 'chat-thinking-label')
  assert.equal(label?.dataset.since, String(since))
  const finished = renderConversation(fakeDocument as unknown as Document, [
    { role: 'user', text: 'テストを直して' },
    { role: 'assistant', text: '', tools: ['Edit'], steps: [{ name: 'Edit', detail: 'a.ts', result: null }] }
  ], 'done') as unknown as FakeElement
  assert.equal(elements(finished).find(({ className }) => className === 'chat-step')?.dataset.status, 'done')
})

test('a long run of work shows its newest steps and counts the rest', () => {
  const steps = Array.from({ length: SHOWN_STEPS + 3 }, (_, index) => ({ name: 'Bash', detail: `step ${index}`, result: null, done: true }))
  const view = renderConversation(fakeDocument as unknown as Document, [
    { role: 'user', text: '全部流して' }, { role: 'assistant', text: '', tools: steps.map(({ name }) => name), steps }
  ], 'working') as unknown as FakeElement
  assert.equal(elements(view).filter(({ className }) => className === 'chat-step').length, SHOWN_STEPS)
  assert.equal(elements(view).find(({ className }) => className === 'chat-steps-more')?.textContent, 'ほか 3 件の作業')
})

test('counts the time of a turn as Claude Code does', () => {
  const start = Date.UTC(2026, 0, 15)
  assert.equal(thinkingLabel(undefined, start), '考え中…')
  assert.equal(thinkingLabel(start, start + 12_400), '考え中… (12s)')
  assert.equal(thinkingLabel(start, start + 185_000), '考え中… (3m 5s)')
  assert.equal(thinkingLabel(start, start + 3_725_000), '考え中… (1h 2m)')
  assert.equal(thinkingLabel(start, start - 5_000), '考え中… (0s)')
})

test('folded progress says how many lines and how many in each state', () => {
  assert.equal(progressSummary([{ state: 'working' }], [{ kind: 'running' }, { kind: 'failed' }, { kind: 'running' }]),
    '進捗 4 件 · 作業中 1 · 実行中 2 · 失敗 1')
  assert.equal(progressSummary([], [{ kind: 'unheard-of' }]), '進捗 1 件 · unheard-of 1')
})

test('shows a dialog with a button per choice, 次へ for a multi-select, and hands the clicked answer back', () => {
  const answers: unknown[] = []
  const dialog = { id: 'd1', kind: 'question' as const, title: null, prompt: '好きな曜日は？', body: [],
    options: [{ number: 1, label: '土曜', description: '週末の初日', checked: true }, { number: 2, label: '日曜', description: null, checked: false }],
    multi: true, tabs: [{ label: '曜日', done: false }, { label: 'Submit', done: false }], canMove: true }
  const view = renderDialog(fakeDocument as unknown as Document, dialog, { busy: false, message: null, onAnswer: (answer) => answers.push(answer) }) as unknown as FakeElement
  const buttons = elements(view).filter(({ tagName }) => tagName === 'BUTTON')
  assert.deepEqual(buttons.map(({ textContent }) => textContent), ['1. ☑ 土曜週末の初日', '2. ☐ 日曜', '次へ →', 'キャンセル（esc）'])
  assert.equal(buttons[0].dataset.checked, 'true')
  assert.ok(view.textContent.includes('好きな曜日は？'))
  const busy = renderDialog(fakeDocument as unknown as Document, { ...dialog, multi: false, canMove: false, kind: 'permission', title: 'Bash command',
    body: ['npm test'] }, { busy: true, message: null, onAnswer: () => {} }) as unknown as FakeElement
  const busyButtons = elements(busy).filter(({ tagName }) => tagName === 'BUTTON')
  assert.ok(busyButtons.every((button) => (button as unknown as { disabled?: boolean }).disabled), 'no second answer while one is sent')
  assert.ok(!busyButtons.some(({ textContent }) => textContent === '次へ →'))
  assert.ok(busy.textContent.includes('許可の確認') && busy.textContent.includes('npm test') && busy.textContent.includes('送っています…'))
})

test('a new message, new words or a new tool give a new newest-message key; a tool result does not', () => {
  const user = { role: 'user' as const, text: 'テストを直して' }
  const working = { role: 'assistant' as const, text: '', tools: ['Bash'], steps: [{ name: 'Bash', detail: 'npm test', result: null }] }
  const base = newestMessageKey([user, working])
  assert.equal(newestMessageKey([]), null)
  assert.notEqual(newestMessageKey([user]), base)
  assert.equal(newestMessageKey([user, { ...working, steps: [{ name: 'Bash', detail: 'npm test', result: '2 failed', done: true }] }]), base)
  assert.notEqual(newestMessageKey([user, { ...working, text: '直します' }]), base)
  assert.notEqual(newestMessageKey([user, { ...working, tools: ['Bash', 'Edit'], steps: [...working.steps, { name: 'Edit', detail: 'a.ts', result: null }] }]), base)
  assert.notEqual(newestMessageKey([user, working, { role: 'user', text: 'PR にして' }]), base)
})

test('a send stays drawn until the conversation shows one more message in its words, or for 30 s at most', () => {
  const before = [{ role: 'user' as const, text: 'もう一度' }, { role: 'assistant' as const, text: 'はい' }]
  const pending = [{ text: 'もう一度', at: 1_000, baseline: sentCount(before, 'もう一度') }]
  assert.equal(pending[0].baseline, 1, 'the same words sent before count')
  assert.deepEqual(stillPending(pending, before, 2_000), pending)
  assert.deepEqual(stillPending(pending, [...before, { role: 'user', text: ' もう一度\n' }], 2_000), [], 'spaces aside, it is shown')
  assert.deepEqual(stillPending(pending, before, 1_000 + PENDING_SEND_MS), [])

  const list = renderPendingSends(fakeDocument as unknown as Document, pending) as unknown as FakeElement
  const item = list.children[0] as FakeElement
  assert.equal(item.className, 'chat-user')
  assert.equal(item.dataset.pending, 'true')
  assert.equal(item.textContent, 'もう一度')
})

test('says what the agent runs only while it works, what it left in the background and when a /loop wakes it', () => {
  const now = 1_000_000
  const activity = {
    running: [{ label: 'Run the unit tests', since: now - 120_000 }],
    background: [
      { label: 'Watch the CI checks', since: now - 480_000 },
      { label: 'review「Review the change」', since: now - 180_000 },
      { label: 'Watch the deploy log', since: null, until: now + 60_000 },
      { label: 'Expired watch', since: now - 3_600_000, until: now - 1 }
    ],
    wakeup: { at: now + 1_200_000, reason: 'watching the CI run' }
  }
  assert.deepEqual(activityLines(undefined, true, now), [])
  const lines = activityLines(activity, true, now)
  assert.deepEqual(lines.map(({ kind, title, items, more }) => [kind, title, items.map(({ label }) => label), more]), [
    ['running', '実行中', ['Run the unit tests'], 0],
    ['background', '3 件', ['Watch the CI checks', 'review「Review the change」'], 1],
    ['wakeup', lines[2].title, [], 0]
  ])
  assert.match(lines[2].title, /^次の確認 \d{2}:\d{2}$/)
  assert.equal(lines[2].note, 'watching the CI run')
  assert.deepEqual(activityLines(activity, false, now).map(({ kind }) => kind), ['background', 'wakeup'],
    'a tool waiting while the agent asks for permission is not running')
  assert.deepEqual(activityLines({ ...activity, wakeup: { at: now - 1, reason: null } }, false, now).map(({ kind }) => kind), ['background'])

  const view = renderActivity(fakeDocument as unknown as Document, lines, now) as unknown as FakeElement
  const rows = view.children as FakeElement[]
  assert.equal(rows[0].textContent, '実行中：Run the unit tests（2 分）')
  assert.equal(rows[1].textContent, '3 件：Watch the CI checks（8 分）')
  assert.equal(rows[2].textContent, 'review「Review the change」（3 分）ほか 1 件')
  assert.equal(rows[2].dataset.continued, 'true')
  assert.match(rows[3].textContent, /^次の確認 \d{2}:\d{2}（watching the CI run）$/)
  assert.equal(rows[1].title, '3 件\nWatch the CI checks\nreview「Review the change」\nほか 1 件')
  const since = elements(view).filter((node) => node.className === 'activity-since')
  assert.deepEqual(since.map((node) => node.dataset.since), [String(now - 120_000), String(now - 480_000), String(now - 180_000)])
})

test('what is moving never folds; from three lines, what has stopped folds into one', () => {
  const runs = (...kinds: string[]) => kinds.map((kind) => ({ kind }))
  assert.deepEqual(progressFold([], runs('running', 'completed')), { moving: [true, false], fold: false }, 'two lines show as they are')
  assert.deepEqual(progressFold([], runs('running', 'running', 'running')), { moving: [true, true, true], fold: false },
    'three runs at work all show')
  assert.deepEqual(progressFold([{ state: 'working' }, { state: 'done' }], runs('running', 'failed')),
    { moving: [true, false, true, false], fold: true })
})
