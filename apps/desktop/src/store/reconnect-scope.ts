import { backendScopePrefix } from '@hermes/shared'
import { atom } from 'nanostores'

import { $inboxShowing } from './chat-inbox'

/** Ticks once a live-status answer has settled the turns a reconnect parked, or its absence has let them go
 *  (unanswered-turns.ts). Neither need light a dot, so this is how the Inbox's Working dock hears of it. */
export const $parkedReconnectsAnsweredTick = atom(0)

/** Whose retired claims a reconnect parks for a live-status answer instead of counting them ended. `scoped`:
 *  a secondary gateway's or profile's own socket. Only the Inbox asks for that: a turn still running there
 *  would drop out of its Working dock and come back. Without the Inbox its dot lights at once, as it always did. */
export const deferredReconcile = (scope: ReconcileBusyReconnectScope | undefined): false | 'primary' | 'scoped' =>
  scope === undefined || typeof scope !== 'string' ? 'primary' : $inboxShowing.get() && 'scoped'

export type ReconcileBusyReconnectScope =
  | string
  | {
      /** Registry connection id served by the primary socket (`local` or a remote host). */
      connectionId: string
      /** Open secondary gateway scopes to spare even if they share `connectionId`. */
      liveSecondaryScopes?: ReadonlySet<string>
      primary: true
    }

/** `focused`: the runtime the user is looking at. A primary reconnect leaves a focused tagged
 *  runtime to that chat's own reconnect resume (session.activate, the recovery barrier), which
 *  re-attaches a live turn and clears one that ended while detached (#159809). Retiring it blind
 *  first dropped a live turn's busy, and its open stream row stayed beside the saved reply. */
export function matchesReconnectScope(
  recorded: string | undefined,
  scope: ReconcileBusyReconnectScope | undefined,
  focused = false
): boolean {
  if (typeof scope === 'string') {
    return recorded === scope
  }

  if (recorded === undefined) {
    return true
  }

  if (!scope || focused) {
    return false
  }

  const primaryPrefix = backendScopePrefix(scope.connectionId)

  return recorded.startsWith(primaryPrefix) && !scope.liveSecondaryScopes?.has(recorded)
}
