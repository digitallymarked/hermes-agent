import { useStore } from '@nanostores/react'
import { useEffect, useMemo } from 'react'

import type { SessionInfo } from '@/hermes'
import { $sidebarAgentExpanded } from '@/store/agent-sidebar-preferences'
import { $inboxSettledProjects } from '@/store/chat-inbox'
import { $activeConnectionId } from '@/store/connections'
import {
  $portalAgentProjects,
  $portalLocalProjectSessions,
  $portalOptimisticSessionProject,
  $portalProjectBackendSupport,
  $portalProjectSessions
} from '@/store/portal-projects'
import { $activeGatewayProfile } from '@/store/profile'
import { $removedSessionIds } from '@/store/session-removal'
import { settledKey } from '@/store/session-settled'
import { $archivedSessions } from '@/store/sidebar-archive'

import { measureAgentChats } from '../portal/portal-sidebar'
import { sessionRowKey } from '../simplified-session-identity'
import type { useAgentSidebar } from '../use-agent-sidebar'

import { rowProjectKey, useRowProjects, type useShownProjects } from './use-inbox-projects'

type AgentSidebar = ReturnType<typeof useAgentSidebar>

/** What the list is narrowed to: the shown projects, the chats to pick from, and where each is filed. */
export function useInboxScope(sidebar: AgentSidebar, shown: ReturnType<typeof useShownProjects>) {
  const { agents, all, query, rows, settled, shared } = sidebar
  const { settledProjectKeys } = useSettledProjects(sidebar)

  useEffect(() => $inboxSettledProjects.set(settledProjectKeys), [settledProjectKeys])

  const searching = Boolean(query.trim())
  const keys = shown?.keys
  // One project names itself in the header; with several, each row says which it is in. A project shared
  // between agents is one project, with a copy for each of them.
  const only = shown?.projects.length === 1 ? shown.projects[0] : null
  const onlySettled = only !== null && only.every(copy => settledProjectKeys.has(rowProjectKey(copy)))
  // Settled projects have no active chat: their settled ones are what there is to show.
  const allSettled = Boolean(shown?.items.every(item => settledProjectKeys.has(rowProjectKey(item))))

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
  const inScope = (row: SessionInfo) => {
    const found = projects.get(sessionRowKey(row))

    return !keys || (found && keys.has(rowProjectKey(found)))
  }

  return { allSettled, inScope, keys, older, only, onlySettled, pool, projects, searching }
}

/** Settled projects by the same measure the sidebar by agent uses, so both show the same shelf. */
function useSettledProjects({ agents, settled, shared }: AgentSidebar) {
  const activeConnection = useStore($activeConnectionId)
  const activeProfile = useStore($activeGatewayProfile)
  const allProjects = useStore($portalAgentProjects)
  const backendSupport = useStore($portalProjectBackendSupport)
  const expanded = useStore($sidebarAgentExpanded)
  const localProjectSessions = useStore($portalLocalProjectSessions)
  const optimisticMap = useStore($portalOptimisticSessionProject)
  const projectSessionsCache = useStore($portalProjectSessions)
  const removedIds = useStore($removedSessionIds)
  const archived = useStore($archivedSessions)
  const { pinnedIds: pinnedKeys } = shared

  return useMemo(
    () =>
      measureAgentChats({
        activeConnection,
        activeProfile,
        agents,
        allProjects,
        archivedIds: new Set(archived.map(row => row.id)),
        backendSupport,
        expanded,
        expandedProjects: {},
        localProjectSessions,
        optimisticMap,
        pinnedKeys,
        projectSessionsCache,
        removedIds,
        settledChats: settled
      }),
    [
      activeConnection,
      activeProfile,
      agents,
      allProjects,
      archived,
      backendSupport,
      expanded,
      localProjectSessions,
      optimisticMap,
      pinnedKeys,
      projectSessionsCache,
      removedIds,
      settled
    ]
  )
}
