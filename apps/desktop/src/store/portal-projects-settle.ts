import { isOutOfSyncRpcParams } from '@/lib/gateway-rpc'
import type { AgentSidebarOwner } from '@/store/agent-sidebar-preferences'
import { requestGatewayForAgent } from '@/store/gateway'
import {
  $portalAgentProjects,
  agentPortalProjectsFor,
  type BackendProjectRecord,
  mergeBackendPortalProjects,
  patchPortalProject,
  type PortalProject
} from '@/store/portal-projects'
import { SYNC_TIMEOUT_MS } from '@/store/portal-projects-sync'

/** Settle or reopen the project itself, for this agent alone: the agents it is shared with keep it as they
 *  had it. Its chats are settled separately. A reopen with `was` takes back the settle of that time and no later
 *  one. Resolves to when the project is settled as of now, and rejects when the backend did not save it. */
export async function setPortalProjectSettledSynced(
  owner: AgentSidebarOwner,
  project: Pick<PortalProject, 'backend' | 'id'>,
  settled: boolean,
  was?: number
): Promise<number | undefined> {
  if (!project.backend) {
    const { projects } = agentPortalProjectsFor($portalAgentProjects.get(), owner)
    const current = projects.find(item => item.id === project.id)?.settledAt
    const settledAt = settled ? Date.now() / 1000 : was === undefined || was === current ? undefined : current
    patchPortalProject(owner, project.id, { settledAt })

    return settledAt
  }

  const ask = (change: { reopen?: true; settled_at?: number }) =>
    requestGatewayForAgent<{ projects?: BackendProjectRecord[] }>(
      owner.connectionId,
      owner.profile,
      'projects.settle',
      { id: project.id, profile: owner.profile, ...change },
      SYNC_TIMEOUT_MS,
      undefined,
      { spawnPriority: 'foreground' }
    )

  const payload = await ask(settled ? {} : { reopen: true, ...(was === undefined ? {} : { settled_at: was }) }).catch(
    error => {
      // A gateway that does not know the key cannot tell one settle from another.
      if (was !== undefined && isOutOfSyncRpcParams(error)) {
        return ask({ reopen: true })
      }

      throw error
    }
  )

  if (payload?.projects) {
    mergeBackendPortalProjects(owner, payload.projects)
  }

  return payload?.projects?.find(item => item.id === project.id)?.settled_at ?? undefined
}
