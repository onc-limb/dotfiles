// The launcher records written by bin/takt: which agent started a TAKT run, where they live, how one record is
// read, and which files are skipped. Files go into a temporary folder; every name and path here is made up.
import { assert, describe, test } from 'orca/testing'
import { readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { launcherDirectory, listLaunchers, parseLauncher } from './takt-launchers'
import { fixtureFiles } from './test-fixtures'

const HOME = '/home/example'
const DEFAULT_DIR = '.local/state/agent-board/takt-launchers'

function record(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    paneKey: 'tab-1:leaf-1', terminalHandle: 'term_example', projectPath: '/home/example/src/example-root/projects/example-project',
    pid: 4242, startedAt: '2026-01-15T10:00:00.000Z', endedAt: null, ...overrides
  }
}

describe('launcherDirectory', () => {
  test('uses AGENT_BOARD_TAKT_LAUNCHER_DIR when it is set', () => {
    assert.equal(launcherDirectory(HOME, { AGENT_BOARD_TAKT_LAUNCHER_DIR: '/tmp/example-launchers' }), '/tmp/example-launchers')
  })

  test('falls back to ~/.local/state/agent-board/takt-launchers when the variable is missing or empty', () => {
    assert.equal(launcherDirectory(HOME, {}), join(HOME, DEFAULT_DIR))
    assert.equal(launcherDirectory(HOME, { AGENT_BOARD_TAKT_LAUNCHER_DIR: '' }), join(HOME, DEFAULT_DIR))
  })
})

describe('parseLauncher', () => {
  test('reads every field of a running and of an ended record', () => {
    assert.deepEqual(parseLauncher(JSON.stringify(record())), record())
    const ended = record({ endedAt: '2026-01-15T10:30:00.000Z' })
    assert.deepEqual(parseLauncher(JSON.stringify(ended)), ended)
  })

  test('reads the worktree takt ran in, and accepts a record written before bin/takt noted it', () => {
    const worktree = '/home/example/src/example-root/worktrees/example-project/login-fix'
    assert.equal(parseLauncher(JSON.stringify(record({ worktreePath: worktree }))).worktreePath, worktree)
    assert.ok(!('worktreePath' in parseLauncher(JSON.stringify(record()))))
    for (const value of ['relative/login-fix', 42, null]) {
      assert.throws(() => parseLauncher(JSON.stringify(record({ worktreePath: value }))),
        (error: unknown) => error instanceof Error && error.name === 'InvalidLauncherFieldsError')
    }
  })

  test('accepts a missing terminal handle written as null', () => {
    assert.equal(parseLauncher(JSON.stringify(record({ terminalHandle: null }))).terminalHandle, null)
  })

  test('rejects broken JSON, a missing field and a field of the wrong type', () => {
    assert.throws(() => parseLauncher('{"paneKey": "tab-1:leaf-1", "pid": 4'),
      (error) => error instanceof Error && error.name === 'JsonParseError')
    const invalidFields = (error: unknown) => error instanceof Error && error.name === 'InvalidLauncherFieldsError'
    for (const key of ['paneKey', 'terminalHandle', 'projectPath', 'pid', 'startedAt', 'endedAt']) {
      const { [key]: _removed, ...without } = record()
      assert.throws(() => parseLauncher(JSON.stringify(without)), invalidFields)
    }
    for (const [key, value] of [
      ['paneKey', ''], ['paneKey', 42], ['terminalHandle', 42], ['projectPath', 'relative/example-project'],
      ['pid', 0], ['pid', 1.5], ['pid', '4242'], ['startedAt', 'yesterday'], ['startedAt', null],
      ['endedAt', 'later'], ['endedAt', 42]
    ] as const) {
      assert.throws(() => parseLauncher(JSON.stringify(record({ [key]: value }))), invalidFields)
    }
    assert.throws(() => parseLauncher('[]'), invalidFields)
  })
})

describe('listLaunchers', () => {
  test('reads the well-formed records of the default directory', async () => {
    await fixtureFiles(async (base, write) => {
      await write(`${DEFAULT_DIR}/20260115T100000.000000Z-4242.json`, record())
      await write(`${DEFAULT_DIR}/20260115T100000.000000Z-4243.json`, record({ paneKey: 'tab-1:leaf-2', pid: 4243 }))
      const skipped: string[] = []
      const found = await listLaunchers(base, {}, (file) => skipped.push(file))
      assert.deepEqual(found.map(({ paneKey }) => paneKey).sort(), ['tab-1:leaf-1', 'tab-1:leaf-2'])
      assert.deepEqual(skipped, [])
    })
  })

  test('reads the directory named by AGENT_BOARD_TAKT_LAUNCHER_DIR instead of the default', async () => {
    await fixtureFiles(async (base, write) => {
      await write('custom/a.json', record({ paneKey: 'tab-1:leaf-1' }))
      await write(`${DEFAULT_DIR}/b.json`, record({ paneKey: 'tab-1:leaf-2' }))
      const found = await listLaunchers(base, { AGENT_BOARD_TAKT_LAUNCHER_DIR: join(base, 'custom') }, () => {})
      assert.deepEqual(found.map(({ paneKey }) => paneKey), ['tab-1:leaf-1'])
    })
  })

  test('skips broken and incomplete records and temporary files, and deletes none of them', async () => {
    await fixtureFiles(async (base, write) => {
      const { pid: _pid, ...withoutPid } = record()
      await write(`${DEFAULT_DIR}/bad.json`, '{"paneKey": "tab-1:leaf-1", "pid": 4')
      await write(`${DEFAULT_DIR}/missing.json`, withoutPid)
      await write(`${DEFAULT_DIR}/.20260115T100000.json.tmp`, '{"paneKey"')
      await write(`${DEFAULT_DIR}/.hidden.json`, record())
      await write(`${DEFAULT_DIR}/notes.txt`, record())
      await write(`${DEFAULT_DIR}/good.json`, record({ paneKey: 'tab-1:leaf-3' }))
      const before = (await readdir(join(base, DEFAULT_DIR))).sort()
      const skipped: string[] = []
      const found = await listLaunchers(base, {}, (file) => skipped.push(file))
      assert.deepEqual(found.map(({ paneKey }) => paneKey), ['tab-1:leaf-3'])
      assert.deepEqual(skipped.sort(), ['bad.json', 'missing.json'])
      assert.deepEqual((await readdir(join(base, DEFAULT_DIR))).sort(), before)
    })
  })

  test('keeps a record whose project folder is gone: the record only says who started the run', async () => {
    await fixtureFiles(async (base, write) => {
      await write(`${DEFAULT_DIR}/a.json`, record({ projectPath: join(base, 'removed-project') }))
      assert.equal((await listLaunchers(base, {}, () => {})).length, 1)
    })
  })

  test('a missing directory means no records, but a directory that cannot be read fails', async () => {
    await fixtureFiles(async (base) => {
      assert.deepEqual(await listLaunchers(base, {}, () => {}), [])
      const notADirectory = join(base, 'launcher-file')
      await writeFile(notADirectory, '')
      await assert.rejects(listLaunchers(base, { AGENT_BOARD_TAKT_LAUNCHER_DIR: notADirectory }, () => {}))
    })
  })
})
