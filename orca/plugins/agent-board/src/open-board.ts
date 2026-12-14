import type { OrcaWorkerApi } from 'orca/worker'

export const OPEN_BOARD_COMMAND = 'open-board'

const NO_FILE = 'プラグイン設定の「ボードのファイル」に、空の .agentboard ファイルのパスを入れてください'

// Orca opens only files inside a workspace, by a path relative to it. So the board file
// lives in one workspace, and the command shows that workspace with the board in a tab.
export async function openBoard(host: OrcaWorkerApi['host'], setting: unknown, home: string): Promise<string | undefined> {
  const file = typeof setting === 'string' ? setting.trim().replace(/^~(?=\/|$)/, home) : ''
  if (!file.startsWith('/') || !file.endsWith('.agentboard')) return NO_FILE
  const { workspaces } = await host.call('workspace.list', {})
  const owner = workspaces
    .filter(({ path }) => file.startsWith(`${path.replace(/\/+$/, '')}/`))
    .sort((a, b) => b.path.length - a.path.length)[0]
  if (!owner) return 'ボードのファイルを含むワークスペースが Orca にありません'
  await host.call('workspace.open', { workspaceId: owner.id })
  await host.call('editor.open', { workspaceId: owner.id, path: file.slice(owner.path.replace(/\/+$/, '').length + 1) })
  return undefined
}
