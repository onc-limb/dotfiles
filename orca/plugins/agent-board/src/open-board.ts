import { readFileSync } from 'node:fs'
import type { OrcaWorkerApi } from 'orca/worker'
import { parseBoardScope } from './board-scope.js'
import { parseRootsSetting, pathKey, rootForPath } from './model'

export const OPEN_BOARD_COMMAND = 'open-board'

const NO_FILE = 'プラグイン設定の「ボードのファイル」に、.agentboard ファイルのパスを 1 行に 1 つずつ入れてください'

function readBoardText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

// Orca opens only files inside a workspace, by a path relative to it. So each board file
// lives in one workspace, and the command shows that workspace with the board in a tab.
// With several board files, it opens the one whose scope (the file's first line) matches
// the root of the focused workspace, then one with no scope, then the first.
export async function openBoard(
  host: OrcaWorkerApi['host'],
  settings: { boardFile?: unknown; roots?: unknown },
  home: string,
  readText: (path: string) => string | null = readBoardText
): Promise<string | undefined> {
  const paths = (typeof settings.boardFile === 'string' ? settings.boardFile : '').split(/\r?\n/)
    .map((line) => line.trim().replace(/^~(?=\/|$)/, home))
    .filter((line) => line.startsWith('/') && line.endsWith('.agentboard'))
  if (!paths.length) return NO_FILE
  const boards = paths.flatMap((path) => {
    const text = readText(path)
    return text === null ? [] : [{ path, scope: parseBoardScope(text) }]
  })
  if (!boards.length) return 'ボードのファイルが見つかりません'

  const { roots } = parseRootsSetting(typeof settings.roots === 'string' ? settings.roots : '', home)
  const { workspaces } = await host.call('workspace.list', {})
  const context = await host.call('workspace.readContext', {})
  const focused = workspaces.find(({ id }) => id === context?.workspaceId)
  const kind = focused ? rootForPath(roots, focused.path)?.kind : undefined
  const board = boards.find(({ scope }) => scope !== undefined && scope === kind) ??
    boards.find(({ scope }) => scope === undefined) ?? boards[0]

  const owner = workspaces
    .filter(({ path }) => board.path.startsWith(`${pathKey(path)}/`))
    .sort((a, b) => b.path.length - a.path.length)[0]
  if (!owner) return 'ボードのファイルを含むワークスペースが Orca にありません'
  await host.call('workspace.open', { workspaceId: owner.id })
  await host.call('editor.open', { workspaceId: owner.id, path: board.path.slice(pathKey(owner.path).length + 1) })
  return undefined
}
