/**
 * The Inbox holds a chat in Working while its gateway can still say how the turn is doing. One rule lets a
 * chat go: its gateway has left the asks about that turn unanswered for `UNANSWERED_PATIENCE_MS`. The asks
 * are the ones the app already makes: the live list a turn parked by a reconnect waits for
 * (`parkedReconnects`), and the check a turn gets once it goes quiet. The second reaches the turns no
 * reconnect would ever retire, on a gateway that dropped for good, was removed or signed out.
 *
 * Let go, a chat leaves Working with no dot and no label, because nobody said the turn finished, and Settle
 * stops refusing it. The turn stays parked for its gateway's word: a later answer puts a turn that still runs
 * back in Working, and lights the dot of one that ended.
 *
 * Without the Inbox nothing changes: no claim is retired here, and what is let go is read by its dock alone.
 */
import type { ClientSessionState } from '@/app/types'

import { $inboxSidebar } from './chat-inbox'
import { gatewayRouteState } from './gateway'
import { $parkedReconnectsAnsweredTick } from './reconnect-scope'
import {
  $deferringReconcileUnread,
  $sessionStates,
  knownOwnerForSession,
  type LiveTurnVerdict,
  type ParkedReconnect,
  parkedReconnects,
  writeSessionState
} from './session-states'

export const UNANSWERED_PATIENCE_MS = 60_000

// When the gateway first left an ask unanswered, per park and per state of a running turn: a turn parked
// again, or one that has said anything since, starts afresh.
const unansweredSince = new WeakMap<ClientSessionState | ParkedReconnect, number>()
const letGo = new WeakSet<ParkedReconnect>()

/** Whether the turn's gateway has stayed silent about it past the patience. */
function overdue(turn: ClientSessionState | ParkedReconnect, answered: boolean, now: number): boolean {
  const since = unansweredSince.get(turn) ?? now

  if (answered) {
    unansweredSince.delete(turn)
  } else {
    unansweredSince.set(turn, since)
  }

  return !answered && now - since >= UNANSWERED_PATIENCE_MS
}

/** A parked turn the Inbox no longer holds in Working. */
export const wasLetGo = (parked: ParkedReconnect): boolean => letGo.has(parked)

/** Whether a gateway's refusal to list its live turns settles the ones parked for it. Without the Inbox it
 *  does, as it did before #113029: their dots light rather than never. With it nobody is called finished on
 *  no word at all, so the refusal is no answer and the turns are let go in their time. */
export const refusalSettlesParked = (): boolean => !$inboxSidebar.get()

/** A gateway was asked for its live list on behalf of the turns parked for it, and answered or did not. */
export function noteParkedTurnsAsked(asked: readonly ParkedReconnect[], answered: boolean, now = Date.now()): void {
  const late = asked.filter(parked => overdue(parked, answered, now) && !letGo.has(parked))

  if (late.length > 0) {
    late.forEach(parked => letGo.add(parked))
    $parkedReconnectsAnsweredTick.set($parkedReconnectsAnsweredTick.get() + 1)
  }
}

/** Whether the socket this turn's requests ride is open. A turn nobody is known to own has none. */
function gatewayConnected(runtimeId: string): boolean {
  const owner = knownOwnerForSession(runtimeId)

  if (!owner) {
    return false
  }

  return typeof owner === 'string'
    ? gatewayRouteState(null, owner).open
    : gatewayRouteState(owner.connectionId, owner.profile).open
}

/** A turn that went quiet was checked with the gateway that runs it (session-states `onEventSilence`). With
 *  the Inbox on, one left `unknown` past the patience by a gateway that is off its socket has its claim
 *  retired the way a reconnect retires it: still live, it claims busy again on its next event or answer.
 *  A gateway that is connected and cannot say, one older than the live list, keeps the claim. */
export function noteSilentTurnChecked(runtimeId: string, verdict: LiveTurnVerdict, now = Date.now()): void {
  const state = $sessionStates.get()[runtimeId]

  if (!state || !$inboxSidebar.get() || !overdue(state, verdict !== 'unknown' || gatewayConnected(runtimeId), now)) {
    return
  }

  const parkedBefore = new Set(parkedReconnects.values())
  $deferringReconcileUnread.set('scoped')

  try {
    writeSessionState(runtimeId, live => ({
      ...live,
      awaitingResponse: false,
      busy: false,
      turnLive: false,
      turnStartedAt: null
    }))

    for (const parked of parkedReconnects.values()) {
      if (!parkedBefore.has(parked)) {
        letGo.add(parked)
      }
    }
  } finally {
    $deferringReconcileUnread.set(false)
  }
}
