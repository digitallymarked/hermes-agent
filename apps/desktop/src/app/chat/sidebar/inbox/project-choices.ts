import type { InboxProject } from '@/store/chat-inbox'
import { machineOrderKey } from '@/store/portal-agent-order'
import { type AgentPortalProjects, agentPortalProjectsFor, portalProjectCacheKey } from '@/store/portal-projects'
import { portalOwnersOnConnection } from '@/store/portal-projects-sync'

import { isSharedProject } from '../portal/portal-share-agents'
import { agentOwner, type SimplifiedAgent } from '../use-simplified-agents'

import type { RowProject } from './use-inbox-projects'

/** One project as the list shows it. A project its host shares between agents is a single one, whichever
 *  agent's copy names it; the same id on another host, or in a project one agent keeps to itself, is another. */
export const listedProjectKey = ({ owner, project }: RowProject): string =>
  isSharedProject(project)
    ? JSON.stringify([machineOrderKey(owner.connectionId), project.id])
    : portalProjectCacheKey(owner, project.id)

/** A project as each agent that has it lists it: one copy, or one per agent of a shared project. */
export function projectCopies(
  all: Record<string, AgentPortalProjects>,
  { owner, projectId }: InboxProject
): RowProject[] {
  const copyOf = (agent: InboxProject['owner']): RowProject[] => {
    const project = agentPortalProjectsFor(all, agent).projects.find(item => item.id === projectId && !item.archived)

    return project ? [{ owner: agent, project }] : []
  }

  const [own] = copyOf(owner)

  return own && isSharedProject(own.project)
    ? portalOwnersOnConnection(owner, own.project.agents).flatMap(copyOf)
    : copyOf(owner)
}

/** Every project of every agent, settled ones included: the filter is the way to a project with no chat
 *  on screen. A shared project is listed once, and counts as settled once every agent has settled it. The
 *  agents are named only when two projects share a name. */
export function projectChoices(
  agents: readonly SimplifiedAgent[],
  all: Record<string, AgentPortalProjects>,
  settled: ReadonlySet<string>
) {
  const choices = new Map<string, { agents: string[]; copies: string[]; name: string; target: InboxProject }>()

  for (const agent of agents) {
    const owner = agentOwner(agent)

    for (const project of agentPortalProjectsFor(all, owner).projects) {
      if (!project.archived) {
        const key = listedProjectKey({ owner, project })
        const choice = choices.get(key) ?? {
          agents: [],
          copies: [],
          name: project.name,
          target: { owner, projectId: project.id }
        }

        choice.agents.push(agent.label)
        choice.copies.push(portalProjectCacheKey(owner, project.id))
        choices.set(key, choice)
      }
    }
  }

  const taken = [...choices.values()].map(choice => choice.name)

  return [...choices]
    .map(([key, choice]) => ({
      key,
      label:
        taken.indexOf(choice.name) !== taken.lastIndexOf(choice.name)
          ? `${choice.name} · ${choice.agents.join(', ')}`
          : choice.name,
      settled: choice.copies.every(copy => settled.has(copy)),
      target: choice.target
    }))
    .sort((a, b) => a.label.localeCompare(b.label))
}
