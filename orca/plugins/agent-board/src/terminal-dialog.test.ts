import { assert, test } from 'orca/testing'
import { dialogKeys, parseTerminalDialog } from './terminal-dialog'

const RULE = '─'.repeat(80)
const DASH = '╌'.repeat(80)
const above = ['⏺ Running the tests', '  ⎿  $ npm test', RULE]

const permission = [...above,
  ' Bash command',
  ' Run the tests in the example app',
  DASH, ' cd /work/example-app && npm test', DASH,
  ' │ This command changes directory before running it.',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. Yes, and don\'t ask again for npm test commands',
  '   3. No',
  ' tab to amend · ctrl+x r to report unwanted prompt · esc to cancel']

test('reads a permission prompt: what it asks, the command, and the numbered choices', () => {
  const dialog = parseTerminalDialog(permission)
  assert.ok(dialog)
  assert.equal(dialog.kind, 'permission')
  assert.equal(dialog.title, 'Bash command')
  assert.equal(dialog.prompt, 'Do you want to proceed?')
  assert.deepEqual(dialog.body, ['Run the tests in the example app', 'cd /work/example-app && npm test', 'This command changes directory before running it.'])
  assert.deepEqual(dialog.options.map(({ number, label, current }) => [number, label, current ?? false]),
    [[1, 'Yes', true], [2, 'Yes, and don\'t ask again for npm test commands', false], [3, 'No', false]])
  assert.equal(dialog.multi, false)
  assert.equal(dialog.canMove, false)
  assert.equal(dialogKeys(dialog, 1), '1')
  assert.equal(dialogKeys(dialog, 4), null)
  assert.equal(dialogKeys(dialog, 'next'), null)
  assert.equal(dialogKeys(dialog, 'cancel'), '\x1b')
})

test('reads one question with descriptions, and several questions with a multi-select and the Submit page', () => {
  const one = parseTerminalDialog([...above,
    '  Ask · 好きな色', '  好きな色は？',
    '  ❯ 1. 赤', '       暖色で目立つ色', '    2. 青', '       寒色で落ち着いた色', '    3. Type something else',
    '  ↑/↓ to navigate · enter to select · esc to cancel'])
  assert.ok(one)
  assert.equal(one.kind, 'question')
  assert.equal(one.title, '好きな色')
  assert.equal(one.prompt, '好きな色は？')
  assert.deepEqual(one.options.map(({ label, description }) => [label, description]),
    [['赤', '暖色で目立つ色'], ['青', '寒色で落ち着いた色'], ['Type something else', null]])
  assert.equal(one.canMove, false)

  const multi = parseTerminalDialog([...above,
    '  Ask  果物 ✔   曜日   Submit', '  好きな曜日は？',
    '  ❯ 1. [ ] 土曜', '           週末の初日', '    2. [✔] 日曜', '    3. [ ] Type something else', '       Next',
    '  ↑/↓ to navigate · ←/→ to switch · space to toggle · esc to cancel'])
  assert.ok(multi)
  assert.deepEqual(multi.tabs, [{ label: '果物', done: true }, { label: '曜日', done: false }, { label: 'Submit', done: false }])
  assert.equal(multi.title, null)
  assert.equal(multi.multi, true)
  assert.deepEqual(multi.options.map(({ checked }) => checked), [false, true, false])
  assert.equal(dialogKeys(multi, 'next'), '\x1b[C')

  const submit = parseTerminalDialog([...above,
    '  Ask  果物 ✔   曜日 ✔   Submit', '  果物:  りんご', '  曜日:  土曜, 日曜',
    '  ❯ 1. Submit answers', '    2. Cancel', '  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel'])
  assert.ok(submit)
  assert.deepEqual(submit.body, ['果物:  りんご'])
  assert.equal(submit.prompt, '曜日:  土曜, 日曜')
  assert.equal(submit.canMove, true)
})

test('a toggled option makes a new dialog id, so an answer to the old one is not sent', () => {
  const screen = (mark: string) => [...above, '  Ask  曜日   Submit', '  好きな曜日は？', `  ❯ 1. [${mark}] 土曜`, '    2. [ ] 日曜',
    '  space to toggle · esc to cancel']
  assert.notEqual(parseTerminalDialog(screen(' '))?.id, parseTerminalDialog(screen('✔'))?.id)
  assert.equal(parseTerminalDialog(permission)?.id, parseTerminalDialog([...permission])?.id)
})

test('no dialog on a screen without one, or one it cannot read', () => {
  assert.equal(parseTerminalDialog([]), null)
  assert.equal(parseTerminalDialog([...above, '❯ ', RULE, '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt']), null)
  assert.equal(parseTerminalDialog([...above, '  Do you want to proceed?', '  esc to cancel']), null, 'no choices')
  assert.equal(parseTerminalDialog([...above, '  ❯ 1. Yes', '    3. No', '  esc to cancel']), null, 'numbers out of order')
  assert.equal(parseTerminalDialog([...permission, ...Array(8).fill('later output')]), null, 'the footer is no longer at the bottom')
})
