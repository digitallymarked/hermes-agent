/** Taking a project from one agent, or deleting it for the agents that a question named. Its gateway keeps one record
 *  of a project, which any window can share with one agent more meanwhile. So the gateway decides by who has it then,
 *  and no agent's copy here, which can be from before that. */
import { isMissingRpcMethod, isOutOfSyncRpcParams } from '@/lib/gateway-rpc'
import { withTimeout } from '@/lib/with-timeout'
import { agentSidebarKey, type AgentSidebarOwner } from '@/store/agent-sidebar-preferences'
import { requestGatewayForAgent } from '@/store/gateway'
import {
  $portalAgentProjects,
  type AgentPortalProjects,
  agentPortalProjectsFor,
  type BackendProjectRecord,
  patchPortalProject,
  type PortalProject
} from '@/store/portal-projects'

/** What came of it. Names are of the agents that have the project where those are others than it was meant for: it is as
 *  it was then, and that is for the caller to say. */
export type PortalProjectRemoval = 'done' | 'refused' | string[]

const TIMEOUT_MS = 8_000
/** A question waits no longer for the names it is to give, though the gateway's connection may have to be opened first. */
const NAMES_WAIT_MS = 2_000

const ask = <T>(owner: AgentSidebarOwner, method: string, params: Record<string, unknown> = {}): Promise<T> =>
  requestGatewayForAgent<T>(
    owner.connectionId,
    owner.profile,
    method,
    { ...params, profile: owner.profile },
    TIMEOUT_MS,
    undefined,
    { spawnPriority: 'foreground' }
  )

async function agentsOnGateway(owner: AgentSidebarOwner, id: string): Promise<string[]> {
  const { projects } = await ask<{ projects?: BackendProjectRecord[] }>(owner, 'projects.list')

  return projects?.find(project => project.id === id)?.agents ?? []
}

/** As a gateway refuses a change that was meant for other agents than have the project. */
const refusal = (agents: string[]) =>
  Object.assign(new Error(`the project is attached to: ${agents.join(', ')}`), { data: { agents } })

/** The agents that a project has, where a change was refused for those. */
export function agentsOfRefusal(error: unknown): null | string[] {
  const agents = (error as { data?: { agents?: unknown } } | null)?.data?.agents

  return Array.isArray(agents) ? agents : null
}

/** Delete a project, for `agents` and no others where they are named. A gateway from before that refuses the names, and
 *  deletes it whoever has it: there all that can be done is to look right before. */
export async function deleteProjectFor(
  owner: AgentSidebarOwner,
  id: string,
  agents?: readonly string[]
): Promise<void> {
  try {
    await ask(owner, 'projects.delete', { id, ...(agents ? { agents } : {}) })
  } catch (error) {
    if (!agents || !isOutOfSyncRpcParams(String(error))) {
      throw error
    }

    const present = await agentsOnGateway(owner, id)

    if (present.length > 0 && (present.length !== agents.length || present.some(name => !agents.includes(name)))) {
      throw refusal(present)
    }

    await ask(owner, 'projects.delete', { id })
  }
}

/** Take a project from this agent alone. A gateway from before that takes the list of those who are to keep it, which is
 *  made from who has it right then. The last one cannot leave it: that would be to delete it. */
export async function leaveProject(owner: AgentSidebarOwner, id: string): Promise<void> {
  try {
    await ask(owner, 'projects.leave', { id })
  } catch (error) {
    if (!isMissingRpcMethod(error)) {
      throw error
    }

    const present = await agentsOnGateway(owner, id)
    const agents = present.filter(name => name.toLowerCase() !== owner.profile.trim().toLowerCase())

    if (present.length === 1 && agents.length === 0) {
      throw refusal(present)
    }

    await ask(owner, 'projects.set_agents', { agents, id })
  }
}

/** The agents that have a project, for a question about it to name: asked of its gateway, or what is known here where
 *  that does not answer soon. A project of this window's alone, or of a gateway that shares none, has no such list. */
export async function agentsToName(
  owner: AgentSidebarOwner,
  { agents, id }: PortalProject
): Promise<PortalProject['agents']> {
  const asked = agents ? agentsOnGateway(owner, id) : Promise.resolve([])
  const present = await withTimeout(asked, NAMES_WAIT_MS, 'projects.list').catch(() => [])

  if (present.length === 0) {
    return agents
  }

  patchPortalProject(owner, id, { agents: present })

  return present
}

/** A project that was taken out of an agent's list and stays: it goes back there, with the chats filed in it.
 *  `before` is the list from then. */
export function putBackPortalProject(
  owner: AgentSidebarOwner,
  id: string,
  before: AgentPortalProjects,
  agents: null | string[]
): void {
  const all = $portalAgentProjects.get()
  const now = agentPortalProjectsFor(all, owner)
  const project = before.projects.find(one => one.id === id)

  if (!project || now.projects.some(one => one.id === id)) {
    return
  }

  const filed = Object.entries(before.sessionProject).filter(([, filedIn]) => filedIn === id)

  $portalAgentProjects.set({
    ...all,
    [agentSidebarKey(owner)]: {
      projects: [...now.projects, agents ? { ...project, agents } : project],
      sessionProject: { ...Object.fromEntries(filed), ...now.sessionProject }
    }
  })
}
