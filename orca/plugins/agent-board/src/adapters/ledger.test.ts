// The task ledger written by bin/agent-task: where it lives, how one entry is read, and which files are skipped.
// Files go into a temporary folder; every name and path here is made up (example-root, example-project, login-fix).
import { assert, describe, test } from 'orca/testing'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ledgerDirectory, listLedgers, parseLedger } from './ledger'
import { fixtureFiles } from './test-fixtures'

const HOME = '/home/example'
const DEFAULT_DIR = '.local/state/agent-board/tasks'

function entry(worktreePath: string, overrides: Record<string, unknown> = {}) {
  return {
    paneKey: 'tab-1:leaf-1', terminalHandle: 'term_example', root: '/home/example/src/example-root',
    project: 'example-project', slug: 'login-fix', name: 'Login fix', worktreePath, branch: 'login-fix',
    agent: 'claude', createdAt: '2026-01-15T10:00:00.000Z', endedAt: null, ...overrides
  }
}

// A ledger written by bin/agent-task before it recorded when the agent ended.
function oldEntry(worktreePath: string) {
  const { endedAt: _endedAt, ...rest } = entry(worktreePath)
  return rest
}

describe('ledgerDirectory', () => {
  test('uses AGENT_BOARD_LEDGER_DIR when it is set', () => {
    assert.equal(ledgerDirectory(HOME, { AGENT_BOARD_LEDGER_DIR: '/tmp/example-ledger' }), '/tmp/example-ledger')
  })

  test('falls back to ~/.local/state/agent-board/tasks when the variable is missing or empty', () => {
    assert.equal(ledgerDirectory(HOME, {}), join(HOME, DEFAULT_DIR))
    assert.equal(ledgerDirectory(HOME, { AGENT_BOARD_LEDGER_DIR: '' }), join(HOME, DEFAULT_DIR))
  })
})

describe('parseLedger', () => {
  const path = '/home/example/src/example-root/worktrees/example-project/login-fix'

  test('reads every field of one entry', () => {
    assert.deepEqual(parseLedger(JSON.stringify(entry(path))), entry(path))
  })

  test('reads the end time of an ended agent', () => {
    const ended = entry(path, { endedAt: '2026-01-15T11:00:00.000Z' })
    assert.deepEqual(parseLedger(JSON.stringify(ended)), ended)
  })

  test('reads an old entry without endedAt as an agent that has not ended', () => {
    assert.deepEqual(parseLedger(JSON.stringify(oldEntry(path))), { ...oldEntry(path), endedAt: null })
  })

  test('rejects an endedAt that is not null or an ISO 8601 time', () => {
    const invalidFields = (error: unknown) => error instanceof Error && error.name === 'InvalidLedgerFieldsError'
    for (const endedAt of ['later', 42, '']) {
      assert.throws(() => parseLedger(JSON.stringify(entry(path, { endedAt }))), invalidFields)
    }
  })

  test('accepts a missing branch written as null (a detached worktree)', () => {
    assert.equal(parseLedger(JSON.stringify(entry(path, { branch: null }))).branch, null)
  })

  test('rejects broken JSON, a missing field and a field of the wrong type', () => {
    assert.throws(() => parseLedger('{"paneKey": "tab-1:leaf-1", "name": "half wri'),
      (error) => error instanceof Error && error.name === 'JsonParseError')
    const invalidFields = (error: unknown) => error instanceof Error && error.name === 'InvalidLedgerFieldsError'
    const { name: _name, ...withoutName } = entry(path)
    assert.throws(() => parseLedger(JSON.stringify(withoutName)), invalidFields)
    for (const key of ['paneKey', 'worktreePath', 'root', 'createdAt']) {
      assert.throws(() => parseLedger(JSON.stringify(entry(path, { [key]: 42 }))), invalidFields)
    }
    assert.throws(() => parseLedger('[]'), invalidFields)
  })
})

