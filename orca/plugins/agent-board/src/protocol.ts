import { ANSWER_DIALOG, CONVERSATION, LAST_SNAPSHOT, READ_DIALOG, REFRESH_WORKSPACE, RENAME_TILE, SAVE_TILE_NUMBERS, SEND, SNAPSHOT, TAKT_STEPS, TILE_MEMORY } from './requests.js'

type RootKind = 'work' | 'private'
export type BoardScope = 'all' | RootKind
export type Root = { name: string; kind: RootKind; path: string; ghConfigDir?: string }
export type TaskLedger = {
  paneKey: string
  terminalHandle: string
  root: string
  project: string
  slug: string
  name: string
  worktreePath: string
  branch: string | null
  agent: 'claude' | 'codex'
  createdAt: string
  endedAt: string | null
}
export type TaktLauncher = {
  paneKey: string
  terminalHandle: string | null
  projectPath: string
  // Where takt ran (a linked worktree for takt-wt); missing in records written before bin/takt noted it.
  worktreePath?: string
  pid: number
  startedAt: string
  endedAt: string | null
}
export type AgentState = 'working' | 'waiting' | 'permission' | 'done' | 'unknown'
export type Agent = {
  agent: string | null
  state: AgentState
  title: string | null
  message: string | null
  updatedAt: number | null
  paneKey?: string
  orcaSessionId?: string
  parentPaneKey?: string | null
  channel?: 'chat' | 'terminal'
  terminalId?: string
}
export type ChildAgent = Agent & { rowKey: string }
export type Worktree = {
  repo: string
  kind: 'git' | 'folder' | 'unknown'
  displayName: string
  path: string
  branch: string | null
  lastActivityAt: number | null
  agents: Agent[]
  hostId?: string | null
  isMainWorktree?: boolean
}
export type Workspace = {
  id: string
  path: string
  hostId?: string | null
  status?: { state: string; lastActivityAt: number | null }
}
export type Session = {
  sessionId: string
  agent: string
  title: string
  workspaceId: string | null
  branch: string | null
  updatedAt: number
  running: boolean
}
export type PullRequest = {
  branch: string
  url: string
  state: 'open' | 'merged' | 'closed'
  draft: boolean
  checks: 'failure' | 'pending' | 'success' | 'none'
  changesRequested: boolean
  completedAt: number | null
}
export type GitStatus = { dirty: boolean; unpushed: number | null }
export type Step = { workflow: string; step: string }
export type StepExecution = Step & { count: number }
export type RunProgress = {
  mainline: (StepExecution & { mark: 'done' | 'current' | 'pending'; children: StepExecution[] })[]
  current: Step | null
  status: string
  iteration: number
  elapsedMs: number
}
export type InterventionCounts = { pending: number; delivered: number; unconsumed: number }
export type TaktTask = {
  name: string
  kind: string
  branch: string | null
  worktreePath: string | null
  prUrl: string | null
  startedAt: number | null
  completedAt: number | null
  progress?: RunProgress
  instructions?: InterventionCounts
  runSlug?: string
  runPath?: string
}
// pipeline: runs takt-wt started with `takt --pipeline` in a linked worktree, read from its .takt/runs (no tasks.yaml);
// checkoutPath is the main checkout the worktree belongs to.
export type TaktProject = { projectPath: string; tasks: TaktTask[]; pipeline?: { checkoutPath: string | null } }
export type TaktRun = TaktTask & { key: string; sessions: Session[]; pr: PullRequest | null }
export type OlsGoal = {
  gid: string
  title: string
  status: string
  executions: { eid: string; conclusion: string | null }[]
}
export type GoalEntry = {
  gid: string
  title: string
  status: string
  executions: { eid: string; conclusion: string | null; run: TaktRun }[]
}
export type TaskRow = {
  key: string
  path: string
  name: string
  kind: RootKind | null
  isRoot: boolean
  isMainWorktree: boolean
  branch: string | null
  workspaceStatus: Workspace['status'] | null
  agents: Agent[]
  children: ChildAgent[]
  tileRoot: string | null
  cleanupBlocked?: true
  sessions: Session[]
  taktRuns: TaktRun[]
  goals: GoalEntry[]
  pr: PullRequest | null
  prKnown: boolean
  git: GitStatus | null
  lastActivityAt: number | null
  completedAt: number | null
}
export type Group = 'attention' | 'active' | 'recent' | 'idle'
export type RowSummary = {
  agent: Agent | null
  runCount: number
  goalCount: number
  run: { name: string; kind: string; step: string | null; position: number; total: number } | null
}
export type GroupedRow = { row: TaskRow; group: Group; summary: RowSummary; cleanupCandidate: boolean }
export type AdapterErrorEntry = { source: string; message: string }
export type BoardAppearance = 'app' | 'light' | 'dark'
export type BoardSnapshot = {
  tiles: GroupedRow[]
  roots: Root[]
  pinned: GroupedRow[]
  groups: { group: Group; rows: GroupedRow[] }[]
  appearance: BoardAppearance
  updatedAt: number
  errors: AdapterErrorEntry[]
}
export type SnapshotScope = 'fast' | 'slow' | 'all'
export type WorkspaceRefresh = { workspaceId?: string; workspaceListId?: string; path?: string; removed?: true }
// tools: the names of the tools an assistant message used, when it used any (a step of work rather than an answer).
// One tool the agent used, as Claude Code shows it: Bash(npm test) ⎿ 12 passed. Only a transcript read gives these.
export type ToolStep = { name: string; detail: string | null; result: string | null; done?: boolean; failed?: boolean }
// at: when the message was written (ms), from a transcript.
export type ConversationMessage = { role: 'user' | 'assistant'; text: string; tools?: string[]; steps?: ToolStep[]; at?: number }
export type ConversationItem = ConversationMessage | { kind: string; name: string | null }
// What a Claude Code agent is doing besides talking, from its transcript (adapters/transcript.ts). since: when it
// started (ms), null when the transcript has no time for it; until: when a watch ends by itself.
export type ActivityItem = { label: string; since: number | null; until?: number }
export type Activity = {
  // Tools it called whose result has not come back yet.
  running: ActivityItem[]
  // Commands, agents and watches it left running in the background, with no notice yet that they ended.
  background: ActivityItem[]
  // When a /loop wakes it up next (ScheduleWakeup), with the reason it gave.
  wakeup: { at: number; reason: string | null } | null
}
export type Conversation = {
  entries: ConversationMessage[]
  items: ConversationItem[]
  state: string | null
  limited: boolean
  // transcript: read from the Claude Code transcript (as it is written); otherwise read through Orca.
  source?: 'transcript' | 'orca'
  // Only a conversation read from a transcript says what the agent does in the background.
  activity?: Activity
}
// A permission prompt or a question with choices Claude Code shows in its terminal (terminal-dialog.ts).
// current: the option the cursor is on; checked: a multi-select option's box. canMove: → moves to the next page.
export type TerminalDialogOption = { number: number; label: string; description: string | null; checked?: boolean; current?: boolean }
export type TerminalDialog = {
  id: string
  kind: 'permission' | 'question'
  title: string | null
  prompt: string | null
  body: string[]
  options: TerminalDialogOption[]
  multi: boolean
  tabs: { label: string; done: boolean }[]
  canMove: boolean
}
export type DialogAnswer = number | 'next' | 'cancel'
// sent: the keys went to the terminal; changed: the dialog was no longer the one answered, so nothing was sent.
export type DialogAnswerResult = { status: 'sent' | 'changed' | 'failed'; message?: string; dialog: TerminalDialog | null }
// A tile's number in one view: [row key, number, last time the board showed it].
export type TileNumberEntry = [string, number, number]
// numbers: per view (the scope and root the board shows); names: given on the board, per row key.
export type TileMemory = {
  numbers: Record<string, TileNumberEntry[]>
  names: Record<string, { name: string; savedAt: number }>
}
export type StepLogEntry = { at: number; step: string; kind: 'start' | 'complete'; status: string | null }
export type TaktRunAddress = { projectPath: string; runSlug: string }
export type SendTarget =
  | { kind: 'chat'; paneKey: string; orcaSessionId: string }
  | { kind: 'terminal'; paneKey: string; terminalId: string; orcaSessionId?: string }
  | ({ kind: 'takt' } & TaktRunAddress)
