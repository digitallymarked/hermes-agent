import { useStore } from '@nanostores/react'
import { useEffect, useMemo, useState } from 'react'

import type { SessionInfo } from '@/hermes'
import { sessionMatchesSearch } from '@/lib/session-search'
import { $hiddenSidebarAgents } from '@/store/agent-sidebar-preferences'
import { $portalAgentProjects } from '@/store/portal-projects'
import { $chatProcesses } from '@/store/running-processes'
import { $sessionDotStateById, type SessionDotState } from '@/store/session-dot-state'
import { $removedSessionIds } from '@/store/session-removal'
import { $settleMarks, canSettle, noteListed, noteWoken, withMarks } from '@/store/session-settled'
import { $unreadWriteGuard, guardedUnread } from '@/store/session-unread-remote'

import { effectivePortalOrdering, filterPortalSessions, sortPortalSessions } from '../portal/portal-session-filter'
import { sessionRowKey } from '../simplified-session-identity'
import { ambiguousSessionIds } from '../simplified-session-model'
import type { useAgentSidebar } from '../use-agent-sidebar'
import { sessionAgentKey } from '../use-simplified-agents'

import { arrangeInbox, isLive } from './inbox-model'
import { projectChoices, useProjectPages, useRowProjects } from './inbox-projects'
import type { PickKind } from './use-inbox-selection'

type AgentSidebar = ReturnType<typeof useAgentSidebar>

/** The Inbox's chats: the sidebar's own, with what is known of their settling, the settled ones it has read, and the
 *  chosen project's pages. A search has its hits, and the settled chats that match. */
function useInboxRows({ query, rows, showArchived }: AgentSidebar, pageRows: readonly SessionInfo[]): SessionInfo[] {
  const marks = useStore($settleMarks)
  const removed = useStore($removedSessionIds)
  const typed = query.trim()

  return useMemo(() => {
    if (showArchived) {
      return rows
    }

    const listed = new Set(rows.map(row => sessionRowKey(row)))
    const paged = typed ? [] : pageRows.filter(row => !row.archived && !listed.has(sessionRowKey(row)))

    return withMarks([...paged, ...rows], marks).filter(
      row =>
        !removed.has(row.id) &&
        !removed.has(sessionRowKey(row)) &&
        (!typed || listed.has(sessionRowKey(row)) || sessionMatchesSearch(row, typed))
    )
  }, [marks, pageRows, removed, rows, showArchived, typed])
}

/** A chat's state as its row paints it. */
function useStateOf(): (row: SessionInfo) => SessionDotState {
  const dots = useStore($sessionDotStateById)
  const guard = useStore($unreadWriteGuard)

  return row => dots[row.id] ?? (guardedUnread(row, guard.get(row.id)) ? 'unread' : 'idle')
}

/** What the Inbox lists now: the chats of the chosen project or of all, by section. */
export function useInboxView(sidebar: AgentSidebar) {
  const { agents, all, dotStates, query, shared, showArchived } = sidebar
  const allProjects = useStore($portalAgentProjects)
  const hiddenAgents = useStore($hiddenSidebarAgents)
  const searching = Boolean(query.trim())
  const stateOf = useStateOf()
  const [projectKey, setProjectKey] = useState<null | string>(null)

  const choices = useMemo(() => projectChoices(agents.agents, allProjects), [agents.agents, allProjects])
  const chosen = choices.find(choice => choice.key === projectKey)
  const pages = useProjectPages(chosen)
  const rows = useInboxRows(sidebar, pages.rows)
  // A branch is filed with its parent, which a search need not have found.
  const known = useMemo(() => (searching ? [...rows, ...all] : rows), [all, rows, searching])
  const projects = useRowProjects(known, agents, choices)

  const ambiguousIds = useMemo(
    () => ambiguousSessionIds([...all, ...rows], agents.owner ?? undefined),
    [agents.owner, all, rows]
  )

  const isPinned = (row: SessionInfo) => !showArchived && (Boolean(row.pinned) || shared.pinnedIds.has(sessionRowKey(row)))

  const inScope = (row: SessionInfo) => {
    // A search can find a chat without saying where it is filed: it is listed, not hidden.
    const unfiled = searching && !row.provisional && row.project_id === undefined
    const found = projects.get(sessionRowKey(row))

    return !chosen || found === chosen || (unfiled && !found)
  }

  const listed = rows.filter(
    row => inScope(row) && (searching || !hiddenAgents.includes(sessionAgentKey(row, agents.owner)))
  )

  const visible = sortPortalSessions(
    filterPortalSessions(
      listed.filter(row => searching || showArchived || (!isPinned(row) && !row.settled_at)),
      searching || showArchived ? [] : sidebar.statusFilter,
      dotStates,
      sidebar.hideMessaging
    ),
    sidebar.ordering,
    dotStates,
    undefined,
    sidebar.turnActivity
  )

  const shelved = searching || showArchived ? [] : listed.filter(row => row.settled_at && !isPinned(row))
  const shown = [...visible, ...shelved]
  const processesOf = useStore($chatProcesses)
  const awake = shelved.filter(row => isLive(stateOf(row)))

  useEffect(() => noteWoken(awake), [awake])
  useEffect(() => noteListed(sidebar.rows), [sidebar.rows])

  return {
    ambiguousIds,
    choices,
    chosen,
    /** What can be done with a chat now, null for nothing. */
    kindOf: (row: SessionInfo): null | PickKind => {
      if (!canSettle(row) || isPinned(row) || ambiguousIds.has(row.id) || isLive(stateOf(row))) {
        return null
      }

      return row.settled_at ? 'settled' : 'open'
    },
    /** The chosen project's own pages, while they are what the list goes on with. */
    pages: chosen && !searching && !showArchived ? pages : null,
    pinned: sidebar.pinned.filter(inScope),
    projects,
    rows,
    searching,
    sections: arrangeInbox(shown, stateOf, effectivePortalOrdering(sidebar.ordering) === 'updated' ? row => processesOf(row).news?.at ?? 0 : undefined),
    setProjectKey,
    /** The chats that the filters leave, settled ones included. */
    shown,
    visible
  }
}

export type InboxView = ReturnType<typeof useInboxView>
