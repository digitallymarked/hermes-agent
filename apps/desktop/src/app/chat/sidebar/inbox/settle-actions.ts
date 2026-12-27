import type { SessionInfo } from '@/hermes'
import { sessionTitle } from '@/lib/chat-runtime'
import type { AgentSidebarOwner } from '@/store/agent-sidebar-preferences'
import { $inboxShowing } from '@/store/chat-inbox'
import {
  $notifications,
  dismissNotification,
  type NotificationInput,
  notify,
  reviseNotification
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
  $settledSessionKeys,
  $shelvedSessions,
  type HeldOwners,
  holdOwners,
  settledKey,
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

/** An action, and what came of it. */
interface Report {
  action: number
  copy: SettleCopy
  held: HeldOwners
  outcome: SettleOutcome
  /** Whether it was to settle its chats, or to reopen them. */
  settles: boolean
  /** Of the one chat that was settled by its own row. */
  title?: string
  /** It took another action back. */
  undoes?: boolean
}

/** By chat, the last action here that settled or reopened it. */
const movedBy = new Map<string, number>()

/** What came of an action, as far as it is still so: what it left undone is over once the chat was settled or reopened
 *  since, by a later action or, where it was to be settled, by anyone. */
function stillSo({ action, held, outcome, settles }: Report): SettleOutcome {
  const settled = $settledSessionKeys.get()

  const isOver = (row: SessionInfo) =>
    (movedBy.get(settledKey(row)) ?? 0) > action || (settles && settled.has(settledKey(row)))

  const left = (rows: readonly SessionInfo[]) => rows.filter(row => !held.named([row]).some(isOver))

  return {
    changed: left(outcome.changed),
    failed: left(outcome.failed),
    live: left(outcome.live),
    moved: outcome.moved,
    pinned: left(outcome.pinned)
  }
}

const sentence = (parts: readonly (false | string)[]) => parts.filter(Boolean).join(' ')

/** One message says how many of the chats were settled or reopened, how many were not, and why. None where nothing of it
 *  is left to say. */
function words(report: Report): string {
  const { copy, settles, title } = report
  const { changed, failed, live, moved, pinned } = stillSo(report)
  const done = settles ? copy.settledChats : copy.reopenedChats
  const unsaved = settles ? copy.leftFailed : copy.reopenFailed

  return sentence([
    moved.length > 0 && (title ? copy.settledOne(title) : done(moved.length)),
    live.length > 0 && (title ? copy.refusedOne(title) : copy.leftLive(live.length)),
    pinned.length > 0 && copy.leftPinned(pinned.length),
    changed.length > 0 && copy.leftChanged(changed.length),
    failed.length > 0 && unsaved(failed.length)
  ])
}

/** The cards that this has said something on, and what came of which action. */
const said = new Map<string, Report>()
const ours = () => $notifications.get().filter(card => said.has(card.id))

/** The last action that anything was said of. */
let lastSaid = 0

/** Leave on a card what could not be done, as far as that is still so, or else take it away. */
function leaveFailure({ id }: { id: string }): void {
  const report = said.get(id)!

  if (stillSo(report).failed.length > 0) {
    reviseNotification(id, { action: undefined, message: words(report) })
  } else {
    dismissNotification(id)
  }
}

/** Say something, in front of all that was said here before. The stack keeps in front what was there first, so the new
 *  words go on that card, where they are read out too. What it said goes on behind them, and is in front again after them,
 *  if it still holds: that something failed, or an Undo that is on offer yet. Words that are up already come on a card of
 *  their own, or nothing would seem to have happened. */
function say(notice: NotificationInput, report: Report): void {
  ours()
    .filter(card => card.message === notice.message)
    .forEach(card => dismissNotification(card.id))

  const [last] = ours()

  if (last?.action || last?.kind === 'warning') {
    said.set(notify({ ...last, durationMs: 0, id: undefined }), said.get(last.id)!)
  }

  said.set(notify({ ...notice, id: last?.id }), report)
  lastSaid = Math.max(lastSaid, report.action)
}

/** What older actions left undone, for when no notice of a newer one is up any more that goes by itself. */
const late: Report[] = []

/** The cards that go by themselves: an Undo on offer, or that chats were left alone. */
const passing = () => ours().filter(card => card.action || card.kind !== 'warning')

$notifications.listen(cards =>
  [...said.keys()].filter(id => !cards.some(card => card.id === id)).forEach(id => said.delete(id))
)

// Once they have gone, and not as they go: a card whose button was pressed is closed only after what the button did.
$notifications.listen(() =>
  queueMicrotask(() => {
    while (late.length > 0 && passing().length === 0) {
      const report = late.shift()!

      if (report.held.current()) {
        tell(report)
      }
    }
  })
)

/** Ends the one Undo there is, the last action's. */
let endUndo: (() => void) | null = null

/** Say what came of an action and is still so, in front at once or right after the notice of a newer one that goes by
 *  itself. An Undo of it is there for eight seconds, or until the next action or until nothing is left to take back: once,
 *  whether by the notice's button or by the shortcut. What could not be done stays said after that. The Undo is the
 *  Inbox's alone, and goes when that does: no other sidebar settles anything. */
function tell(report: Report): void {
  const { copy, held, settles } = report
  const { failed, moved } = stillSo(report)
  const message = words(report)

  if (!message) {
    return
  }

  if (passing().some(card => said.get(card.id)!.action > report.action)) {
    late.push(report)

    return
  }

  const kind = failed.length > 0 ? 'warning' : moved.length > 0 ? 'success' : 'info'

  if (!$inboxShowing.get() || !stillStands(moved, held)) {
    say({ kind, message }, report)

    return
  }

  const take = () => {
    if (endUndo === end) {
      end()
      void takeBack(moved, held, copy)
    }
  }

  say({ action: { key: `${report.action}`, label: copy.undo, onClick: take }, durationMs: 0, kind, message }, report)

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
      .forEach(leaveFailure)
  }

  const timer = setTimeout(end, UNDO_MS)
  const stopWatching = $shelvedSessions.listen(() => stillStands(moved, held) || end())
  endUndo?.()
  endUndo = end

  // The shortcut's undo is for settles alone.
  if (settles) {
    $lastSettleUndo.set(take)
  }
}

