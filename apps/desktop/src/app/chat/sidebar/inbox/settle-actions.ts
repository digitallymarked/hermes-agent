import type { SessionInfo } from '@/hermes'
import { sessionTitle } from '@/lib/chat-runtime'
import type { AgentSidebarOwner } from '@/store/agent-sidebar-preferences'
import { $inboxShowing } from '@/store/chat-inbox'
import { dismissNotification, type NotificationInput, notify, retireNotificationAction } from '@/store/notifications'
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
  settleSessions,
  stillStands,
  undoMoves,
  unsettleSessions
} from '@/store/session-settled'

import type { SettleCopy } from './settle-copy'

const UNDO_MS = 8_000

interface Undo {
  label: string
  run: () => unknown
  /** For the settle shortcut's undo to take as well: that one is for settles alone. */
  shortcut?: boolean
  /** False once it has nothing left to take back, and it goes then. */
  stands: () => boolean
}

/** Ends each Undo there is. */
const offers = new Set<() => void>()

/** Say what came of an action, with an Undo of it for eight seconds: once, whether by the notice's button or by the
 *  shortcut. What could not be done stays said after that. The Undo is the Inbox's alone, and goes when that does:
 *  no other sidebar settles anything. */
function tell(notice: NotificationInput, undo?: Undo): void {
  const lasting = notice.kind === 'warning'

  if (!undo || !$inboxShowing.get()) {
    notify({ ...notice, durationMs: lasting ? 0 : UNDO_MS })

    return
  }

  const take = () => {
    if (offers.has(end)) {
      end()
      void undo.run()
    }
  }

  const id = notify({ ...notice, action: { label: undo.label, onClick: take }, durationMs: 0 })

  const end = () => {
    clearTimeout(timer)
    stopWatching()
    offers.delete(end)

    if ($lastSettleUndo.get() === take) {
      $lastSettleUndo.set(null)
    }

    ;(lasting ? retireNotificationAction : dismissNotification)(id)
  }

  const timer = setTimeout(end, UNDO_MS)
  const stopWatching = $shelvedSessions.listen(() => undo.stands() || end())
  offers.add(end)

  if (undo.shortcut) {
    $lastSettleUndo.set(take)
  }
}

$inboxShowing.listen(showing => {
  if (!showing) {
    offers.forEach(end => end())
  }
})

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

const ownerOf = (row: SessionInfo): AgentSidebarOwner => ({
  connectionId: row.connection_id || null,
  profile: row.profile || 'default'
})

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
async function takeBack(moves: readonly SettleMove[], held: HeldOwners, copy: SettleCopy): Promise<SettleOutcome> {
  const outcome = await undoMoves(moves, held)
  const { failed } = outcome
  const unsaved = moves.some(move => move.settledAt === null) ? copy.leftFailed : copy.reopenFailed
  const message = sentence([...leftAlone(outcome, copy), failed.length > 0 && unsaved(failed.length)])

  refreshProjectsOf(outcome, held)

  if (message) {
    notify({ kind: failed.length > 0 ? 'error' : 'info', message })
  }

  return outcome
}

/** Reopen the chats the user picked together, or one from its own row. One message says how many came back and how
 *  many did not, and its Undo settles the ones this reopened and no other. */
export async function reopenPicked(rows: readonly SessionInfo[], copy: SettleCopy): Promise<SettleOutcome> {
  const held = holdOwners()
  const outcome = await unsettleSessions(rows, held)
  const { failed, moved } = outcome
  const message = sentence([
    moved.length > 0 && copy.reopenedChats(moved.length),
    failed.length > 0 && copy.reopenFailed(failed.length)
  ])

  refreshProjectsOf(outcome, held)

  if (message) {
    tell(
      { kind: failed.length > 0 ? 'warning' : 'success', message },
      moved.length > 0
        ? { label: copy.undo, run: () => takeBack(moved, held, copy), stands: () => stillStands(moved, held) }
        : undefined
    )
  }

  return outcome
}

/** Settle one chat the user picked. `restore`: puts back what settling took off it, such as its pin, once an Undo
 *  has reopened it. False where the chat is not settled now. */
export async function settleChat(
  row: SessionInfo,
  copy: SettleCopy,
  restore?: (chat: SessionInfo) => unknown
): Promise<boolean> {
  const held = holdOwners()
  const outcome = await settleSessions([row], held)
  const { failed, live, moved } = outcome
  const title = sessionTitle(row)
  const left = live.length > 0 ? copy.refusedOne(title) : sentence(leftAlone(outcome, copy))

  if (left || failed.length > 0) {
    notify({ kind: left ? 'info' : 'error', message: left || copy.leftFailed(1) })

    return false
  }

  refreshProjectsOf(outcome, held)

  if (moved.length > 0) {
    const undo = async () => {
      const { moved: reopened } = await takeBack(moved, held, copy)
      held.named(reopened.map(move => move.row)).forEach(chat => restore?.(chat))
    }

    tell(
      { kind: 'success', message: copy.settledOne(title) },
      { label: copy.undo, run: undo, shortcut: true, stands: () => stillStands(moved, held) }
    )
  }

  return true
}

/** Settle the chats the user picked together. A pinned one (`pinned` set on its row), and one that is
 *  running or waiting on the user, is left alone. One message says how many were settled and how many
 *  were not, and its Undo reopens the ones this settled and no other. */
export async function settleChats(rows: readonly SessionInfo[], copy: SettleCopy): Promise<SettleOutcome> {
  const held = holdOwners()
  const outcome = await settleSessions(rows, held)
  const { failed, moved } = outcome
  const message = sentence([
    moved.length > 0 && copy.settledChats(moved.length),
    ...leftAlone(outcome, copy),
    failed.length > 0 && copy.leftFailed(failed.length)
  ])

  refreshProjectsOf(outcome, held)

  if (message) {
    tell(
      { kind: failed.length > 0 ? 'warning' : moved.length > 0 ? 'success' : 'info', message },
      moved.length > 0
        ? {
            label: copy.undo,
            run: () => takeBack(moved, held, copy),
            shortcut: true,
            stands: () => stillStands(moved, held)
          }
        : undefined
    )
  }

  return outcome
}
