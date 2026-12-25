import { hidesChatTabs } from '@/app/open-session'
import { revealTreePane } from '@/components/pane-shell/tree/store'
import { sessionRouteOwnerForWindow } from '@/lib/browser-session-url'
import type { SessionOwnerRoute } from '@/store/session-request-router'
import { openSessionTile, patchSessionTile } from '@/store/session-states'

import { sessionRoute } from '../../../routes'

import type { SessionActionsOptions } from './options'

interface NewBranch {
  navigate: SessionActionsOptions['navigate']
  ownerRoute: SessionOwnerRoute | undefined
  /** Whether main shows the chat that was branched. */
  parentInMain: boolean
  resumeSession: (storedSessionId: string, replaceRoute: boolean, owner?: SessionOwnerRoute) => Promise<unknown>
  runtimeId: string
  storedSessionId: string
}

/**
 * Only take over the main pane when the chat being branched is the one
 * already open there — branching a background/sidebar session must
 * not yank the user's current view away from what they're looking at
 * (the #69750 focus-stealing bug, reintroduced if this fires
 * unconditionally). Where no tab would show the branch (`hidesChatTabs`)
 * it does take the place of the open chat, and Back returns to that.
 */
export async function openBranch(branch: NewBranch): Promise<void> {
  const { navigate, ownerRoute, parentInMain, resumeSession, runtimeId, storedSessionId } = branch

  if (parentInMain || hidesChatTabs()) {
    // resumeSession reuses the runtime warm-cached by forkBranch
    // (ensureSessionState/updateSessionState) instead of an extra resume RPC.
    void navigate(sessionRoute(storedSessionId, sessionRouteOwnerForWindow(ownerRoute)), { replace: parentInMain })
    await resumeSession(storedSessionId, false, ownerRoute)

    return
  }

  // Carry the exact owner onto the tile: its persisted ownerRoute is
  // what pins the owning backend's socket in the gateway keep-set
  // (openTileGatewayScopes) for the tile's whole lifetime. Without it
  // a remote-owned branch child's tile pinned nothing, the pruner
  // closed the owner socket, the backend reaped the draft runtime,
  // and the tile looped resume→reclaim until the storm breaker
  // latched "Couldn't open this session".
  openSessionTile(storedSessionId, 'center', undefined, null, { ownerRoute, workspaceMode: 'sessions' })
  patchSessionTile(storedSessionId, { runtimeId })
  revealTreePane(`session-tile:${storedSessionId}`)
}
