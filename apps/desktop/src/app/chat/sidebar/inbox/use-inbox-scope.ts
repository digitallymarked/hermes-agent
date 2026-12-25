import { useStore } from '@nanostores/react'
import { useMemo } from 'react'

import type { SessionInfo } from '@/hermes'
import { $settledHasMore } from '@/store/session-settled'

import { sessionRowKey } from '../simplified-session-identity'
import { ambiguousSessionIds } from '../simplified-session-model'

import { rowProjectKey, useRowProjects, useSettledProjects, type useShownProjects } from './use-inbox-projects'
import type { InboxSidebarLists } from './use-inbox-sidebar'

/** What the list is narrowed to: the shown project, where each chat is filed, and what is known of what it holds. */
export function useInboxScope(sidebar: InboxSidebarLists, shown: ReturnType<typeof useShownProjects>) {
  const { agents, all, filtering, query, rows, settled } = sidebar
  const settledHasMore = useStore($settledHasMore)
  const searching = Boolean(query.trim())
  const keys = shown?.keys

  // A branch is filed with its parent, which a search may not have matched.
  const filed = useMemo(() => [...(searching ? all : []), ...rows, ...settled], [all, rows, searching, settled])
  // The shelf and a project's own pages show chats the list does not have: one id for two is as ambiguous there.
  const ambiguousIds = useMemo(
    () => ambiguousSessionIds([...all, ...rows, ...settled], agents.owner ?? undefined),
    [agents.owner, all, rows, settled]
  )
  const projects = useRowProjects(filed, agents.agents, agents.owner)
  const settledProjects = useSettledProjects(sidebar, projects)
  // A settled project has no active chat: its settled ones are what there is to show.
  const allSettled = Boolean(shown?.copies.every(copy => settledProjects.has(rowProjectKey(copy))))
  const inScope = (row: SessionInfo) => {
    const found = projects.get(sessionRowKey(row))

    return !keys || (found && keys.has(rowProjectKey(found)))
  }

  // A search reads the project's chats for itself, and none on its pages is archived.
  const resting = !searching && !sidebar.showArchived
  const paged = resting ? shown : null
  const opening = Boolean(paged?.opening)
  const failed = Boolean(paged?.failed)
  // The settled chats are on the shelf, or past what that has read.
  const shelved = resting && !filtering && (settled.some(inScope) || ((!shown || allSettled) && settledHasMore))

  return {
    allSettled,
    ambiguousIds,
    /** The project's chats could not be read. */
    failed,
    inScope,
    keys,
    projects,
    searching,
    settledProjects,
    /** An empty list does not mean that there is nothing. */
    unsure: sidebar.loading || opening || failed || shelved,
    /** No chat of the project is here to show until its first page is in. A settled one has its shelf. */
    waiting: opening && ![...rows, ...(allSettled ? settled : [])].some(inScope)
  }
}
