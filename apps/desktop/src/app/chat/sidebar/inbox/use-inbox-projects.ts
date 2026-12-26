import { useStore } from '@nanostores/react'
import { useCallback, useEffect, useMemo } from 'react'

import type { SessionInfo } from '@/hermes'
import { agentSidebarKey, type AgentSidebarOwner } from '@/store/agent-sidebar-preferences'
import { $inboxShowing, type InboxProject } from '@/store/chat-inbox'
import {
  $pendingPortalProjectForNewChat,
  $portalAgentProjects,
  $portalLocalProjectSessions,
  $portalOptimisticSessionProject,
  $portalProjectBackendSupport,
  $portalProjectSessions,
  type AgentPortalProjects,
  agentPortalProjectsFor,
  backendProjectOwnerMapForAgent,
  clearPendingPortalProjectNewChat,
  isPortalOwnerRegistered,
  mergePortalProjectView,
  ownerSupportsProjectMembership,
  type PortalLocalProjectReads,
  portalOptimisticKey,
  type PortalProject,
  type PortalProjectBackendSessions,
  portalProjectCacheKey
} from '@/store/portal-projects'
import { fetchLocalPortalProjectSessions, portalProjectSessionsEntry } from '@/store/portal-projects-local'
import {
  fetchPortalProjectSessions,
  loadMorePortalProjectSessions,
  sessionRowMatchesPortalOwner
} from '@/store/portal-projects-sync'
import { isProjectSettled } from '@/store/project-settled'
import { $selectedStoredSessionId } from '@/store/session'
import { $removedSessionIds } from '@/store/session-removal'
import { $archivedSessions } from '@/store/sidebar-archive'

import { isSharedProject } from '../portal/portal-share-agents'
import { isOwnerSessionPinned, resolveAgentProjectSessions } from '../portal/portal-sidebar'
import { NEW_SESSION_DRAFT_ID } from '../provisional-chats'
import { sessionRowKey } from '../simplified-session-identity'
import { agentKey, agentOwner, sessionAgentKey, type SimplifiedAgent } from '../use-simplified-agents'

import { listedProjectKey, projectCopies } from './project-choices'
import type { InboxSidebarLists } from './use-inbox-sidebar'

export interface RowProject {
  owner: AgentSidebarOwner
  project: PortalProject
}

/** A project's identity across agents: its id is unique only to its owner. */
export const rowProjectKey = ({ owner, project }: RowProject) => portalProjectCacheKey(owner, project.id)

/** The project each chat of one agent is filed in, by the chat's id. It is the one rule for what a project shows,
 *  what settling it puts away and what reopening it brings back: an explicit assignment first, then the chat's
 *  working folder, then the project its gateway `listed` it in. Chats in no project are absent. */
export function agentChatProjects(
  owner: AgentSidebarOwner,
  chats: readonly SessionInfo[],
  listed: ReadonlyMap<string, string>,
  all = $portalAgentProjects.get(),
  optimisticMap = $portalOptimisticSessionProject.get(),
  support = $portalProjectBackendSupport.get()
): ReadonlyMap<string, PortalProject> {
  const entry = agentPortalProjectsFor(all, owner)
  const active = new Map(entry.projects.filter(item => !item.archived).map(item => [item.id, item]))
  const { map } = resolveAgentProjectSessions(entry, chats, listed, {
    backendSupportsProjectId: ownerSupportsProjectMembership(owner, chats, support),
    optimisticMap,
    owner
  })

  return new Map(
    chats.flatMap(({ id }) => {
      const project = active.get(map.get(id) ?? '')

      return project ? [[id, project] as const] : []
    })
  )
}

/** The project each chat belongs to, whichever agent it is with. */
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

    const active = agentPortalProjectsFor(all, owner).projects.filter(item => !item.archived)
    const listed = backendProjectOwnerMapForAgent(cache, owner, new Set(active.map(item => item.id)))
    const filed = agentChatProjects(owner, owned, listed, all, optimisticMap, support)

    for (const row of owned) {
      const project = filed.get(row.id)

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
  const pending = useStore($pendingPortalProjectForNewChat)

  return useMemo(() => {
    // The draft of a project's New chat is filed there with its first message, whichever folder it is in.
    const filed = pending
      ? { ...optimisticMap, [portalOptimisticKey(pending.owner, NEW_SESSION_DRAFT_ID)]: pending.projectId }
      : optimisticMap

    return resolveRowProjects(rows, agents, ambientOwner, all, cache, filed, support)
  }, [agents, all, ambientOwner, cache, optimisticMap, pending, rows, support])
}

