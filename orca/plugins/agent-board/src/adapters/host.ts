import type { OrcaWorkerApi } from 'orca/worker'
import type { Session, Workspace } from '../protocol'

export async function listWorkspaces(host: OrcaWorkerApi['host']): Promise<Workspace[]> {
  const { workspaces } = await host.call('workspace.list', { includeStatus: true })
  return workspaces.map(({ id, path, hostId, status }) => ({ id, path, hostId, ...(status ? { status } : {}) }))
}

export async function listSessions(host: OrcaWorkerApi['host'], workspaceId: string): Promise<Session[]> {
  const { sessions } = await host.call('agent.listSessions', { workspaceId })
  return sessions.map(({ sessionId, agent, title, workspaceId, branch, updatedAt, running }) =>
    ({ sessionId, agent, title, workspaceId, branch, updatedAt, running }))
}
