import { useMemo } from 'react'

import type { SessionInfo } from '@/hermes'
import { settledKey } from '@/store/session-settled'

import { sessionRowKey } from '../simplified-session-identity'
import { ambiguousSessionIds } from '../simplified-session-model'

import { rowProjectKey, useRowProjects, useSettledProjects, type useShownProjects } from './use-inbox-projects'
import type { InboxSidebarLists } from './use-inbox-sidebar'

/** What the list is narrowed to: the shown project, the chats to pick from, and where each is filed. */
export function useInboxScope(sidebar: InboxSidebarLists, shown: ReturnType<typeof useShownProjects>) {
  const { agents, all, query, rows, settled, shared } = sidebar
  const searching = Boolean(query.trim())
  const keys = shown?.keys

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
  // The shelf and a project's own pages show chats the list does not have: one id for two is as ambiguous there.
  const ambiguousIds = useMemo(
    () => ambiguousSessionIds([...all, ...pool, ...settled], agents.owner ?? undefined),
    [agents.owner, all, pool, settled]
  )
  const projects = useRowProjects(filed, agents.agents, agents.owner)
  const settledProjects = useSettledProjects(sidebar, projects)
  // A settled project has no active chat: its settled ones are what there is to show.
  const allSettled = Boolean(shown?.copies.every(copy => settledProjects.has(rowProjectKey(copy))))
  const inScope = (row: SessionInfo) => {
    const found = projects.get(sessionRowKey(row))

    return !keys || (found && keys.has(rowProjectKey(found)))
  }

  // A search reads the project's chats for itself.
  const opening = !searching && Boolean(shown?.opening)
  // Until then an empty list does not mean that there is nothing.
  const reading = sidebar.loading || opening
  // No chat of the project is here to show meanwhile. A settled one has its shelf.
  const waiting = opening && ![...pool, ...(allSettled ? settled : [])].some(inScope)

  return {
    allSettled,
    ambiguousIds,
    inScope,
    keys,
    older,
    pool,
    projects,
    reading,
    searching,
    settledProjects,
    waiting
  }
}
