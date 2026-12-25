import { atom } from 'nanostores'

import { trackTurns, type TurnTracker } from '@/app/chat/sidebar/inbox/inbox-model'
import { $runtimeSignals } from '@/app/chat/sidebar/use-agent-sidebar-attention'
import type { SessionInfo } from '@/types/hermes'

import { $parkedReconnectsAnsweredTick } from './reconnect-scope'
import { $sessions, lineageAliases } from './session'
import { $sessionDotStateById, hasLiveTurn, rowDotState, type SessionDotState } from './session-dot-state'
import { liveStateIsOf } from './session-live-source'
import { $deferringReconcileUnread, parkedReconnects } from './session-states'
import { wasLetGo } from './unanswered-turns'

/** Chats in the Working dock, by when their turn started. */
export const $inboxTurns = atom<ReadonlyMap<string, number>>(new Map())

/** Whether the chat runs or waits on the user, or may for all this window knows: a lost connection holds it in
 *  Working, with no status, until its gateway answers. */
export const isUnderWay = (
  row: SessionInfo,
  dots: Readonly<Record<string, SessionDotState>>,
  turns: ReadonlyMap<string, number>
): boolean => hasLiveTurn(rowDotState(row, dots) ?? 'idle') || (turns.has(row.id) && liveStateIsOf(row))

export function watchInboxTurns(): () => void {
  let tracker: null | TurnTracker = null
  let timer: ReturnType<typeof setTimeout> | undefined

  const check = () => {
    // A reconnect retires each busy claim a moment before it parks the chat: look once it is through.
    if ($deferringReconcileUnread.get()) {
      return
    }

    clearTimeout(timer)
    const startedAt = Object.fromEntries(
      Object.values($runtimeSignals.get()).map(signal => [signal.storedSessionId, signal.turnStartedAt])
    )
    const unconfirmed = [...parkedReconnects].flatMap(([id, parked]) =>
      wasLetGo(parked) ? [] : lineageAliases(id, $sessions.get())
    )
    tracker = trackTurns(tracker, $sessionDotStateById.get(), startedAt, Date.now(), unconfirmed)
    const { docked, nextCheckAt } = tracker
    const current = $inboxTurns.get()

    if (docked.size !== current.size || [...docked].some(([id, at]) => current.get(id) !== at)) {
      $inboxTurns.set(docked)
    }

    if (nextCheckAt !== null) {
      timer = setTimeout(check, Math.max(0, nextCheckAt - Date.now()))
    }
  }

  const stops = [
    $sessionDotStateById.subscribe(check),
    $deferringReconcileUnread.listen(check),
    $parkedReconnectsAnsweredTick.listen(check)
  ]

  return () => {
    stops.forEach(stop => stop())
    clearTimeout(timer)
  }
}
