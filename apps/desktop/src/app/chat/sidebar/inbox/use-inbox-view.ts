import { useStore } from '@nanostores/react'
import { useEffect, useMemo, useState } from 'react'

import type { SessionInfo } from '@/hermes'
import { sessionMatchesSearch } from '@/lib/session-search'
import { useStoreSelector } from '@/lib/use-session-slice'
import { $hiddenSidebarAgents } from '@/store/agent-sidebar-preferences'
import { $heldDrafts } from '@/store/composer'
import { $settledShelfOpen, $workingDockOpen } from '@/store/inbox-view'
import { $portalAgentProjects } from '@/store/portal-projects'
import { $chatProcesses } from '@/store/running-processes'
import { $selectedStoredSessionId } from '@/store/session'
import { $sessionDotStateById, type SessionDotState } from '@/store/session-dot-state'
import { $removedSessionIds } from '@/store/session-removal'
import {
  $settleMarks,
  canSettle,
  holdsPin,
  noteListed,
  noteWoken,
  withMarks,
  withOwnMarks
} from '@/store/session-settled'
import { $sessionTiles } from '@/store/session-states'
import { $unreadWriteGuard, guardedUnread } from '@/store/session-unread-remote'

import { byChatActivity } from '../portal/agent-chat-order'
import { effectivePortalOrdering, filterPortalSessions, sortPortalSessions } from '../portal/portal-session-filter'
import { sessionRowKey } from '../simplified-session-identity'
import { ambiguousSessionIds } from '../simplified-session-model'
import type { useAgentSidebar } from '../use-agent-sidebar'
import { sessionAgentKey } from '../use-simplified-agents'

import { isUnsent, useInboxDrafts } from './inbox-drafts'
import { arrangeInbox, isLive } from './inbox-model'
import { projectChoices, useProjectPages, useRowProjects } from './inbox-projects'
import type { PickKind } from './use-inbox-selection'

type AgentSidebar = ReturnType<typeof useAgentSidebar>

/** The Inbox's chats: the sidebar's own, with what is known of their settling, the settled ones it has read, and the
 *  chosen project's pages. A search has its hits, and the settled chats that match. */
function useInboxRows(
  { query, rows, showArchived, turnActivity }: AgentSidebar,
  pageRows: readonly SessionInfo[]
): SessionInfo[] {
  const marks = useStore($settleMarks)
  const removed = useStore($removedSessionIds)
  const typed = query.trim()

  return useMemo(() => {
    if (showArchived) {
      return rows.filter(row => !row.provisional)
    }

    const listed = new Set(rows.map(row => sessionRowKey(row)))
    const paged = typed ? [] : pageRows.filter(row => !row.archived && !listed.has(sessionRowKey(row)))

    return withMarks([...rows, ...paged], marks, typed ? undefined : byChatActivity(turnActivity)).filter(
      row =>
        !row.provisional &&
        !removed.has(row.id) &&
        !removed.has(sessionRowKey(row)) &&
        (!typed || listed.has(sessionRowKey(row)) || sessionMatchesSearch(row, typed))
    )
  }, [marks, pageRows, removed, rows, showArchived, turnActivity, typed])
}

/** A chat's state as its row paints it. */
function useStateOf(): (row: SessionInfo) => SessionDotState {
  const dots = useStore($sessionDotStateById)
  const guard = useStore($unreadWriteGuard)

  return row => dots[row.id] ?? (guardedUnread(row, guard.get(row.id)) ? 'unread' : 'idle')
}

/** The chats something was sent in, and those that only hold a draft. One with neither has no card while it is open. */
function useSentRows(all: SessionInfo[], stateOf: (row: SessionInfo) => SessionDotState) {
  const held = useStore($heldDrafts)
  const selected = useStore($selectedStoredSessionId)
  const inTabs = useStoreSelector($sessionTiles, tiles => tiles.map(tile => tile.storedSessionId).join('\n'))
  const resting = all.filter(row => isUnsent(row) && !isLive(stateOf(row)))
  const restingIds = resting.map(row => row.id).join('\n')

  return useMemo(() => {
    const open = new Set([...inTabs.split('\n'), selected])
    const ids = new Set(restingIds.split('\n').filter(id => held[id] || open.has(id)))

    return {
      rows: ids.size > 0 ? all.filter(row => !ids.has(row.id)) : all,
      unsent: all.filter(row => ids.has(row.id) && held[row.id])
    }
  }, [all, held, inTabs, restingIds, selected])
}

