import type { SessionInfo } from '@/hermes'
import { forgetLocalUndo, rememberLocalUndo } from '@/store/archive-undo'
import { $inboxShowing } from '@/store/inbox-view'
import { dismissNotification, notify } from '@/store/notifications'
import { $settleEra, type SettleMove, type SettleOutcome, settleSessions, undoMoves } from '@/store/session-settled'

import { sessionRowKey } from '../simplified-session-identity'

import type { InboxCopy } from './inbox-copy'
import { focusCard } from './inbox-focus'

const NOTICE = 'inbox-settle'

/** Counts the actions as they are begun: a gateway can answer an earlier one after a later one. */
let begun = 0
/** The last action that came to anything, said or not. */
let told = 0

/** Let the undo shortcut take an action back, with the focus on what it brought back. */
export const noteUndo = (back: () => Promise<readonly SessionInfo[]> | readonly SessionInfo[]) =>
  rememberLocalUndo(async () => {
    const [first] = await back()

    if (first) {
      focusCard(sessionRowKey(first))
    }
  })

// The chats it is about are no longer the ones this window lists, or their list is not there.
$settleEra.listen(() => forgetLocalUndo())
$inboxShowing.listen(() => forgetLocalUndo())

interface Action {
  copy: InboxCopy
  /** The lists are read again after each action: what it left alone has moved on from what they show. */
  refresh: () => void
}

function words(refused: SettleOutcome['refused'], settled: boolean, copy: InboxCopy): string {
  const count = (why: string) => refused.filter(item => item.why === why).length

  const parts: [number, (count: number) => string][] = [
    [count('busy'), copy.busy],
    [count('changed'), copy.changed],
    [count('failed'), settled ? copy.settleFailed : copy.reopenFailed],
    [count('unconfirmed'), copy.unconfirmed]
  ]

  return parts.flatMap(([n, say]) => (n > 0 ? [say(n)] : [])).join(' ')
}

/** Say what an action left alone. What went through is not news: the chat is where it was put, and it takes away what
 *  was said before it. */
function tell(turn: number, { moved, refused }: SettleOutcome, settled: boolean, { copy }: Action): void {
  if (moved.length + refused.length === 0) {
    return
  }

  const overtaken = turn < told
  const message = words(refused, settled, copy)
  told = Math.max(told, turn)

  if (message) {
    const trouble = refused.some(({ why }) => why === 'failed' || why === 'unconfirmed')
    notify({ id: NOTICE, kind: trouble ? 'warning' : 'info', message })
  } else if (!overtaken) {
    dismissNotification(NOTICE)
  }
}

/** Settle or reopen these chats, say what was left alone, and let the undo shortcut take it back. */
export async function settleAndTell(
  rows: readonly SessionInfo[],
  settled: boolean,
  options: Parameters<typeof settleSessions>[2],
  action: Action
): Promise<SettleOutcome> {
  const turn = ++begun
  const outcome = await settleSessions(rows, settled, options)

  if (outcome.moved.length > 0) {
    noteUndo(() => takeBack(outcome.moved, action))
  }

  tell(turn, outcome, settled, action)
  action.refresh()

  return outcome
}

async function takeBack(moves: readonly SettleMove[], action: Action): Promise<SessionInfo[]> {
  const turn = ++begun
  const outcome = await undoMoves(moves)
  tell(turn, outcome, !moves[0].settled, action)
  action.refresh()

  return outcome.moved.map(({ row }) => row)
}
