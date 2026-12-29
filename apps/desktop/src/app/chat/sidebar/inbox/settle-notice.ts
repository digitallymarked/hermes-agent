import type { SessionInfo } from '@/hermes'
import { sessionTitle } from '@/lib/chat-runtime'
import { $inboxShowing } from '@/store/inbox-view'
import { dismissNotification, notify } from '@/store/notifications'
import { $settleEra, type SettleOutcome, settleSessions, undoMoves } from '@/store/session-settled'

import type { InboxCopy } from './inbox-copy'

const NOTICE = 'inbox-settle'
const UNDO_MS = 8_000

interface Notice {
  kind: 'info' | 'success' | 'warning'
  message: string
  undo: (() => void) | null
}

/** Counts the actions as they are begun: a gateway can answer an earlier one after a later one. */
let begun = 0
/** The last action that anything was said of. */
let told = 0
/** The notice that is up, with the one Undo on offer, the last action's: pressed once, or gone with its notice. */
let up: Notice | null = null

function withdraw(): void {
  if (up?.undo) {
    up = null
    dismissNotification(NOTICE)
  }
}

// The chats it is about are no longer the ones this window lists, or their list is not there.
$settleEra.listen(withdraw)
$inboxShowing.listen(withdraw)

interface Action {
  copy: InboxCopy
  /** The lists are read again after each action: what it left alone has moved on from what they show. */
  refresh: () => void
}

function words({ moved, refused }: SettleOutcome, settled: boolean, copy: InboxCopy): string {
  const count = (why: string) => refused.filter(item => item.why === why).length

  const done =
    settled && moved.length === 1
      ? copy.settledOne(sessionTitle(moved[0].row))
      : (settled ? copy.settledChats : copy.reopenedChats)(moved.length)

  const parts: [number, (count: number) => string][] = [
    [count('busy'), copy.busy],
    [count('pinned'), copy.pinned],
    [count('changed'), copy.changed],
    [count('failed'), settled ? copy.settleFailed : copy.reopenFailed],
    [count('unconfirmed'), copy.unconfirmed]
  ]

  return [moved.length > 0 ? done : '', ...parts.map(([n, say]) => (n > 0 ? say(n) : ''))].filter(Boolean).join(' ')
}

function show(notice: Notice, { copy }: Action): void {
  up = notice
  notify({
    ...(notice.undo ? { action: { label: copy.undo, onClick: notice.undo }, durationMs: UNDO_MS } : {}),
    id: NOTICE,
    kind: notice.kind,
    message: notice.message,
    onDismiss: () => {
      if (up === notice) {
        up = null
      }
    }
  })
}

/** Say what came of an action. Of one that a later one has overtaken, only what it left alone is still news: that goes
 *  with the later one's words, whose Undo stays. */
function tell(turn: number, outcome: SettleOutcome, settled: boolean, action: Action, undoable: boolean): void {
  const overtaken = turn < told
  const message = words(undoable && !overtaken ? outcome : { ...outcome, moved: [] }, settled, action.copy)

  if (!message) {
    return
  }

  told = Math.max(told, turn)
  const trouble = outcome.refused.some(({ why }) => why === 'failed' || why === 'unconfirmed')

  if (overtaken && up) {
    show({ ...up, kind: trouble ? 'warning' : up.kind, message: `${up.message} ${message}` }, action)

    return
  }

  const undo = () => {
    if (up?.undo === undo) {
      up = null
      const next = ++begun
      void undoMoves(outcome.moved).then(undone => {
        tell(next, undone, !settled, action, false)
        action.refresh()
      })
    }
  }

  const offers = undoable && !overtaken && outcome.moved.length > 0 && $inboxShowing.get()
  show(
    { kind: trouble ? 'warning' : outcome.moved.length > 0 ? 'success' : 'info', message, undo: offers ? undo : null },
    action
  )
}

/** Settle or reopen these chats, say what came of it, and offer to take back what it did. */
export async function settleAndTell(
  rows: readonly SessionInfo[],
  settled: boolean,
  options: Parameters<typeof settleSessions>[2],
  action: Action
): Promise<SettleOutcome> {
  const turn = ++begun
  const outcome = await settleSessions(rows, settled, options)
  tell(turn, outcome, settled, action, true)
  action.refresh()

  return outcome
}
