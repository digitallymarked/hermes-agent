import { useStore } from '@nanostores/react'
import { useEffect, useMemo } from 'react'

import type { SessionInfo } from '@/hermes'
import { agentSidebarKey, type AgentSidebarOwner } from '@/store/agent-sidebar-preferences'
import { type InboxProject } from '@/store/chat-inbox'
import {
  $portalAgentProjects,
  $portalLocalProjectSessions,
  $portalOptimisticSessionProject,
  $portalProjectBackendSupport,
  $portalProjectSessions,
  agentPortalProjectsFor,
  backendProjectOwnerMapForAgent,
  ownerSupportsProjectMembership,
  type PortalProject,
  portalProjectCacheKey
} from '@/store/portal-projects'
import { fetchLocalPortalProjectSessions, portalProjectSessionsEntry } from '@/store/portal-projects-local'
import { fetchPortalProjectSessions, loadMorePortalProjectSessions } from '@/store/portal-projects-sync'
import { $removedSessionIds } from '@/store/session-removal'

import { resolveAgentProjectSessions } from '../portal/portal-sidebar'
import { sessionRowKey } from '../simplified-session-identity'
import { agentOwner, sessionAgentKey, type SimplifiedAgent } from '../use-simplified-agents'

import { listedProjectKey, projectCopies } from './project-choices'

export interface RowProject {
  owner: AgentSidebarOwner
  project: PortalProject
}

/** A project's identity across agents: its id is unique only to its owner. */
export const rowProjectKey = ({ owner, project }: RowProject) => portalProjectCacheKey(owner, project.id)

/** The project each chat belongs to, by the same rules that filed it under a folder before: an explicit
 *  assignment first, then its working folder. Chats in no project are absent. */
export function resolveRowProjects(
  rows: readonly SessionInfo[],
  agents: readonly SimplifiedAgent[],
  ambientOwner: null | string,
  all = $portalAgentProjects.get(),
  cache = $portalProjectSessions.get(),
  optimisticMap = $portalOptimisticSessionProject.get(),
  support = $portalProjectBackendSupport.get()
): ReadonlyMap<string, RowProject> {
  const owners = new Map(agents.map(agent => [agentSidebarKey(agentOwner(agent)), agentOwner(agent)]))
  const byOwner = new Map<string, SessionInfo[]>()

  for (const row of rows) {
    const key = sessionAgentKey(row, ambientOwner)
    const owned = byOwner.get(key)

    if (owned) {
      owned.push(row)
    } else {
      byOwner.set(key, [row])
    }
  }

  const found = new Map<string, RowProject>()

  for (const [key, owned] of byOwner) {
    const owner = owners.get(key)

    if (!owner) {
      continue
    }

    const entry = agentPortalProjectsFor(all, owner)
    const active = new Map(entry.projects.filter(item => !item.archived).map(item => [item.id, item]))
    const { map } = resolveAgentProjectSessions(
      entry,
      owned,
      backendProjectOwnerMapForAgent(cache, owner, new Set(active.keys())),
      { backendSupportsProjectId: ownerSupportsProjectMembership(owner, owned, support), optimisticMap, owner }
    )

    for (const row of owned) {
      const project = active.get(map.get(row.id) ?? '')

      if (project) {
        found.set(sessionRowKey(row), { owner, project })
      }
    }
  }

  return found
}

export function useRowProjects(
  rows: readonly SessionInfo[],
  agents: readonly SimplifiedAgent[],
  ambientOwner: null | string
): ReadonlyMap<string, RowProject> {
  const all = useStore($portalAgentProjects)
  const cache = useStore($portalProjectSessions)
  const optimisticMap = useStore($portalOptimisticSessionProject)
  const support = useStore($portalProjectBackendSupport)

  return useMemo(
    () => resolveRowProjects(rows, agents, ambientOwner, all, cache, optimisticMap, support),
    [agents, all, ambientOwner, cache, optimisticMap, rows, support]
  )
}

/** The projects the list is narrowed to: their older chats load here, a page at a time. Null when none. */
export function useShownProjects(shown: readonly InboxProject[]) {
  const all = useStore($portalAgentProjects)
  const cache = useStore($portalProjectSessions)
  const localCache = useStore($portalLocalProjectSessions)
  const removed = useStore($removedSessionIds)

  // Every agent's copy of each project shown: a chat is filed in its own agent's copy.
  const items = useMemo(
    () => [
      ...new Map(shown.flatMap(pick => projectCopies(all, pick)).map(item => [rowProjectKey(item), item])).values()
    ],
    [all, shown]
  )

  // One entry per project: a shared one stands once, with the copy of each of its agents.
  const projects = useMemo(() => {
    const byProject = new Map<string, RowProject[]>()

    for (const item of items) {
      byProject.set(listedProjectKey(item), [...(byProject.get(listedProjectKey(item)) ?? []), item])
    }

    return [...byProject.values()]
  }, [items])

  const reads = items.map(item => `${rowProjectKey(item)}\0${item.project.backend ? 'backend' : 'local'}`).join('\n')

  useEffect(() => {
    for (const { owner, project } of items) {
      void (project.backend
        ? fetchPortalProjectSessions(owner, project.id)
        : fetchLocalPortalProjectSessions(owner, project.id))
    }
    // `reads` names every owner and project; the objects themselves are new on every pick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reads])

  if (items.length === 0) {
    return null
  }

  const entries = items.map(item => ({
    ...item,
    entry: portalProjectSessionsEntry(item.project, item.owner, cache, localCache)
  }))

  const paged = entries.filter(({ entry, project }) => project.backend && entry?.hasMore)

  return {
    hasMore: paged.length > 0,
    items,
    keys: new Set(items.map(rowProjectKey)),
    projects,
    loadMore: () => Promise.all(paged.map(({ owner, project }) => loadMorePortalProjectSessions(owner, project.id))),
    loading: entries.some(({ entry }) => entry?.loading || entry?.loadingMore),
    rows: entries.flatMap(({ entry }) =>
      (entry?.sessions ?? []).filter(row => !row.archived && !row.hidden && !removed.has(row.id))
    ),
    total: entries.reduce((sum, { entry }) => sum + (entry?.sessionCount ?? 0), 0)
  }
}
