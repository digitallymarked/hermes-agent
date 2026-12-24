import type { AgentSidebarOwner } from '@/store/agent-sidebar-preferences'
import { requestGatewayForAgent } from '@/store/gateway'
import {
  type BackendProjectRecord,
  mergeBackendPortalProjects,
  patchPortalProject,
  type PortalProject
} from '@/store/portal-projects'
import { refreshSharedProjectAgents, SYNC_TIMEOUT_MS } from '@/store/portal-projects-sync'

/** Settle or reopen the project itself; its chats are settled separately. Rejects when the backend did not save it. */
export async function setPortalProjectSettledSynced(
  owner: AgentSidebarOwner,
  project: Pick<PortalProject, 'agents' | 'backend' | 'id'>,
  settled: boolean
): Promise<void> {
  if (!project.backend) {
    patchPortalProject(owner, project.id, { settledAt: settled ? Date.now() / 1000 : undefined })

    return
  }

  const payload = await requestGatewayForAgent<{ projects?: BackendProjectRecord[] }>(
    owner.connectionId,
    owner.profile,
    'projects.settle',
    { id: project.id, profile: owner.profile, ...(settled ? {} : { reopen: true }) },
    SYNC_TIMEOUT_MS,
    undefined,
    { spawnPriority: 'foreground' }
  )

  if (payload?.projects) {
    mergeBackendPortalProjects(owner, payload.projects)
  }

  const sharedAgents = project.agents ?? []

  if (sharedAgents.length > 1) {
    refreshSharedProjectAgents(owner, sharedAgents)
  }
}