describe('listLedgers', () => {
  test('reads a well-formed entry whose worktree is still there', async () => {
    await fixtureFiles(async (base, write) => {
      const worktree = join(base, 'example-root/worktrees/example-project/login-fix')
      await mkdir(worktree, { recursive: true })
      await write(`${DEFAULT_DIR}/tab-1-leaf-1.json`, entry(worktree))
      await write(`${DEFAULT_DIR}/tab-1-leaf-2.json`, { ...oldEntry(worktree), paneKey: 'tab-1:leaf-2' })
      const skipped: string[] = []
      const found = await listLedgers(base, {}, (file) => skipped.push(file))
      assert.deepEqual(found.sort((a, b) => a.paneKey.localeCompare(b.paneKey)),
        [entry(worktree), entry(worktree, { paneKey: 'tab-1:leaf-2' })])
      assert.deepEqual(skipped, [])
    })
  })

  test('reads the directory named by AGENT_BOARD_LEDGER_DIR instead of the default', async () => {
    await fixtureFiles(async (base, write) => {
      const worktree = join(base, 'worktree')
      await mkdir(worktree)
      await write('custom/tab-1-leaf-1.json', entry(worktree, { name: 'custom' }))
      await write(`${DEFAULT_DIR}/tab-1-leaf-2.json`, entry(worktree, { name: 'default' }))
      const found = await listLedgers(base, { AGENT_BOARD_LEDGER_DIR: join(base, 'custom') }, () => {})
      assert.deepEqual(found.map(({ name }) => name), ['custom'])
    })
  })

  test('skips broken, incomplete and orphaned entries and temporary files, and deletes none of them', async () => {
    await fixtureFiles(async (base, write) => {
      const worktree = join(base, 'worktree')
      await mkdir(worktree)
      const { name: _name, ...withoutName } = entry(worktree)
      await write(`${DEFAULT_DIR}/bad.json`, '{"paneKey": "tab-1:leaf-1", "name": "half wri')
      await write(`${DEFAULT_DIR}/missing.json`, withoutName)
      await write(`${DEFAULT_DIR}/gone.json`, entry(join(base, 'removed-worktree')))
      await write(`${DEFAULT_DIR}/.x.json.tmp`, '{"paneKey"')
      await write(`${DEFAULT_DIR}/.hidden.json`, entry(worktree))
      await write(`${DEFAULT_DIR}/notes.txt`, entry(worktree))
      const before = (await readdir(join(base, DEFAULT_DIR))).sort()
      const skipped: string[] = []
      assert.deepEqual(await listLedgers(base, {}, (file) => skipped.push(file)), [])
      // A worktree removed after the task is normal, so only unreadable entries are reported.
      assert.deepEqual(skipped.sort(), ['bad.json', 'missing.json'])
      assert.deepEqual((await readdir(join(base, DEFAULT_DIR))).sort(), before)
    })
  })

  test('one unreadable entry does not hide the others', async () => {
    await fixtureFiles(async (base, write) => {
      const worktree = join(base, 'worktree')
      await mkdir(worktree)
      await write(`${DEFAULT_DIR}/bad.json`, 'not json')
      await write(`${DEFAULT_DIR}/tab-1-leaf-1.json`, entry(worktree))
      await write(`${DEFAULT_DIR}/tab-1-leaf-2.json`, entry(worktree, { paneKey: 'tab-1:leaf-2' }))
      const found = await listLedgers(base, {}, () => {})
      assert.deepEqual(found.map(({ paneKey }) => paneKey).sort(), ['tab-1:leaf-1', 'tab-1:leaf-2'])
    })
  })

  test('a missing ledger directory means no tasks, but a directory that cannot be read fails', async () => {
    await fixtureFiles(async (base) => {
      assert.deepEqual(await listLedgers(base, {}, () => {}), [])
      const notADirectory = join(base, 'ledger-file')
      await writeFile(notADirectory, '')
      await assert.rejects(listLedgers(base, { AGENT_BOARD_LEDGER_DIR: notADirectory }, () => {}))
    })
  })
})
