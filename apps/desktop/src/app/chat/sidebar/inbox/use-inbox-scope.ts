import { useEffect, useMemo } from 'react'

import type { SessionInfo } from '@/hermes'
import { $inboxSettledProjects } from '@/store/chat-inbox'
import { settledKey } from '@/store/session-settled'

import { sessionRowKey } from '../simplified-session-identity'

import { rowProjectKey, useRowProjects, useSettledProjects, type useShownProjects } from './use-inbox-projects'
import type { InboxSidebarLists } from './use-inbox-sidebar'

/** What the list is narrowed to: the shown projects, the chats to pick from, and where each is filed. */
export function useInboxScope(sidebar: InboxSidebarLists, shown: ReturnType<typeof useShownProjects>) {
  const { agents, all, query, rows, settled, shared } = sidebar
  const searching = Boolean(query.trim())
  const keys = shown?.keys
  // One project names itself in the header; with several, each row says which it is in. A project shared
  // between agents is one project, with a copy for each of them.
  const only = shown?.projects.length === 1 ? shown.projects[0] : null

  // A search finds the project's older chats itself; its loaded page holds ones that do not match.
  const older = searching ? undefined : shown?.rows
  const pool = useMemo(() => {
    const listed = new Set(rows.map(row => sessionRowKey(row)))

    return [
      ...rows,
      ...(older ?? []).filter(row => !shared.settledKeys.has(settledKey(row)) && !listed.has(sessionRowKey(row)))
    ]
  }, [older, rows, shared.settledKeys])

  // A branch is filed with its parent, which a search may not have matched.
  const filed = useMemo(() => [...(searching ? all : []), ...pool, ...settled], [all, pool, searching, settled])
  const projects = useRowProjects(filed, agents.agents, agents.owner)
  const settledProjects = useSettledProjects(sidebar, projects)
  // Settled projects have no active chat: their settled ones are what there is to show.
  const allSettled = Boolean(shown?.items.every(item => settledProjects.has(rowProjectKey(item))))
  const inScope = (row: SessionInfo) => {
    const found = projects.get(sessionRowKey(row))

    return !keys || (found && keys.has(rowProjectKey(found)))
  }

  useEffect(() => $inboxSettledProjects.set(settledProjects), [settledProjects])

  return { allSettled, inScope, keys, older, only, pool, projects, searching, settledProjects }
}
