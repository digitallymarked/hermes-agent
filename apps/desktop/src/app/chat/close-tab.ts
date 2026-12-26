import { hidesChatTabs, mainChatOccupied, openSession, type OpenSessionNavigate } from '@/app/open-session'
import { closeActiveTerminal } from '@/app/right-sidebar/terminal/terminals'
import { $workspaceIsPage } from '@/app/routes'
import { togglePaneReveal } from '@/components/pane-shell'
import { $narrowOverlayPaneIds } from '@/components/pane-shell/narrow-overlay-state'
import { closeFocusedTreeTab } from '@/components/pane-shell/tree/close-focused-tab'
import { isDockedGuestFocused } from '@/components/pane-shell/tree/focused-guest'
import { noteActiveTreeGroup, revealTreePane } from '@/components/pane-shell/tree/store'
import { isFocusWithin } from '@/lib/keybinds/combo'
import { requestFreshSession } from '@/store/profile'
import { $activeSessionId, $selectedStoredSessionId } from '@/store/session'
import { $focusedSessionIsTile, TILE_PANE_PREFIX } from '@/store/session-focus'
import { type SessionOwnerRoute, sessionOwnerRouteFromScope } from '@/store/session-request-router'
import {
  $sessionTiles,
  closeSessionTile,
  nextSessionTileForWorkspace,
  openSessionTile,
  reopenLastClosedTile,
  runtimeSessionOwner
} from '@/store/session-states'

import { canMoveIntoMain } from './reuse-draft-tab'

export type LoadPromotedSession = (storedSessionId: string, ownerRoute?: SessionOwnerRoute) => void

function promotedTileOwnerRoute(storedSessionId: string): SessionOwnerRoute | undefined {
  const tile = $sessionTiles.get().find(item => item.storedSessionId === storedSessionId)

  if (!tile) {
    return undefined
  }

  return tile.ownerRoute ?? sessionOwnerRouteFromScope(tile.runtimeId ? runtimeSessionOwner(tile.runtimeId) : undefined)
}

/**
 * Close the MAIN tab. The workspace pane itself can't leave the tree, so
 * "closing" it means emptying it, and what fills the hole depends on what's
 * stacked beside it:
 *
 *  - session tabs stacked with it → the next one shifts INTO main (drop its
 *    tile, load it as the primary — the session stays alive, no busy prompt),
 *  - nothing stacked → main drops to a fresh "New session" draft.
 *
 * The second half is what makes the gesture honest when main is the ONLY tab:
 * ⌘W / ⌘-click / middle-click used to be a dead key there, since the only
 * available answer was "remove the pane", which this app never does.
 *
 * Returns false when there is nothing to close — a blank draft (already the
 * post-close state) or a full-page view (skills / artifacts, which isn't a
 * chat and owns no tab). ⌘W then stays a no-op; it never closes the window.
 *
 * `loadSessionIntoWorkspace` carries the app's route-based "load this session
 * into main"; omitting it disables the promotion half.
 *
 * Where the stacked chats have no tabs to show them (`hidesChatTabs`) none shifts
 * in, and one that is over main gives way to it and stays stacked.
 *
 * `beside`: the chat to shift in, instead of the next one.
 */
export function closeWorkspaceTab(loadSessionIntoWorkspace?: LoadPromotedSession, beside?: string): boolean {
  const tabsHidden = hidesChatTabs()
  const covered = tabsHidden && $focusedSessionIsTile.get()

  // Order matters — close the tile FIRST so the selection homes to the
  // workspace instead of re-fronting the tile.
  if (loadSessionIntoWorkspace && !tabsHidden) {
    const next = beside ?? nextSessionTileForWorkspace(canMoveIntoMain)

    if (next) {
      const ownerRoute = promotedTileOwnerRoute(next)
      closeSessionTile(next)

      if (ownerRoute) {
        loadSessionIntoWorkspace(next, ownerRoute)
      } else {
        loadSessionIntoWorkspace(next)
      }

      return true
    }
  }

  if (covered) {
    revealTreePane('workspace')
    noteActiveTreeGroup(null)
  }

  if ($workspaceIsPage.get() || !mainChatOccupied($activeSessionId.get(), $selectedStoredSessionId.get())) {
    return covered
  }

  requestFreshSession()

  return true
}

const isStackedChat = (paneId: string): boolean =>
  $sessionTiles
    .get()
    .some(tile => tile.workspaceMode !== 'bots' && paneId === `${TILE_PANE_PREFIX}${tile.storedSessionId}`)

/**
 * ⌘W — close the tab or pane of the context you're in, by precedence:
 *   1. a focused remote bot screen → swallowed (belongs to the remote desktop),
 *   2. a focused local terminal → its active terminal tab,
 *   3. an open narrow overlay sheet (any side, tracked by `$narrowOverlayPaneIds`)
 *      → closes that overlay without reaching behind it to the chat — unless a
 *      `<webview>` docked in the layout (outside the sheet) holds focus: the
 *      ⌘W was typed in that page, so its tab closes instead,
 *   4. the hovered / focused layout zone (any closeable pane: chat strip,
 *      preview/page zone, side panel, bottom tool panel, or plugin pane) → its
 *      displayed tab (via `closeFocusedTreeTab`),
 *   5. the workspace tab itself — see `closeWorkspaceTab`.
 * Returns false when nothing closes, so ⌘W is a no-op — it never closes the
 * window. Shared by the keyboard path (Win/Linux) and the macOS
 * menu-accelerator IPC.
 */
export function closeActiveTab(loadSessionIntoWorkspace?: LoadPromotedSession): boolean {
  // A remote bot screen borrows the terminal's keyboard ownership marker so bare keys reach it; ⌘W
  // there belongs to the remote desktop, never to a local terminal tab or the session tab behind it.
  if (isFocusWithin('[data-remote-screen]')) {
    return true
  }

  if (isFocusWithin('[data-terminal]')) {
    closeActiveTerminal()

    return true
  }

  // A narrow overlay sheet floats modally above the layout tree. Read the
  // authoritative overlay store rather than DOM focus so clicking an overlay tab
  // (which prevents focus), clicking plain text, or focusing a keep-alive body
  // (like Browser) all close the sheet instead of the chat behind it.
  // The one exception is keyboard focus inside a DOCKED page: an edge hover
  // reveals the sheet without moving focus, so pointer position must not
  // steal a ⌘W typed in that page (#163609). A guest in the sheet still
  // closes the sheet.
  const [narrowOverlay] = $narrowOverlayPaneIds.get()

  if (narrowOverlay && !isDockedGuestFocused()) {
    togglePaneReveal(narrowOverlay, 'close')

    return true
  }

  // Close the displayed tab of the hovered/focused zone (chat strips, side
  // panels, bottom tool panels, preview/page zones, or plugin panes). The
  // uncloseable workspace tab falls through to main.
  if (closeFocusedTreeTab(hidesChatTabs() ? isStackedChat : undefined)) {
    return true
  }

  return closeWorkspaceTab(loadSessionIntoWorkspace)
}

/** ⌘⇧T — the last closed tab comes back where it was. A chat whose tab nothing would show there (`hidesChatTabs`)
 *  takes the place of the open one, as from any other door. */
export function reopenClosedTab(navigate: OpenSessionNavigate): void {
  reopenLastClosedTile((storedSessionId, dir, anchor, before, scope) => {
    if (scope?.workspaceMode === 'sessions' && dir === 'center' && hidesChatTabs(anchor)) {
      openSession(storedSessionId, navigate, 'stack', scope)
    } else {
      openSessionTile(storedSessionId, dir, anchor, before, scope)
    }
  })
}
