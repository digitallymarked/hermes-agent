import { useStore } from '@nanostores/react'
import { useCallback, useEffect, useMemo } from 'react'

import type { SessionInfo } from '@/hermes'
import { agentSidebarKey, type AgentSidebarOwner } from '@/store/agent-sidebar-preferences'
import { $inboxShowing, type InboxProject } from '@/store/chat-inbox'
import { $agentsNotListed } from '@/store/portal-project-delta'
import {
  $pendingPortalProjectForNewChat,
  $portalAgentProjects,
  $portalLocalProjectSessions,
  $portalOptimisticSessionProject,
  $portalProjectBackendSupport,
  $portalProjectSessions,
  agentPortalProjectsFor,
  backendProjectOwnerMapForAgent,
  clearPendingPortalProjectNewChat,
  isPortalOwnerRegistered,
  ownerSupportsProjectMembership,
  type PortalLocalProjectReads,
  portalOptimisticKey,
  type PortalProject,
  type PortalProjectBackendSessions,
  portalProjectCacheKey
} from '@/store/portal-projects'
import {
  fetchLocalPortalProjectSessions,
  hasUnreadLocalPortalChats,
  portalProjectSessionsEntry,
  retryLocalPortalProjectSessions
} from '@/store/portal-projects-local'
import {
  fetchPortalProjectSessions,
  loadMorePortalProjectSessions,
  syncPortalAgentProjects
} from '@/store/portal-projects-sync'
import { $selectedStoredSessionId, $sessions } from '@/store/session'

import { resolveAgentProjectSessions } from '../portal/portal-sidebar'
import { NEW_SESSION_DRAFT_ID } from '../provisional-chats'
import { sessionRowKey } from '../simplified-session-identity'
import { agentOwner, sessionAgentKey, type SimplifiedAgent } from '../use-simplified-agents'

import { agentsWithoutCopy, projectCopies } from './project-choices'

export interface RowProject {
  owner: AgentSidebarOwner
  project: PortalProject
}

/** A project's identity across agents: its id is unique only to its owner. */
export const rowProjectKey = ({ owner, project }: RowProject) => portalProjectCacheKey(owner, project.id)

/** The project each chat belongs to, whichever agent it is with: an explicit assignment first, then its working folder,
 *  then the project its gateway lists it in. Chats in no project are absent. */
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

/** One agent's copy of the shown project, with what has been read of its chats. */
interface ShownCopy extends RowProject {
  entry: PortalProjectBackendSessions | undefined
  /** Until its first page is in, it may have chats that nothing here knows of. */
  opening: boolean
}

/** Whether a copy's first page is asked for or about to be. The chats of a project that only this window has are read
 *  one by one. */
const isOpening = ({ owner, project }: RowProject, entry: ShownCopy['entry']): boolean =>
  project.backend
    ? !entry?.sessions && !entry?.failed && isPortalOwnerRegistered(owner)
    : Boolean(entry?.loading && !entry.sessions)

/** Its gateway has given no chat of it, and no word that it has none: the last read failed. Or a chat filed in it here
 *  could not be read. */
const isUnread = (
  { entry, opening, owner, project }: ShownCopy,
  localCache: Readonly<Record<string, PortalLocalProjectReads>>,
  loaded: readonly SessionInfo[]
): boolean =>
  project.backend
    ? !opening && !entry?.sessions?.length && entry?.failed !== false
    : hasUnreadLocalPortalChats(owner, project.id, localCache[portalProjectCacheKey(owner, project.id)], loaded)

/** The project the list is narrowed to: its older chats load here, a page at a time. Null when none. */
export function useShownProjects(shown: InboxProject | null, defaultAgent: string) {
  const all = useStore($portalAgentProjects)
  const cache = useStore($portalProjectSessions)
  const localCache = useStore($portalLocalProjectSessions)
  const loaded = useStore($sessions)
  const notListed = useStore($agentsNotListed)

  // Every agent's copy of it: a chat is filed in its own agent's copy.
  const copies = useMemo(
    () =>
      (shown ? projectCopies(all, shown, defaultAgent) : []).map((copy): ShownCopy => {
        const entry = portalProjectSessionsEntry(copy.project, copy.owner, cache, localCache)

        return { ...copy, entry, opening: isOpening(copy, entry) }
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

  const absent = agentsWithoutCopy(copies)

  // Where an agent does not list a project that it shares by the word of another, one of the two lists is out of date.
  useEffect(() => {
    if (absent.length > 0) {
      ;[...absent, ...copies.map(({ owner }) => owner)].forEach(agent => void syncPortalAgentProjects(agent))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [absent.map(agentSidebarKey).join('\n')])

  if (copies.length === 0) {
    return null
  }

  const paged = copies.filter(({ entry, project }) => project.backend && entry?.hasMore)
  const unread = copies.filter(copy => isUnread(copy, localCache, loaded))
  const lost = absent.filter(agent => notListed.has(agentSidebarKey(agent)))
  const failed = unread.length + lost.length > 0

  return {
    copies,
    /** The chats of some agent's copy could not be read, or not even whether it has one: `retry` asks for those again. */
    failed,
    hasMore: paged.length > 0,
    keys: new Set(copies.map(rowProjectKey)),
    loadMore: () => Promise.all(paged.map(({ owner, project }) => loadMorePortalProjectSessions(owner, project.id))),
    loading: copies.some(({ entry }) => entry?.loading || entry?.loadingMore),
    opening: copies.some(({ opening }) => opening),
    /** It may have chats that nothing here knows of: those, or an agent's that shares it and has yet to list it. */
    partial: failed || absent.length > 0,
    retry: () => {
      for (const { owner, project } of unread) {
        void (project.backend
          ? fetchPortalProjectSessions(owner, project.id, { force: true })
          : retryLocalPortalProjectSessions(owner, project.id))
      }

      lost.forEach(agent => void syncPortalAgentProjects(agent))
    },
    rows,
    total: copies.reduce((sum, { entry }) => sum + (entry?.sessionCount ?? 0), 0)
  }
}
