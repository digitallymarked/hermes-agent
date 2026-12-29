import { useStore } from '@nanostores/react'
import { useEffect } from 'react'

import { useStoreSelector } from '@/lib/use-session-slice'
import { agentSidebarKey } from '@/store/agent-sidebar-preferences'
import {
  $pendingPortalProjectForNewChat,
  $portalProjectBackendSupport,
  claimPendingPortalProjectSession,
  clearPendingPortalProjectNewChat,
  markPendingPortalProjectLeftArmed,
  ownerSupportsProjectMembership,
  pendingProjectClaimCandidate
} from '@/store/portal-projects'
import { $selectedStoredSessionId, knownSessionOwner } from '@/store/session'

import type { useAgentSidebar } from '../use-agent-sidebar'
import { agentKey, agentOwner } from '../use-simplified-agents'

/** Sees a new chat started inside a project through, in whichever sidebar shows: until it is created or left.
 *  - On `project_id`-capable backends with backend projects, `session.create(project_id)` binds
 *    the initiating draft atomically on first Send (no baselineIds race across tabs). Here we
 *    only disarm if the user navigates away to an already-existing chat.
 *  - On local-only projects or older backends lacking `project_id`, fall back to baselineIds. */
export function usePendingProjectNewChat({
  agents,
  all
}: Pick<ReturnType<typeof useAgentSidebar>, 'agents' | 'all'>): void {
  const backendSupport = useStore($portalProjectBackendSupport)
  const pendingProjectNewChat = useStore($pendingPortalProjectForNewChat)
  // The selection matters here only while a project's new chat waits to be claimed: every other
  // click must leave the sidebar's root (and so every agent card) alone.
  const selectedStoredSessionId = useStoreSelector($selectedStoredSessionId, id => (pendingProjectNewChat ? id : null))

  useEffect(() => {
    if (!pendingProjectNewChat) {
      return
    }

    const pendingUsesCreateWire =
      pendingProjectNewChat.backend !== false &&
      ownerSupportsProjectMembership(pendingProjectNewChat.owner, undefined, backendSupport)

    if (!selectedStoredSessionId) {
      markPendingPortalProjectLeftArmed()
    } else if (
      selectedStoredSessionId !== pendingProjectNewChat.armedAtSessionId ||
      pendingProjectNewChat.leftArmedSession
    ) {
      if (pendingProjectNewChat.baselineIds.has(selectedStoredSessionId)) {
        clearPendingPortalProjectNewChat()

        return
      }

      if (pendingUsesCreateWire) {
        return
      }

      const selectedOwner = knownSessionOwner(all, selectedStoredSessionId)
      const ownerMatches =
        !selectedOwner ||
        (typeof selectedOwner === 'string'
          ? selectedOwner === pendingProjectNewChat.owner.profile
          : agentSidebarKey({
              connectionId: selectedOwner.connectionId,
              profile: selectedOwner.targetProfile || selectedOwner.profile
            }) === agentSidebarKey(pendingProjectNewChat.owner))

      if (!ownerMatches) {
        clearPendingPortalProjectNewChat()

        return
      }

      if (claimPendingPortalProjectSession(pendingProjectNewChat.owner, selectedStoredSessionId)) {
        return
      }
    }

    if (pendingUsesCreateWire) {
      return
    }

    const ownerKey = agentSidebarKey(pendingProjectNewChat.owner)

    for (const agent of agents.agents) {
      if (agentSidebarKey(agentOwner(agent)) !== ownerKey) {
        continue
      }

      const list = agents.sessionsByAgent.get(agentKey(agent)) ?? []
      const fresh = pendingProjectClaimCandidate(list, pendingProjectNewChat.baselineIds)

      if (fresh) {
        claimPendingPortalProjectSession(pendingProjectNewChat.owner, fresh.id)
        break
      }
    }
  }, [agents, all, backendSupport, pendingProjectNewChat, selectedStoredSessionId])
}