export type SendMode = 'queue' | 'now'
export type SendInput = { target: SendTarget; text: string; mode: SendMode }
export type SendResult = { status: 'accepted' | 'failed' | 'gone' | 'unknown'; message: string }

declare module 'orca' {
  interface PluginRequests {
    [SNAPSHOT]: { input: { scope: SnapshotScope }; output: BoardSnapshot }
    [LAST_SNAPSHOT]: { input: Record<string, never>; output: BoardSnapshot | null }
    [REFRESH_WORKSPACE]: { input: WorkspaceRefresh; output: BoardSnapshot }
    [CONVERSATION]: { input: { orcaSessionId: string; limit: number }; output: Conversation }
    [TAKT_STEPS]: { input: TaktRunAddress; output: StepLogEntry[] }
    [SEND]: { input: SendInput; output: SendResult }
    [TILE_MEMORY]: { input: Record<string, never>; output: TileMemory }
    [SAVE_TILE_NUMBERS]: { input: { view: string; numbers: TileNumberEntry[] }; output: null }
    [RENAME_TILE]: { input: { key: string; name: string | null }; output: string | null }
    [READ_DIALOG]: { input: { orcaSessionId: string }; output: TerminalDialog | null }
    [ANSWER_DIALOG]: { input: { orcaSessionId: string; id: string; answer: DialogAnswer }; output: DialogAnswerResult }
  }
}
