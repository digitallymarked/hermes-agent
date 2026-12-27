import type { SessionInfo } from '@/hermes'
import { sessionTitle } from '@/lib/chat-runtime'
import type { AgentSidebarOwner } from '@/store/agent-sidebar-preferences'
import { $inboxShowing } from '@/store/chat-inbox'
import {
  $notifications,
  dismissNotification,
  type NotificationInput,
  notify,
  retireNotificationAction
} from '@/store/notifications'
import { ownerOf } from '@/store/portal-project-delta'
import {
  $portalAgentProjects,
  $portalProjectSessions,
  agentPortalProjectsFor,
  portalProjectCacheKey
} from '@/store/portal-projects'
import {
  fetchPortalProjectSessions,
  loadMorePortalProjectSessions,
  syncPortalAgentProjects
} from '@/store/portal-projects-sync'
import {
  $lastSettleUndo,
  $shelvedSessions,
  type HeldOwners,
  holdOwners,
  type SettleMove,
  type SettleOutcome,
  type SettlePick,
  settleSessions,
  stillStands,
  undoMoves,
  unsettleSessions
} from '@/store/session-settled'

import type { SettleCopy } from './settle-copy'

const UNDO_MS = 8_000

/** Counts the actions as they are begun: a gateway can be slower to answer one than the next. */
let begun = 0

/** An action, and the chats that it moved, for its Undo to take back, and no other. */
interface Undo {
  action: number
  copy: SettleCopy
  held: HeldOwners
  moved: readonly SettleMove[]
  /** For the settle shortcut's undo to take as well: that one is for settles alone. */
  shortcut?: boolean
}

/** The cards that this has said something on, and of which action. */
const said = new Map<string, number>()
const ours = () => $notifications.get().filter(card => said.has(card.id))

/** Say something, in front of all that was said here before. The stack keeps in front what was there first, so the new
 *  words go on that card, where they are read out too. What it said goes on behind them, and is in front again after them,
 *  if it still holds: that something failed, or an Undo that is on offer yet. Words that are up already come on a card of
 *  their own, or nothing would seem to have happened. */
function say(notice: NotificationInput, action: number): void {
  ours()
    .filter(card => card.message === notice.message)
    .forEach(card => dismissNotification(card.id))

  const [last] = ours()

  if (last?.action || last?.kind === 'warning') {
    said.set(notify({ ...last, durationMs: 0, id: undefined }), said.get(last.id)!)
  }

  said.set(notify({ ...notice, id: last?.id }), action)
}

/** What was answered late, that of the newest action first. */
const late: [NotificationInput, Undo][] = []

/** Whether a newer action has a notice up that goes by itself: an Undo on offer, or that its chats were left alone. */
const isLate = ({ action }: Undo) =>
  ours().some(card => (card.action || card.kind !== 'warning') && said.get(card.id)! > action)

// Once that has gone, and not as it goes: a card whose button was pressed is closed only after what the button did.
$notifications.listen(() =>
  queueMicrotask(() => {
    if (late.length > 0 && !isLate(late[0][1])) {
      const [notice, undo] = late.shift()!

      if (undo.held.current()) {
        tell(notice, undo)
      }
    }
  })
)

/** Ends the one Undo there is, the last action's. */
let endUndo: (() => void) | null = null

/** Say what came of an action, in front at once or right after the notice of a newer one that goes by itself. An Undo of
 *  it is there for eight seconds, or until the next action or until nothing is left to take back: once, whether by the
 *  notice's button or by the shortcut. What could not be done stays said after that. The Undo is the Inbox's alone, and
 *  goes when that does: no other sidebar settles anything. */
function tell(notice: NotificationInput, undo: Undo): void {
  const { action, copy, held, moved, shortcut } = undo

  if (isLate(undo)) {
    late.push([notice, undo])
    late.sort(([, a], [, b]) => b.action - a.action)

    return
  }

  if (moved.length === 0 || !$inboxShowing.get()) {
    say(notice, action)

    return
  }

  const lasting = notice.kind === 'warning'

  const take = () => {
    if (endUndo === end) {
      end()
      void takeBack(moved, held, copy)
    }
  }

  say({ ...notice, action: { label: copy.undo, onClick: take }, durationMs: 0 }, action)

  const end = () => {
    clearTimeout(timer)
    stopWatching()
    endUndo = null

    if ($lastSettleUndo.get() === take) {
      $lastSettleUndo.set(null)
    }

    // On whichever card it has come to be.
    ours()
      .filter(card => card.action?.onClick === take)
      .forEach(card => (lasting ? retireNotificationAction : dismissNotification)(card.id))
  }

  const timer = setTimeout(end, UNDO_MS)
  const stopWatching = $shelvedSessions.listen(() => stillStands(moved, held) || end())
  endUndo?.()
  endUndo = end

  if (shortcut) {
    $lastSettleUndo.set(take)
  }
}

$inboxShowing.listen(showing => showing || endUndo?.())

/** Take back the last settle this window made; false when there is none left to take back. */
export function undoLastSettle(): boolean {
  const undo = $lastSettleUndo.get()

  undo?.()

  return undo !== null
}

