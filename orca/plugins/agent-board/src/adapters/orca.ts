import type { Agent, AgentState, Conversation, ConversationItem, Worktree } from '../protocol'
import { array, COMMAND_TIMEOUT, CommandFailedError, exec, optionalString, parseJson, record, string, timestamp, type Exec, AdapterTimeoutError, SendOutcomeUnknownError } from './exec'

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
    const { kind, role, text, name, tools } = record(value)
    if (kind === 'message' && (role === 'user' || role === 'assistant')) {
      const names = Array.isArray(tools)
        ? tools.flatMap((tool) => typeof tool === 'object' && tool !== null && typeof (tool as { name?: unknown }).name === 'string'
          ? [(tool as { name: string }).name] : [])
        : []
      return names.length ? { role, text: string(text), tools: names } : { role, text: string(text) }
    }
    return { kind: string(kind), name: optionalString(name) }
  })
  return {
    entries: items.filter((item) => 'role' in item),
    items,
    state: optionalString(result.state), limited: result.limited === true
  }
}

// Orca answers these when it cannot tell whether it delivered the message.
const UNKNOWN_CODES = new Set(['runtime_timeout', 'runtime_unavailable', 'operation_unknown'])

async function sendWithOrca(args: string[], text: string, run: Exec) {
  try {
    await run('orca', [...args, '--json'], { timeoutMs: COMMAND_TIMEOUT })
  } catch (error) {
    if (error instanceof AdapterTimeoutError) throw new SendOutcomeUnknownError('応答が時間内に返らなかった', { cause: error })
    const failure = error instanceof CommandFailedError && error.stdout ? orcaFailure(error.stdout) : null
    if (!failure) throw error
    const reason = text ? failure.message.replaceAll(text, '［本文省略］') : failure.message
    if (failure.code && UNKNOWN_CODES.has(failure.code)) throw new SendOutcomeUnknownError(reason)
    throw new OrcaSendError(reason)
  }
}

export async function sendToChat(id: string, text: string, now: boolean, run: Exec = exec): Promise<void> {
  // --text= keeps a body beginning with "--" from being read as a flag.
  await sendWithOrca(['agent', 'send', sessionAddress(id), `--text=${text}`, ...(now ? ['--now'] : [])], text, run)
}

// The CLI reaches a terminal in any worktree; the host API terminal.sendText only reaches the active one.
export async function sendToTerminal(terminalId: string, text: string, run: Exec = exec): Promise<void> {
  await sendWithOrca(['terminal', 'send', '--terminal', terminalId, `--text=${text}`, '--enter'], text, run)
}

/** The rows on the terminal's screen now, top to bottom. */
export async function readTerminalScreen(terminalId: string, run: Exec = exec): Promise<string[]> {
  const json = record(parseJson(await run('orca', ['terminal', 'read', '--terminal', terminalId, '--screen', '--json'],
    { timeoutMs: COMMAND_TIMEOUT }), 'orca terminal read'))
  return array(record(record(json.result).terminal).tail).map((line) => string(line))
}

/** Types keys into the terminal as they are (no Enter), as a person pressing them would. */
export async function sendTerminalKeys(terminalId: string, keys: string, run: Exec = exec): Promise<void> {
  await sendWithOrca(['terminal', 'send', '--terminal', terminalId, `--text=${keys}`], '', run)
}

class OrcaSendError extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'OrcaSendError'
  }
}

function orcaFailure(stdout: string): { message: string; code: string | null } | null {
  try {
    const failure = record(record(parseJson(stdout, 'orca send')).error)
    const { message, code } = failure
    return typeof message === 'string' && message.trim()
      ? { message, code: typeof code === 'string' ? code : null } : null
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