// A chat opened in its stead ends a project's New chat, as it does in the sidebar by agent. The next draft would
// otherwise be filed in that project too, also where a narrow window has no Inbox beside the chat by then.
$selectedStoredSessionId.listen(opened => {
  if (opened && $inboxShowing.get()) {
    clearPendingPortalProjectNewChat()
  }
})

/** The color of the project a chat is in. While the list is narrowed to one, it is the one on the strip: a new color is
 *  on every chat at once, where another agent's copy of the project has it only once that is read again. */
export function useProjectColor(projects: ReadonlyMap<string, RowProject>, shown: ReturnType<typeof useShownProjects>) {
  const [lead] = shown?.copies ?? []

  return useCallback(
    (row: SessionInfo) => (lead ?? projects.get(sessionRowKey(row)))?.project.color ?? null,
    [lead, projects]
  )
}

/** The chats among `rows` that are filed in this agent's copy of a project. */
export const filedIn = (copy: RowProject, rows: readonly SessionInfo[], projects: ReadonlyMap<string, RowProject>) =>
  rows.filter(row => {
    const found = projects.get(sessionRowKey(row))

    return found !== undefined && rowProjectKey(found) === rowProjectKey(copy)
  })

/** When each shared project was last settled, by `listedProjectKey`. An agent that joins it after has no mark of its own,
 *  and does not bring it back: the project is settled there too, until that agent has an open chat in it. */
function sharedMarks(
  agents: readonly SimplifiedAgent[],
  all: Record<string, AgentPortalProjects>
): ReadonlyMap<string, number> {
  const marks = new Map<string, number>()

  for (const agent of agents) {
    const owner = agentOwner(agent)

    for (const project of agentPortalProjectsFor(all, owner).projects) {
      if (project.settledAt !== undefined && isSharedProject(project)) {
        const key = listedProjectKey({ owner, project })
        marks.set(key, Math.max(project.settledAt, marks.get(key) ?? 0))
      }
    }
  }

  return marks
}

/** The projects that are settled, by `rowProjectKey`, each agent's copy of a shared one by itself. How many chats
 *  of one are open is counted as the sidebar by agent counts a folder's, with the settled ones put away. */
export function useSettledProjects(
  { agents, settled, shared }: InboxSidebarLists,
  projects: ReadonlyMap<string, RowProject>
): ReadonlySet<string> {
  const all = useStore($portalAgentProjects)
  const archived = useStore($archivedSessions)
  const cache = useStore($portalProjectSessions)
  const localCache = useStore($portalLocalProjectSessions)
  const optimisticMap = useStore($portalOptimisticSessionProject)
  const removedIds = useStore($removedSessionIds)
  const support = useStore($portalProjectBackendSupport)
  const { pinnedIds } = shared

  return useMemo(() => {
    const keys = new Set<string>()
    const marks = sharedMarks(agents.agents, all)

    for (const agent of agents.agents) {
      const owner = agentOwner(agent)
      const agentProjects = agentPortalProjectsFor(all, owner)
      const active = agentProjects.projects.filter(project => !project.archived)
      const marked = active
        .map(project => ({
          ...project,
          settledAt: project.settledAt ?? marks.get(listedProjectKey({ owner, project }))
        }))
        .filter(project => project.settledAt !== undefined)

      if (marked.length === 0) {
        continue
      }

      const rows = (agents.sessionsByAgent.get(agentKey(agent)) ?? []).filter(row => !row.provisional)
      const unpinned = rows.filter(row => !pinnedIds.has(sessionRowKey(row)))
      const putAway = settled.filter(row => sessionRowMatchesPortalOwner(row, owner))
      const agentView = {
        agentProjects,
        allAgentSessionsById: new Map(rows.map(row => [row.id, row])),
        archivedIds: new Set([...archived, ...putAway].map(row => row.id)),
        backendOwnerMap: backendProjectOwnerMapForAgent(cache, owner, new Set(active.map(project => project.id))),
        backendSupportsProjectId: ownerSupportsProjectMembership(owner, rows, support),
        optimisticMap,
        owner,
        removedIds,
        searching: false
      }

      for (const project of marked) {
        const copy = { owner, project }
        const { count } = mergePortalProjectView({
          ...agentView,
          backendEntry: portalProjectSessionsEntry(project, owner, cache, localCache),
          isPinned: (id, row) => isOwnerSessionPinned(pinnedIds, owner, id, row),
          loadedProjectSessions: filedIn(copy, unpinned, projects),
          project
        })

        if (isProjectSettled(project, { openChats: count, settledChats: filedIn(copy, putAway, projects) })) {
          keys.add(rowProjectKey(copy))
        }
      }
    }

    return keys
  }, [agents, all, archived, cache, localCache, optimisticMap, pinnedIds, projects, removedIds, settled, support])
}