/** Project counts and pages are read per agent; bring the ones a settle or reopen moved up to date. The reads that it
 *  overtook were dropped (`voidPortalProjectReads`), so what this agent was still waiting for is asked for again. */
function refreshProjects(owner: AgentSidebarOwner, moved: ReadonlySet<string>): void {
  void syncPortalAgentProjects(owner)

  for (const { id } of agentPortalProjectsFor($portalAgentProjects.get(), owner).projects) {
    const entry = $portalProjectSessions.get()[portalProjectCacheKey(owner, id)]

    if (entry?.loading || (entry?.sessions && moved.has(id))) {
      void fetchPortalProjectSessions(owner, id, { force: true })
    }

    if (entry?.loadingMore) {
      void loadMorePortalProjectSessions(owner, id)
    }
  }
}

/** A selection can span agents: each one's projects are read on their own. */
function refreshProjectsOf({ moved }: SettleOutcome, held: HeldOwners): void {
  const byOwner = new Map<string, SessionInfo[]>()

  for (const row of held.named(moved.map(move => move.row))) {
    const key = JSON.stringify(ownerOf(row))
    byOwner.set(key, [...(byOwner.get(key) ?? []), row])
  }

  for (const theirs of byOwner.values()) {
    refreshProjects(ownerOf(theirs[0]), new Set(theirs.flatMap(row => row.project_id || [])))
  }
}

const sentence = (parts: readonly (false | string)[]) => parts.filter(Boolean).join(' ')

/** The chats an action left as they are, and why. */
const leftAlone = ({ changed, live, pinned }: SettleOutcome, copy: SettleCopy) => [
  live.length > 0 && copy.leftLive(live.length),
  pinned.length > 0 && copy.leftPinned(pinned.length),
  changed.length > 0 && copy.leftChanged(changed.length)
]

/** Undo a settle or a reopen. It says only what it had to leave as it is. */
async function takeBack(moves: readonly SettleMove[], held: HeldOwners, copy: SettleCopy): Promise<void> {
  const action = ++begun
  const outcome = await undoMoves(moves, held)
  const { failed } = outcome
  const unsaved = moves.some(move => move.settled) ? copy.reopenFailed : copy.leftFailed
  const message = sentence([...leftAlone(outcome, copy), failed.length > 0 && unsaved(failed.length)])

  refreshProjectsOf(outcome, held)

  if (message) {
    tell({ kind: failed.length > 0 ? 'warning' : 'info', message }, { action, copy, held, moved: [] })
  }
}

/** One message says how many of the picked chats were settled or reopened and how many were not. */
function report(
  outcome: SettleOutcome,
  undo: Undo,
  done: (count: number) => string,
  unsaved: (count: number) => string
): void {
  const { failed, moved } = outcome
  const message = sentence([
    moved.length > 0 && done(moved.length),
    ...leftAlone(outcome, undo.copy),
    failed.length > 0 && unsaved(failed.length)
  ])

  if (message) {
    tell({ kind: failed.length > 0 ? 'warning' : moved.length > 0 ? 'success' : 'info', message }, undo)
  }
}

/** Reopen the chats the user picked together, or one from its own row. */
export async function reopenPicked(rows: readonly SessionInfo[], copy: SettleCopy): Promise<SettleOutcome> {
  const action = ++begun
  const held = holdOwners()
  const outcome = await unsettleSessions(rows, held)

  refreshProjectsOf(outcome, held)
  report(outcome, { action, copy, held, moved: outcome.moved }, copy.reopenedChats, copy.reopenFailed)

  return outcome
}

/** Settle one chat the user picked. A pinned one loses its pin with that, where `unpins` says so, and has it back with
 *  the Undo. */
export async function settleChat(row: SessionInfo, copy: SettleCopy, pick?: SettlePick): Promise<void> {
  const action = ++begun
  const held = holdOwners()
  const title = sessionTitle(row)
  const outcome = await settleSessions([row], held, pick)
  const { failed, live, moved } = outcome
  const left = live.length > 0 ? copy.refusedOne(title) : sentence(leftAlone(outcome, copy))
  const undo = { action, copy, held, moved, shortcut: true }

  refreshProjectsOf(outcome, held)

  if (left) {
    tell({ message: left }, undo)
  } else if (failed.length > 0) {
    tell({ kind: 'warning', message: copy.leftFailed(1) }, undo)
  } else if (moved.length > 0) {
    tell({ kind: 'success', message: copy.settledOne(title) }, undo)
  }
}

/** Settle the chats the user picked together. A pinned one (`pinned` set on its row), and one that is
 *  running or waiting on the user, is left alone. */
export async function settleChats(
  rows: readonly SessionInfo[],
  copy: SettleCopy,
  inProject = false
): Promise<SettleOutcome> {
  const action = ++begun
  const held = holdOwners()
  const outcome = await settleSessions(rows, held, { inProject })

  refreshProjectsOf(outcome, held)
  report(outcome, { action, copy, held, moved: outcome.moved, shortcut: true }, copy.settledChats, copy.leftFailed)

  return outcome
}
