import type { SessionInfo } from '@/hermes'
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
/** The last action that came to anything, said or not. */
let told = 0
/** The notice that is up, with the one Undo on offer, that of a reopen: pressed once, or gone with its notice. */
let up: Notice | null = null

function withdraw(): void {
  up = null
  dismissNotification(NOTICE)
}

const withdrawUndo = () => up?.undo && withdraw()

// The chats it is about are no longer the ones this window lists, or their list is not there.
$settleEra.listen(withdrawUndo)
$inboxShowing.listen(withdrawUndo)

interface Action {
  copy: InboxCopy
  /** The lists are read again after each action: what it left alone has moved on from what they show. */
  refresh: () => void
}

function words(reopened: number, refused: SettleOutcome['refused'], settled: boolean, copy: InboxCopy): string {
  const count = (why: string) => refused.filter(item => item.why === why).length

  const parts: [number, (count: number) => string][] = [
    [reopened, copy.reopenedChats],
    [count('busy'), copy.busy],
    [count('pinned'), copy.pinned],
    [count('changed'), copy.changed],
    [count('failed'), settled ? copy.settleFailed : copy.reopenFailed],
    [count('unconfirmed'), copy.unconfirmed]
  ]

  return parts.flatMap(([n, say]) => (n > 0 ? [say(n)] : [])).join(' ')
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

/** Say what came of an action. A settle that goes through is not news: the chat is in Settled, with Reopen on it. It
 *  only takes away what was said before it. Of an action that a later one has overtaken, only what it left alone is still
 *  news: that goes with the later one's words, whose Undo stays. */
function tell(turn: number, { moved, refused }: SettleOutcome, settled: boolean, action: Action): void {
  if (moved.length + refused.length === 0) {
    return
  }

  const overtaken = turn < told
  const reopened = settled || overtaken ? 0 : moved.length
  const message = words(reopened, refused, settled, action.copy)
  told = Math.max(told, turn)

  if (!message) {
    if (!overtaken) {
      withdraw()
    }

    return
  }

  const trouble = refused.some(({ why }) => why === 'failed' || why === 'unconfirmed')

  if (overtaken && up) {
    show({ ...up, kind: trouble ? 'warning' : up.kind, message: `${up.message} ${message}` }, action)

    return
  }

  const undo = () => {
    if (up?.undo === undo) {
      up = null
      const next = ++begun
      void undoMoves(moved).then(undone => {
        tell(next, undone, true, action)
        action.refresh()
      })
    }
  }

  show(
    {
      kind: trouble ? 'warning' : reopened > 0 ? 'success' : 'info',
      message,
      undo: reopened > 0 && $inboxShowing.get() ? undo : null
    },
    action
  )
}

/** Settle or reopen these chats, say what there is to say of it, and offer to take back a reopen. */
export async function settleAndTell(
  rows: readonly SessionInfo[],
  settled: boolean,
  options: Parameters<typeof settleSessions>[2],
  action: Action
): Promise<SettleOutcome> {
  const turn = ++begun
  const outcome = await settleSessions(rows, settled, options)
  tell(turn, outcome, settled, action)
  action.refresh()

  return outcome
}
