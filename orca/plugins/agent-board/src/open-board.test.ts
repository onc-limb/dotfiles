import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createActivate } from './worker'
import { listSessions, listWorkspaces } from './adapters/host'
import { SOURCE_TIMEOUT } from './adapters/exec'
import { OPEN_BOARD_COMMAND } from './open-board'

const HOME = '/home/example'
const WORKSPACES = { workspaces: [
  { id: 'ws-root', kind: 'folder', name: 'example-root', path: `${HOME}/src/example-root`, branch: null, hostId: null },
  { id: 'ws-app', kind: 'worktree', name: 'sample-app', path: `${HOME}/src/example-root/projects/sample-app`, branch: 'main', hostId: null }
], truncated: false }

function mount(boardFile: string) {
  const host = mockHost({
    settings: { boardFile },
    results: { 'workspace.list': WORKSPACES, 'workspace.open': { opened: true }, 'editor.open': { opened: true } }
  })
  const worker = mountWorker({
    default: createActivate({
      home: () => HOME, now: () => 0, sourceTimeoutMs: SOURCE_TIMEOUT, githubTimeoutMs: SOURCE_TIMEOUT,
      listWorktrees: async () => [], listSessions, listWorkspaces,
      readTaktProject: async () => null, listGoals: async () => [], readQuota: async () => null,
      readGitHubRepository: async () => null, readGitStatus: async () => ({ dirty: false, unpushed: 0 }),
      listPullRequests: async () => []
    })
  }, { host })
  return { host, worker }
}

async function run(boardFile: string) {
  const { host, worker } = mount(boardFile)
  const mounted = await worker
  try {
    return { result: await mounted.command(OPEN_BOARD_COMMAND), host }
  } finally {
    await mounted.deactivate()
  }
}

test('the command shows the workspace holding the board file and opens the file in a tab', async () => {
  const { result, host } = await run('~/src/example-root/data/board.agentboard')
  assert.equal(result, undefined)
  assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'ws-root' }])
  assert.deepEqual(host.callsOf('editor.open'), [{ workspaceId: 'ws-root', path: 'data/board.agentboard' }])
})

test('a board file inside a nested workspace opens in the innermost one', async () => {
  const { host } = await run(`${HOME}/src/example-root/projects/sample-app/board.agentboard`)
  assert.deepEqual(host.callsOf('editor.open'), [{ workspaceId: 'ws-app', path: 'board.agentboard' }])
})

test('without a board file setting the command says what to set and opens nothing', async () => {
  for (const setting of ['', 'relative/board.agentboard', '~/src/example-root/notes.md']) {
    const { result, host } = await run(setting)
    assert.match(String(result), /ボードのファイル/)
    assert.deepEqual(host.callsOf('editor.open'), [])
  }
})

test('a board file outside every workspace is reported, not opened', async () => {
  const { result, host } = await run('/tmp/board.agentboard')
  assert.equal(result, 'ボードのファイルを含むワークスペースが Orca にありません')
  assert.deepEqual(host.callsOf('workspace.open'), [])
})
