/**
 * The Inbox holds a chat in Working while its gateway can still say how the turn is doing. One rule lets a
 * chat go: its gateway has left the asks about that turn unanswered for `UNANSWERED_PATIENCE_MS`. The asks
 * are the ones the app already makes: the live list a turn parked by a reconnect waits for
 * (`parkedReconnects`), and the check a turn gets once it goes quiet. The second reaches the turns no
 * reconnect would ever retire, on a gateway that dropped for good, was removed or signed out. A chat whose
 * turn is over while a subagent or a background process goes on has an ask of its own, the live-work roster
 * (use-live-work-roster.ts), and is let go when that one goes unanswered.
 *
 * Let go, a chat leaves Working with no dot and no label, because nobody said the turn finished, and Settle
 * stops refusing it. The turn stays parked for its gateway's word: a later answer puts a turn that still runs
 * back in Working, and lights the dot of one that ended. Work outside a turn is back with the roster's answer.
 *
 * Without the Inbox nothing changes: no claim is retired here, and a chat with work outside its turn keeps its
 * running mark.
 */
import { atom, computed } from 'nanostores'

import type { ClientSessionState } from '@/app/types'

import { $inboxShowing } from './chat-inbox'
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

// The same for the live-work roster, by its source: one ask is about every chat the source covers.
const workUnansweredSince = new Map<string, number>()
const $silentAboutWork = atom<Readonly<Record<string, readonly string[]>>>({})

/** The chats whose gateway has gone silent about the work they run outside their turn. None without the Inbox. */
export const $unansweredWorkIds = computed(
  [$inboxShowing, $silentAboutWork],
  (showing, silent): ReadonlySet<string> => new Set(showing ? Object.values(silent).flat() : [])
)

/** When each ask first went unanswered. */
interface Unanswered<Asked> {
  delete: (asked: Asked) => boolean
  get: (asked: Asked) => number | undefined
  set: (asked: Asked, at: number) => unknown
}

/** Whether the gateway has stayed silent about what it was asked past the patience. */
function overdue<Asked>(since: Unanswered<Asked>, asked: Asked, answered: boolean, now: number): boolean {
  const first = since.get(asked) ?? now

  if (answered) {
    since.delete(asked)
  } else {
    since.set(asked, first)
  }

  return !answered && now - first >= UNANSWERED_PATIENCE_MS
}

/** A roster source was asked for the work of the chats it covers, and answered or did not. For one too old to be
 *  asked, being connected is the answer. */
export function noteWorkAsked(source: string, covers: readonly string[], answered: boolean, now = Date.now()): void {
  const { [source]: silent, ...others } = $silentAboutWork.get()

  if (overdue(workUnansweredSince, source, answered, now)) {
    $silentAboutWork.set({ ...others, [source]: covers })
  } else if (silent) {
    $silentAboutWork.set(others)
  }
}

/** Only these sources still cover a listed chat. One of the others is not asked again, so its silence must not
 *  outlive it: a chat it covered may have moved to a source that answers. */
export function keepWorkSources(listed: ReadonlySet<string>): void {
  for (const source of [...workUnansweredSince.keys()]) {
    if (!listed.has(source)) {
      noteWorkAsked(source, [], true)
    }
  }
}

/** A parked turn the Inbox no longer holds in Working. */
export const wasLetGo = (parked: ParkedReconnect): boolean => letGo.has(parked)

/** Whether a gateway's refusal to list its live turns settles the ones parked for it. Without the Inbox it
 *  does, as it did before #113029: their dots light rather than never. With it nobody is called finished on
 *  no word at all, so the refusal is no answer and the turns are let go in their time. */
export const refusalSettlesParked = (): boolean => !$inboxShowing.get()

/** A gateway was asked for its live list on behalf of the turns parked for it, and answered or did not. */
export function noteParkedTurnsAsked(asked: readonly ParkedReconnect[], answered: boolean, now = Date.now()): void {
  const late = asked.filter(parked => overdue(unansweredSince, parked, answered, now) && !letGo.has(parked))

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
  const answered = verdict !== 'unknown' || gatewayConnected(runtimeId)

  if (!state || !$inboxShowing.get() || !overdue(unansweredSince, state, answered, now)) {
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
