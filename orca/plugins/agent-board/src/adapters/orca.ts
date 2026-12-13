import type { Agent, AgentState, Worktree } from '../protocol'
import { array, COMMAND_TIMEOUT, exec, optionalString, parseJson, record, string, timestamp, type Exec } from './exec'

function agentState(value: unknown): AgentState {
  switch (value) {
    case 'working': return 'working'
    case 'waiting': return 'waiting'
    case 'blocked':
    case 'permission': return 'permission'
    case 'done': return 'done'
    default: return 'unknown'
  }
}

function parseAgent(value: unknown): Agent {
  const agent = record(value)
  return {
    agent: optionalString(agent.agentType), state: agentState(agent.state),
    title: optionalString(agent.conversationName),
    message: optionalString(agent.lastAssistantMessage) ?? optionalString(agent.prompt),
    updatedAt: timestamp(agent.updatedAt)
  }
}

export async function listWorktrees(run: Exec = exec): Promise<Worktree[]> {
  const json = record(parseJson(await run('orca', ['worktree', 'ps', '--json'], { timeoutMs: COMMAND_TIMEOUT }), 'orca'))
  return array(record(json.result).worktrees).map((value) => {
    const tree = record(value)
    return {
      repo: string(tree.repo), displayName: string(tree.displayName), path: string(tree.path),
      kind: tree.workspaceKind === 'git' ? 'git' : tree.workspaceKind === 'folder-workspace' ? 'folder' : 'unknown',
      branch: optionalString(tree.branch)?.replace(/^refs\/heads\//, '') ?? null, hostId: optionalString(tree.hostId),
      lastActivityAt: timestamp(tree.lastActivityAt), agents: array(tree.agents).map(parseAgent),
      isMainWorktree: tree.isMainWorktree === true
    }
  })
}
