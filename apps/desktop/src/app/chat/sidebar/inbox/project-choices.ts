import { qualifiedAgentLabel } from '@/lib/machine-label'
import { searchFold } from '@/lib/text'
import { agentSidebarKey } from '@/store/agent-sidebar-preferences'
import type { InboxProject } from '@/store/chat-inbox'
import { machineOrderKey } from '@/store/portal-agent-order'
import {
  type AgentPortalProjects,
  agentPortalProjectsFor,
  type PortalProject,
  portalProjectCacheKey
} from '@/store/portal-projects'
import { portalOwnersOnConnection } from '@/store/portal-projects-sync'

import { backendProfileOf, isSharedProject } from '../portal/portal-share-agents'
import { agentOwner, type SimplifiedAgent } from '../use-simplified-agents'

import type { RowProject } from './use-inbox-projects'

/** A project on its host, which stays the same one as agents come to share it or leave it. */
export const hostProjectKey = ({ owner, project }: RowProject): string =>
  JSON.stringify([machineOrderKey(owner.connectionId), project.id])

/** One project as the list shows it. A project its host shares between agents is a single one, whichever
 *  agent's copy names it; the same id on another host, or in a project one agent keeps to itself, is another. */
export const listedProjectKey = (copy: RowProject): string =>
  isSharedProject(copy.project) ? hostProjectKey(copy) : portalProjectCacheKey(copy.owner, copy.project.id)

/** Whether an agent is among those that share a project. */
export const hasProject = (owner: InboxProject['owner'], { agents = [] }: Pick<PortalProject, 'agents'>): boolean =>
  agents.some(name => name.toLowerCase() === backendProfileOf(owner).toLowerCase())

/** The agents that share a project by the word of one of its copies, and have none here themselves. */
export const agentsWithoutCopy = (copies: readonly RowProject[]): InboxProject['owner'][] =>
  [...new Set(copies.flatMap(({ project }) => project.agents ?? []))]
    .filter(name => !copies.some(({ owner }) => hasProject(owner, { agents: [name] })))
    .map(profile => ({ connectionId: copies[0].owner.connectionId, profile }))

/** A project as each agent that has it lists it: one copy, or one per agent of a shared project. It is shared where any
 *  of them says so: another's list can be from before that. What is said of the project as a whole, and done to it, goes
 *  by the first: the copy of `defaultAgent` (an `agentSidebarKey`), else of the agent it was chosen by. */
export function projectCopies(
  all: Record<string, AgentPortalProjects>,
  { from, owner, projectId }: InboxProject,
  defaultAgent?: string
): RowProject[] {
  const copyOf = (agent: InboxProject['owner']): RowProject[] => {
    const project = agentPortalProjectsFor(all, agent).projects.find(item => item.id === projectId && !item.archived)

    return project ? [{ owner: agent, project }] : []
  }

  const [own] = [...copyOf(owner), ...(from ? copyOf(from) : [])]
  const copies = own ? portalOwnersOnConnection(owner, own.project.agents).flatMap(copyOf) : []

  if (!copies.some(({ project }) => isSharedProject(project))) {
    return own ? [own] : []
  }

  const rank = (copy: RowProject) => [agentSidebarKey(owner), defaultAgent].lastIndexOf(agentSidebarKey(copy.owner))

  return copies.toSorted((a, b) => rank(b) - rank(a))
}

export interface ProjectChoice {
  /** Who has it, where another project has the same name. */
  agents: string | undefined
  /** Who has it, for a search. */
  foundBy: string
  /** `listedProjectKey` */
  key: string
  name: string
  target: InboxProject
  /** Set where another one has the same agents too: its folder, or else when it was made, tells them apart. */
  twin: Pick<PortalProject, 'createdAt' | 'path'> | undefined
}

export const repeats = (all: readonly string[], one: string): boolean => all.indexOf(one) !== all.lastIndexOf(one)

/** Every project of every agent: the filter is the way to a project with no chat on screen. A shared project is
 *  listed once. */
export function projectChoices(
  agents: readonly SimplifiedAgent[],
  all: Record<string, AgentPortalProjects>
): ProjectChoice[] {
  const choices = new Map<string, { agents: string[]; project: PortalProject; target: InboxProject }>()
  const machines = new Set(agents.map(agent => agent.gateway)).size

  for (const agent of agents) {
    const owner = agentOwner(agent)

    for (const project of agentPortalProjectsFor(all, owner).projects) {
      if (!project.archived) {
        const key = listedProjectKey({ owner, project })
        const choice = choices.get(key) ?? { agents: [], project, target: { owner, projectId: project.id } }

        choice.agents.push(machines > 1 ? qualifiedAgentLabel(agent.label, agent.gateway) : agent.label)
        choices.set(key, choice)
      }
    }
  }

  const names = [...choices.values()].map(({ project }) => project.name)
  const both = ({ agents: theirs, project }: { agents: string[]; project: PortalProject }) =>
    JSON.stringify([project.name, theirs])
  const taken = [...choices.values()].map(both)

  return [...choices].map(([key, choice]) => ({
    agents: repeats(names, choice.project.name) ? choice.agents.join(', ') : undefined,
    foundBy: choice.agents.join(' '),
    key,
    name: choice.project.name,
    target: choice.target,
    twin: repeats(taken, both(choice)) ? choice.project : undefined
  }))
}

/** The chosen project, then the ones with a loaded chat by the latest (`activity`, by key), then the others by name. */
export function orderProjects(
  choices: readonly ProjectChoice[],
  activity: ReadonlyMap<string, number>,
  chosen?: string
): ProjectChoice[] {
  const lastActive = ({ key }: ProjectChoice) => activity.get(key) ?? 0

  return choices.toSorted(
    (a, b) =>
      Number(b.key === chosen) - Number(a.key === chosen) ||
      lastActive(b) - lastActive(a) ||
      a.name.localeCompare(b.name, undefined, { numeric: true })
  )
}

const fold = (text: string) => searchFold(text.normalize('NFD').replace(/\p{M}/gu, ''))

/** The projects with every word of `query` somewhere in their name or their agents'. The ones with a word that begins
 *  with each come first; otherwise the order stays. */
export function matchProjects(choices: readonly ProjectChoice[], query: string): ProjectChoice[] {
  const typed = fold(query).split(/\s+/).filter(Boolean)
  const begins: ProjectChoice[] = []
  const contains: ProjectChoice[] = []

  for (const choice of choices) {
    const text = fold(`${choice.name} ${choice.foundBy}`)
    const words = text.split(/[^\p{L}\p{N}]+/u)

    if (typed.every(part => words.some(word => word.startsWith(part)))) {
      begins.push(choice)
    } else if (typed.every(part => text.includes(part))) {
      contains.push(choice)
    }
  }

  return [...begins, ...contains]
}