/** One agent's copy of the shown project, with what has been read of its chats. */
interface ShownCopy extends RowProject {
  entry: PortalProjectBackendSessions | undefined
  /** Until its first page is in, it may have chats that nothing here knows of. */
  opening: boolean
}

/** Whether a copy's first page is asked for or about to be. The chats of a project that only this window has are read
 *  one by one, and again where that fails. */
function isOpening(
  { owner, project }: RowProject,
  entry: ShownCopy['entry'],
  reads?: PortalLocalProjectReads
): boolean {
  return project.backend
    ? !entry?.sessions && !entry?.failed && isPortalOwnerRegistered(owner)
    : Boolean((entry?.loading && !entry.sessions) || reads?.failedIds?.length)
}

/** Its gateway has given no chat of it, and no word that it has none: the last read failed. */
const isUnread = ({ entry, opening, project }: ShownCopy): boolean =>
  Boolean(project.backend) && !opening && !entry?.sessions?.length && entry?.failed !== false

/** The project the list is narrowed to: its older chats load here, a page at a time. Null when none. */
export function useShownProjects(shown: InboxProject | null, defaultAgent: string) {
  const all = useStore($portalAgentProjects)
  const cache = useStore($portalProjectSessions)
  const localCache = useStore($portalLocalProjectSessions)

  // Every agent's copy of it: a chat is filed in its own agent's copy.
  const copies = useMemo(
    () =>
      (shown ? projectCopies(all, shown, defaultAgent) : []).map((copy): ShownCopy => {
        const entry = portalProjectSessionsEntry(copy.project, copy.owner, cache, localCache)

        return { ...copy, entry, opening: isOpening(copy, entry, localCache[rowProjectKey(copy)]) }
      }),
    [all, cache, defaultAgent, localCache, shown]
  )
  const rows = useMemo(() => copies.flatMap(({ entry }) => entry?.sessions ?? []), [copies])
  // So a page is asked for again that the sidebar dropped because its project has changed.
  const asked = copies.filter(({ entry, opening, project }) => !project.backend || (opening && !entry?.loading))

  useEffect(() => {
    for (const { owner, project } of asked) {
      void (project.backend
        ? fetchPortalProjectSessions(owner, project.id)
        : fetchLocalPortalProjectSessions(owner, project.id))
    }
    // By name: the objects themselves are new with every list of projects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked.map(copy => `${rowProjectKey(copy)}\0${copy.project.backend ? 'backend' : 'local'}`).join('\n')])

  if (copies.length === 0) {
    return null
  }

  const paged = copies.filter(({ entry, project }) => project.backend && entry?.hasMore)
  const unread = copies.filter(isUnread)

  return {
    copies,
    /** The chats of some agent's copy could not be read: `retry` reads those again. */
    failed: unread.length > 0,
    hasMore: paged.length > 0,
    keys: new Set(copies.map(rowProjectKey)),
    loadMore: () => Promise.all(paged.map(({ owner, project }) => loadMorePortalProjectSessions(owner, project.id))),
    loading: copies.some(({ entry }) => entry?.loading || entry?.loadingMore),
    opening: copies.some(({ opening }) => opening),
    retry: () => {
      unread.forEach(({ owner, project }) => void fetchPortalProjectSessions(owner, project.id, { force: true }))
    },
    rows,
    total: copies.reduce((sum, { entry }) => sum + (entry?.sessionCount ?? 0), 0)
  }
}
