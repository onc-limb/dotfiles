import type { OrcaWorkerApi } from 'orca/worker'
import type { Session, Workspace } from '../protocol'

export async function listWorkspaces(host: OrcaWorkerApi['host']): Promise<Workspace[]> {
  const { workspaces } = await host.call('workspace.list', { includeStatus: true })
  return workspaces.map(({ id, path, hostId, status }) => ({ id, path, hostId, ...(status ? { status } : {}) }))
}

export async function sendToTerminal(host: OrcaWorkerApi['host'], terminalId: string, text: string, signal: AbortSignal) {
  const { accepted } = await host.call('terminal.sendText', { terminalId, text, enter: true }, { signal })
  if (!accepted) throw new Error('ターミナルが送信を受け付けませんでした')
}

// Orca accepts at most 200 sessions per call.
export const SESSION_LIMIT = 200

export async function listSessions(host: OrcaWorkerApi['host'], workspaceId: string):
  Promise<{ sessions: Session[]; truncated: boolean }> {
  const { sessions, truncated } = await host.call('agent.listSessions', { workspaceId, limit: SESSION_LIMIT })
  return {
    truncated: truncated === true,
    sessions: sessions.map(({ sessionId, agent, title, workspaceId, branch, updatedAt, running }) =>
      ({ sessionId, agent, title, workspaceId, branch, updatedAt, running }))
  }
}
