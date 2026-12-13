import type { Agent, AgentState, Conversation, ConversationItem, Worktree } from '../protocol'
import { array, COMMAND_TIMEOUT, CommandFailedError, exec, optionalString, parseJson, record, string, timestamp, type Exec } from './exec'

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
  const paneKey = optionalString(agent.paneKey)
  const orcaSessionId = optionalString(agent.orcaSessionId)
  const parentPaneKey = optionalString(agent.parentPaneKey)
  // ASSUMPTION: worktree ps uses the same structured chat pane prefix as status notifications.
  const channel = paneKey ? (paneKey.startsWith('structured-agent-session-') ? 'chat' : 'terminal') : undefined
  const terminalId = channel === 'terminal' && typeof agent.address === 'string' ? agent.address : undefined
  return {
    agent: optionalString(agent.agentType), state: agentState(agent.state),
    title: optionalString(agent.conversationName),
    message: optionalString(agent.lastAssistantMessage) ?? optionalString(agent.prompt),
    updatedAt: timestamp(agent.updatedAt),
    ...(orcaSessionId ? { orcaSessionId } : {}),
    ...(agent.parentPaneKey !== undefined ? { parentPaneKey } : {}),
    ...(paneKey ? { paneKey, channel } : {}),
    ...(terminalId ? { terminalId } : {})
  }
}

const sessionAddress = (id: string) => `orca_session_id:${id}`

export async function readConversation(id: string, limit: number, run: Exec = exec): Promise<Conversation> {
  const json = record(parseJson(await run('orca', ['agent', 'read', sessionAddress(id), '--limit', String(limit), '--json'],
    { timeoutMs: COMMAND_TIMEOUT }), 'orca agent read'))
  const result = record(json.result)
  const items = array(result.entries).map((value): ConversationItem => {
    const { kind, role, text, name } = record(value)
    if (kind === 'message' && (role === 'user' || role === 'assistant')) return { role, text: string(text) }
    return { kind: string(kind), name: optionalString(name) }
  })
  return {
    entries: items.filter((item) => 'role' in item),
    items,
    state: optionalString(result.state), limited: result.limited === true
  }
}

export async function sendToChat(id: string, text: string, now: boolean, run: Exec = exec): Promise<void> {
  // Orca parses a positional argument beginning with "--" as a flag.
  const body = text.startsWith('--') ? `--text=${text}` : text
  try {
    await run('orca', ['agent', 'send', sessionAddress(id), body, ...(now ? ['--now'] : []), '--json'],
      { timeoutMs: COMMAND_TIMEOUT })
  } catch (error) {
    const reason = error instanceof CommandFailedError && error.stdout ? chatFailureReason(error.stdout) : null
    if (!reason) throw error
    throw new ChatSendError(text ? reason.replaceAll(text, '［本文省略］') : reason)
  }
}

class ChatSendError extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'ChatSendError'
  }
}

function chatFailureReason(stdout: string): string | null {
  try {
    const failure = record(parseJson(stdout, 'orca agent send'))
    const { message } = record(failure.error)
    return typeof message === 'string' && message.trim() ? message : null
  } catch {
    return null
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
