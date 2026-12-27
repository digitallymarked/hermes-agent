import { atom } from 'nanostores'

import type { SessionInfo } from '@/types/hermes'

import { $parkedReconnectsAnsweredTick } from './reconnect-scope'
import { $sessions, lineageAliases } from './session'
import { $sessionDotStateById, hasLiveTurn, rowDotState, type SessionDotState } from './session-dot-state'
import { liveStateIsOf } from './session-live-source'
import { $deferringReconcileUnread, $sessionStates, parkedReconnects } from './session-states'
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

/** Follows each running turn from the moment it is seen, through a wait for the user. Its start is fixed then, so
 *  Working keeps its order however busy a chat gets. */
export function watchInboxTurns(): () => void {
  const check = () => {
    // A reconnect retires each busy claim a moment before it parks the chat: look once it is through.
    if ($deferringReconcileUnread.get()) {
      return
    }

    const startedAt = Object.fromEntries(
      Object.values($sessionStates.get()).map(state => [state.storedSessionId, state.turnStartedAt])
    )
    const dots = $sessionDotStateById.get()
    const current = $inboxTurns.get()
    const live = Object.keys(dots).filter(id => hasLiveTurn(dots[id]))
    // These lost their connection mid-turn: until the backend answers they stay put.
    const unconfirmed = [...parkedReconnects]
      .flatMap(([id, parked]) => (wasLetGo(parked) ? [] : lineageAliases(id, $sessions.get())))
      .filter(id => current.has(id))
    const turns = new Map(
      [...live, ...unconfirmed].map(id => [id, current.get(id) ?? startedAt[id] ?? Date.now()] as const)
    )

    if (turns.size !== current.size || [...turns].some(([id, at]) => current.get(id) !== at)) {
      $inboxTurns.set(turns)
    }
  }

  const stops = [
    $sessionDotStateById.subscribe(check),
    $deferringReconcileUnread.listen(check),
    $parkedReconnectsAnsweredTick.listen(check)
  ]

  return () => stops.forEach(stop => stop())
}
