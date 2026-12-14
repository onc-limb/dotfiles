// The message box's send state: no empty or targetless sends, one send at a time, and what stays
// in the box afterwards. The worker request is a stand-in; nothing is sent anywhere.
import { assert, test } from 'orca/testing'
import { createSender } from './sender.js'

const CHAT = { kind: 'chat', orcaSessionId: 'sess-1', paneKey: 'structured-agent-session-1', agent: 'claude', state: 'working' } as const

type SendInput = { target: unknown; text: string; mode: string }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

test('an accepted send clears the box and keeps the result', async () => {
  const inputs: SendInput[] = []
  const sender = createSender(async (input: SendInput) => {
    inputs.push(input)
    return { status: 'accepted', message: 'queued' }
  })
  sender.setText('テストを先に直して')
  const result = await sender.submit(CHAT, 'now')
  assert.deepEqual(inputs, [{ target: CHAT, text: 'テストを先に直して', mode: 'now' }])
  assert.equal(result?.status, 'accepted')
  assert.equal(sender.text, '')
  assert.equal(sender.result?.status, 'accepted')
  assert.equal(sender.busy, false)
})

for (const status of ['failed', 'gone'] as const) {
  test(`a ${status} send keeps the text and shows the reason`, async () => {
    const sender = createSender(async () => ({ status, message: `example ${status} reason` }))
    sender.setText('keep me')
    const result = await sender.submit(CHAT, 'queue')
    assert.equal(result?.status, status)
    assert.equal(sender.text, 'keep me')
    assert.equal(sender.result?.message, `example ${status} reason`)
  })
}

test('a rejected request counts as a failure and keeps the text', async () => {
  const sender = createSender(async () => { throw new Error('worker unavailable') })
  sender.setText('keep me')
  const result = await sender.submit(CHAT, 'queue')
  assert.equal(result?.status, 'failed')
  assert.match(result?.message ?? '', /worker unavailable/)
  assert.equal(sender.text, 'keep me')
  assert.equal(sender.busy, false)
})

test('does not send blank text or without a target', async () => {
  let calls = 0
  const sender = createSender(async () => { calls += 1; return { status: 'accepted', message: '' } })
  sender.setText('  \n\t ')
  assert.equal(await sender.submit(CHAT, 'queue'), null)
  sender.setText('hello')
  assert.equal(await sender.submit(null, 'queue'), null)
  assert.equal(calls, 0)
  assert.equal(sender.text, 'hello')
})

test('refuses a second send while the first is in flight', async () => {
  const pending = deferred<{ status: 'accepted'; message: string }>()
  let calls = 0
  const sender = createSender(() => { calls += 1; return pending.promise })
  sender.setText('first')
  const first = sender.submit(CHAT, 'queue')
  assert.equal(sender.busy, true)
  assert.equal(await sender.submit(CHAT, 'queue'), null)
  assert.equal(calls, 1)
  pending.resolve({ status: 'accepted', message: '' })
  assert.equal((await first)?.status, 'accepted')
  assert.equal(sender.busy, false)
})
