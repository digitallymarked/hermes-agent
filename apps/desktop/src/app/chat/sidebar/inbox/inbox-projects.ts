import { useStore } from '@nanostores/react'
import { useEffect, useMemo } from 'react'

import type { SessionInfo } from '@/hermes'
import { qualifiedAgentLabel } from '@/lib/machine-label'
import { agentSidebarKey, type AgentSidebarOwner } from '@/store/agent-sidebar-preferences'
import { machineOrderKey } from '@/store/portal-agent-order'
import { backendProjectOwnerMapForAgent } from '@/store/portal-project-owner-map'
import {
  $portalAgentProjects,
  $portalOptimisticSessionProject,
  $portalProjectBackendSupport,
  $portalProjectSessions,
  activePortalProjects,
  type AgentPortalProjects,
  agentPortalProjectsFor,
  isPortalOwnerRegistered,
  ownerSupportsProjectMembership,
  type PortalProject,
  portalProjectCacheKey
} from '@/store/portal-projects'
import { fetchPortalProjectSessions, loadMorePortalProjectSessions } from '@/store/portal-projects-sync'

import { isSharedProject } from '../portal/portal-share-agents'
import { resolveAgentProjectSessions } from '../portal/portal-sidebar'
import { sessionRowKey } from '../simplified-session-identity'
import { agentOwner, sessionAgentKey, type SimplifiedAgent, type useSimplifiedAgents } from '../use-simplified-agents'

type Agents = ReturnType<typeof useSimplifiedAgents>

/** One agent's copy of a project: a shared one has a copy per agent, and each chat is filed in its own agent's. */
interface ProjectCopy {
  owner: AgentSidebarOwner
  project: PortalProject
}

export interface ProjectChoice {
  copies: ProjectCopy[]
  key: string
  name: string
  /** The name, with its agents where another project has the same one. */
  label: string
}

const copyKey = ({ owner, project }: ProjectCopy) => portalProjectCacheKey(owner, project.id)

/** Every project of every agent, a shared one once, by name. */
export function projectChoices(
  agents: readonly SimplifiedAgent[],
  all: Record<string, AgentPortalProjects>
): ProjectChoice[] {
  const choices = new Map<string, { agents: string[]; copies: ProjectCopy[] }>()

  for (const agent of agents) {
    const owner = agentOwner(agent)

    for (const project of activePortalProjects(agentPortalProjectsFor(all, owner).projects)) {
      const copy = { owner, project }

      const key = isSharedProject(project)
        ? JSON.stringify([machineOrderKey(owner.connectionId), project.id])
        : copyKey(copy)

      const choice = choices.get(key) ?? { agents: [], copies: [] }
      choice.agents.push(qualifiedAgentLabel(agent.label, agent.gateway))
      choice.copies.push(copy)
      choices.set(key, choice)
    }
  }

  const names = [...choices.values()].map(({ copies }) => copies[0].project.name)

  return [...choices]
    .map(([key, { agents: theirs, copies }]) => {
      const { name } = copies[0].project
      const repeats = names.indexOf(name) !== names.lastIndexOf(name)

      return { copies, key, label: repeats ? `${name} (${theirs.join(', ')})` : name, name }
    })
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }))
}

/** The choice each chat is filed under, by `sessionRowKey`, by the rules of the sidebar by agent. */
export function useRowProjects(
  rows: readonly SessionInfo[],
  agents: Agents,
  choices: readonly ProjectChoice[]
): ReadonlyMap<string, ProjectChoice> {
  const all = useStore($portalAgentProjects)
  const cache = useStore($portalProjectSessions)
  const optimisticMap = useStore($portalOptimisticSessionProject)
  const support = useStore($portalProjectBackendSupport)

  return useMemo(() => {
    const byCopy = new Map(choices.flatMap(choice => choice.copies.map(copy => [copyKey(copy), choice] as const)))
    const byAgent = new Map<string, SessionInfo[]>()

    for (const row of rows) {
      const key = sessionAgentKey(row, agents.owner)
      const owned = byAgent.get(key) ?? []
      owned.push(row)
      byAgent.set(key, owned)
    }

    const found = new Map<string, ProjectChoice>()

    for (const agent of agents.agents) {
      const owner = agentOwner(agent)
      const owned = byAgent.get(agentSidebarKey(owner)) ?? []
      const entry = agentPortalProjectsFor(all, owner)
      const ids = new Set(activePortalProjects(entry.projects).map(project => project.id))

      const { map } = resolveAgentProjectSessions(entry, owned, backendProjectOwnerMapForAgent(cache, owner, ids), {
        backendSupportsProjectId: ownerSupportsProjectMembership(owner, owned, support),
        optimisticMap,
        owner
      })

      for (const row of owned) {
        const choice = byCopy.get(portalProjectCacheKey(owner, map.get(row.id) ?? ''))

        if (choice) {
          found.set(sessionRowKey(row), choice)
        }
      }
    }

    return found
  }, [agents, all, cache, choices, optimisticMap, rows, support])
}

/** The chosen project's own pages, which reach chats older than the loaded list. */
export function useProjectPages(choice: ProjectChoice | undefined) {
  const cache = useStore($portalProjectSessions)

  const copies = useMemo(
    () => (choice?.copies ?? []).filter(({ owner, project }) => project.backend && isPortalOwnerRegistered(owner)),
    [choice]
  )

  const entries = copies.map(copy => cache[copyKey(copy)])
  const more = copies.filter((_, index) => entries[index]?.hasMore)
  const rows = useMemo(() => copies.flatMap(copy => cache[copyKey(copy)]?.sessions ?? []), [cache, copies])
  const wanted = copies.map(copyKey).join('\n')

  const read = (force = false) =>
    copies.forEach(({ owner, project }) => void fetchPortalProjectSessions(owner, project.id, { force }))

  // By name: the copies are new objects with every read of the projects.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => read(), [wanted])

  return {
    failed: entries.some(entry => entry?.failed),
    hasMore: more.length > 0,
    loadMore: () => more.forEach(({ owner, project }) => void loadMorePortalProjectSessions(owner, project.id)),
    loading: entries.some(entry => entry?.loading || entry?.loadingMore),
    retry: () => read(true),
    rows
  }
}