/** What the Inbox lists now: the chats of the chosen project or of all, by section. */
export function useInboxView(sidebar: AgentSidebar) {
  const { agents, all, dotStates, query, shared, showArchived } = sidebar
  const allProjects = useStore($portalAgentProjects)
  const hiddenAgents = useStore($hiddenSidebarAgents)
  const searching = Boolean(query.trim())
  const stateOf = useStateOf()
  const marks = useStore($settleMarks)
  const workingOpen = useStore($workingDockOpen)
  const settledOpen = useStore($settledShelfOpen)
  const [projectKey, setProjectKey] = useState<null | string>(null)

  const choices = useMemo(() => projectChoices(agents.agents, allProjects), [agents.agents, allProjects])
  const chosen = choices.find(choice => choice.key === projectKey)
  const pages = useProjectPages(chosen)
  const { rows, unsent: unsentRows } = useSentRows(useInboxRows(sidebar, pages.rows), stateOf)
  const unsent = useInboxDrafts(unsentRows)
  // A branch is filed with its parent, which a search need not have found.
  const known = useMemo(() => [...rows, ...(searching ? all : []), ...unsent], [all, rows, searching, unsent])
  const projects = useRowProjects(known, agents, choices)

  const ambiguousIds = useMemo(
    () => ambiguousSessionIds([...all, ...rows], agents.owner ?? undefined),
    [agents.owner, all, rows]
  )

  const inScope = (row: SessionInfo) => {
    // A search can find a chat without saying where it is filed: it is listed, not hidden.
    const unfiled = searching && !row.provisional && row.project_id === undefined
    const found = projects.get(sessionRowKey(row))

    return !chosen || found === chosen || (unfiled && !found)
  }

  // The lists are told of the pins that count here.
  const pinnedIds = useMemo(() => {
    const off = new Set(rows.filter(row => !holdsPin(row, marks)).map(row => sessionRowKey(row)))

    return off.size > 0 ? new Set([...shared.pinnedIds].filter(key => !off.has(key))) : shared.pinnedIds
  }, [marks, rows, shared.pinnedIds])

  const isPinned = (row: SessionInfo) =>
    !showArchived && (Boolean(row.pinned) || shared.pinnedIds.has(sessionRowKey(row))) && holdsPin(row, marks)

  const pinned = withOwnMarks(sidebar.pinned, marks).filter(row => inScope(row) && isPinned(row))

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

  const drafts = unsent.filter(
    row =>
      !showArchived &&
      inScope(row) &&
      (searching
        ? sessionMatchesSearch(row, query.trim())
        : sidebar.statusFilter.length === 0 && !hiddenAgents.includes(sessionAgentKey(row, agents.owner)))
  )

  const shelved = searching || showArchived ? [] : listed.filter(row => row.settled_at && !isPinned(row))
  const processesOf = useStore($chatProcesses)
  const byActivity = effectivePortalOrdering(sidebar.ordering) === 'updated'

  const sections = arrangeInbox(
    [...visible, ...shelved],
    stateOf,
    byActivity ? row => processesOf(row).news?.at ?? 0 : undefined
  )

  const awake = shelved.filter(row => isLive(stateOf(row)))

  useEffect(() => noteWoken(awake), [awake])
  useEffect(() => noteListed(sidebar.rows), [sidebar.rows])

  const inSight = searching
    ? visible
    : [...pinned, ...sections.chats, ...(workingOpen ? sections.working : []), ...(settledOpen ? sections.settled : [])]

  return {
    ambiguousIds,
    /** Whether a chat can be settled or reopened now: it neither runs nor waits for the user. */
    canMove: (row: SessionInfo) =>
      canSettle(row) && !shared.pinPending(row) && !ambiguousIds.has(row.id) && !isLive(stateOf(row)),
    choices,
    chosen,
    drafts,
    /** The chats that have a card now. */
    inSight,
    isPinned,
    /** Which chats can be selected together, null for a chat that cannot be. */
    kindOf: (row: SessionInfo): null | PickKind => (canSettle(row) ? (row.settled_at ? 'settled' : 'open') : null),
    /** The chosen project's own pages, while they are what the list goes on with. */
    pages: chosen && !searching && !showArchived ? pages : null,
    pinned,
    pinnedIds,
    projects,
    rows,
    searching,
    sections,
    setProjectKey,
    visible
  }
}

export type InboxView = ReturnType<typeof useInboxView>
