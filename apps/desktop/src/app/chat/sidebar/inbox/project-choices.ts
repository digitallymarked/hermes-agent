import type { InboxProject } from '@/store/chat-inbox'
import { type AgentPortalProjects, agentPortalProjectsFor, portalProjectCacheKey } from '@/store/portal-projects'

import { agentOwner, type SimplifiedAgent } from '../use-simplified-agents'

/** Every project of every agent, settled ones included: the filter is the way to a project with no chat
 *  on screen. The agent is named only when two projects share a name. */
export function projectChoices(
  agents: readonly SimplifiedAgent[],
  all: Record<string, AgentPortalProjects>,
  settled: ReadonlySet<string>
) {
  const choices = new Map<string, { agent: string; name: string; target: InboxProject }>()

  for (const agent of agents) {
    const owner = agentOwner(agent)

    for (const project of agentPortalProjectsFor(all, owner).projects) {
      if (!project.archived) {
        choices.set(portalProjectCacheKey(owner, project.id), {
          agent: agent.label,
          name: project.name,
          target: { owner, projectId: project.id }
        })
      }
    }
  }

  const taken = [...choices.values()].map(choice => choice.name)

  return [...choices]
    .map(([key, { agent, name, target }]) => ({
      key,
      label: taken.indexOf(name) !== taken.lastIndexOf(name) ? `${name} · ${agent}` : name,
      settled: settled.has(key),
      target
    }))
    .sort((a, b) => a.label.localeCompare(b.label))
}