/** Go on from the answer to an action. That it settled or reopened chats is said for the sake of its Undo: not of an Undo
 *  itself, nor once a newer action has had its say, since the one Undo there is, is the last one's, and the chats have
 *  left the list. What was said of those chats before is over. */
function answered(report: Report): void {
  const { action, held, outcome, undoes } = report
  const overtaken = lastSaid > action
  const moved = held.named(outcome.moved.map(move => move.row))

  moved.forEach(row => movedBy.set(settledKey(row), action))
  refreshProjectsOf(moved)
  tell(undoes || overtaken ? { ...report, outcome: { ...outcome, moved: [] } } : report)

  ours()
    .filter(card => card.kind === 'warning' && !card.action)
    .forEach(leaveFailure)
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
function refreshProjectsOf(moved: readonly SessionInfo[]): void {
  const byOwner = new Map<string, SessionInfo[]>()

  for (const row of moved) {
    const key = JSON.stringify(ownerOf(row))
    byOwner.set(key, [...(byOwner.get(key) ?? []), row])
  }

  for (const theirs of byOwner.values()) {
    refreshProjects(ownerOf(theirs[0]), new Set(theirs.flatMap(row => row.project_id || [])))
  }
}

/** Undo a settle or a reopen. It says only what it had to leave as it is. */
async function takeBack(moves: readonly SettleMove[], held: HeldOwners, copy: SettleCopy): Promise<void> {
  const action = ++begun
  const outcome = await undoMoves(moves, held)

  answered({ action, copy, held, outcome, settles: !moves.some(move => move.settled), undoes: true })
}

/** Reopen the chats the user picked together, or one from its own row. */
export async function reopenPicked(
  rows: readonly SessionInfo[],
  copy: SettleCopy,
  inProject = false
): Promise<SettleOutcome> {
  const action = ++begun
  const held = holdOwners()
  const outcome = await unsettleSessions(rows, held, { inProject })

  answered({ action, copy, held, outcome, settles: false })

  return outcome
}

/** Settle one chat the user picked. A pinned one loses its pin with that, where `unpins` says so, and has it back with
 *  the Undo. */
export async function settleChat(row: SessionInfo, copy: SettleCopy, pick?: SettlePick): Promise<void> {
  const action = ++begun
  const held = holdOwners()
  const outcome = await settleSessions([row], held, pick)

  answered({ action, copy, held, outcome, settles: true, title: sessionTitle(row) })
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

  answered({ action, copy, held, outcome, settles: true })

  return outcome
}
