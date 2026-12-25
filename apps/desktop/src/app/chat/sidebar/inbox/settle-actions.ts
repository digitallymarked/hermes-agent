import { getSession } from '@/api/sessions'
import type { SessionInfo } from '@/hermes'
import { sessionTitle } from '@/lib/chat-runtime'
import type { AgentSidebarOwner } from '@/store/agent-sidebar-preferences'
import { $inboxShowing } from '@/store/chat-inbox'
import { $pinnedSessionIds } from '@/store/layout'
import {
  dismissNotification,
  type NotificationInput,
  notify,
  notifyError,
  retireNotificationAction
} from '@/store/notifications'
import {
  $portalAgentProjects,
  $portalLocalProjectSessions,
  $portalProjectSessions,
  agentPortalProjectsFor,
  type PortalProject,
  portalProjectCacheKey
} from '@/store/portal-projects'
import { fetchLocalPortalProjectSessions, portalProjectSessionsEntry } from '@/store/portal-projects-local'
import { setPortalProjectSettledSynced } from '@/store/portal-projects-settle'
import {
  fetchPortalProjectSessions,
  listPortalProjectChats,
  loadMorePortalProjectSessions,
  sessionRowMatchesPortalOwner,
  syncPortalAgentProjects
} from '@/store/portal-projects-sync'
import { $messagingSessions, $sessions, sessionPinId } from '@/store/session'
import { isSessionNotFoundError } from '@/store/session-gone-latch'
import { tombstoneRowIds } from '@/store/session-removal'
import {
  $lastSettleUndo,
  $shelvedSessions,
  type HeldOwners,
  holdOwners,
  isSettledRow,
  listOpenMessagingChats,
  listSettledChats,
  type SettleMove,
  type SettleOutcome,
  settleSessions,
  stillStands,
  undoMoves,
  unsettleSessions
} from '@/store/session-settled'

import type { SettleCopy } from './settle-copy'
import { agentChatProjects } from './use-inbox-projects'

const UNDO_MS = 8_000

interface Offer {
  label: string
  run: () => unknown
  /** Of an Undo: false once it has nothing left to take back, and it goes then. */
  stands?: () => boolean
  /** For the settle shortcut's undo to take as well: that one is for settles alone. */
  shortcut?: boolean
  /** Not an Undo: it has no eight seconds. */
  untimed?: boolean
}

/** Ends each offer there is. */
const offers = new Set<() => void>()

/** Say what came of an action, with what can be done about it: once, whether by the notice's button or by the
 *  shortcut, and for eight seconds where that is an Undo. What could not be done stays said after that. The offer
 *  is the Inbox's alone, and goes when that does: no other sidebar settles anything. */
function tell(notice: NotificationInput, offer?: Offer): void {
  const lasting = notice.kind === 'error' || notice.kind === 'warning'

  if (!offer || !$inboxShowing.get()) {
    notify({ ...notice, durationMs: lasting ? 0 : UNDO_MS })

    return
  }

  const take = () => {
    if (offers.has(end)) {
      end()
      void offer.run()
    }
  }

  const id = notify({ ...notice, action: { label: offer.label, onClick: take }, durationMs: 0 })

  const end = () => {
    clearTimeout(timer)
    stopWatching?.()
    offers.delete(end)

    if ($lastSettleUndo.get() === take) {
      $lastSettleUndo.set(null)
    }

    ;(lasting ? retireNotificationAction : dismissNotification)(id)
  }

  const timer = offer.untimed ? undefined : setTimeout(end, UNDO_MS)
  const stopWatching = offer.stands && $shelvedSessions.listen(() => offer.stands?.() || end())
  offers.add(end)

  if (offer.shortcut) {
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
function refreshProjects(owner: AgentSidebarOwner, projectIds: Iterable<string>): void {
  const moved = new Set(projectIds)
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
  const outcome = await settleSessions([row], { held })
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
  const outcome = await settleSessions(rows, { held })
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

/** A project as one agent has it. Settling is per agent, so a project its host shares between agents is
 *  settled, and brought back, through the copy of each. */
export interface ProjectCopy {
  owner: AgentSidebarOwner
  project: PortalProject
}

/** A copy with its chats, and when it was settled where only that settle is to be taken back. */
interface GatheredCopy extends ProjectCopy {
  chats: readonly SessionInfo[]
  settledAt?: number
}

/** The chats among `rows` that are this agent's copy of the project's. `listed`: the ones its gateway puts there. */
function chatsOf({ owner, project }: ProjectCopy, rows: readonly SessionInfo[], listed: readonly SessionInfo[]) {
  const projects = agentChatProjects(owner, rows, new Map(listed.map(row => [row.id, project.id])))

  return rows.filter(row => projects.get(row.id)?.id === project.id)
}

/** What the sidebar shows or would show in the project: the rows on screen (`loaded`), the ones a search or a filter
 *  hides, and for a project that only this window has, the ones it filed there. */
async function knownProjectChats(copy: ProjectCopy, loaded: readonly SessionInfo[]): Promise<SessionInfo[]> {
  const { owner, project } = copy
  const listed = [...$messagingSessions.get(), ...$sessions.get()].filter(row =>
    sessionRowMatchesPortalOwner(row, owner)
  )
  const known = [...chatsOf(copy, listed, []), ...loaded]

  if (project.backend) {
    return known
  }

  await fetchLocalPortalProjectSessions(owner, project.id)

  return [
    ...known,
    ...(portalProjectSessionsEntry(project, owner, {}, $portalLocalProjectSessions.get())?.sessions ?? [])
  ]
}

/** One row per chat, the first of them: a row from before its chat was compressed has an earlier id of the same chat,
 *  and settling it by both ids at once is refused for one. */
function onePerChat(rows: readonly SessionInfo[]): SessionInfo[] {
  const seen = new Set<string>()

  return rows.filter(row => {
    const ids = tombstoneRowIds(row)
    const isNew = !ids.some(id => seen.has(id))
    ids.forEach(id => seen.add(id))

    return isNew
  })
}

/** The project's open chats as their gateway has them now: the ones its read of the project lists, the messaging ones
 *  that read leaves out, and what else the sidebar files there. A row the sidebar holds can be old, and its chat
 *  since moved, settled or pinned, so each of those is read again. Rejects where a chat may be missing; `messaging`
 *  is false where only the messaging ones may. */
async function openProjectChats(copy: ProjectCopy, loaded: readonly SessionInfo[], held: HeldOwners) {
  const { owner, project } = copy
  const [known, listed, messaging] = await Promise.all([
    knownProjectChats(copy, loaded),
    project.backend ? listPortalProjectChats(owner, project.id) : [],
    listOpenMessagingChats(owner, held).catch(() => null)
  ])
  const pins = new Set($pinnedSessionIds.get())
  const read = new Set(onePerChat([...listed, ...(messaging ?? [])]))
  const others = onePerChat([...read, ...known.filter(row => !row.provisional)]).filter(row => !read.has(row))
  const again = await Promise.all(
    others.map(row =>
      getSession(row.id, held.route(row)).then(
        now => [{ ...now, connection_id: row.connection_id, profile: row.profile }],
        (error: unknown) => {
          if (isSessionNotFoundError(error)) {
            return []
          }

          throw error
        }
      )
    )
  )
  const chats = chatsOf(copy, [...read, ...again.flat()], listed)
    .filter(row => !row.archived && !row.hidden && !isSettledRow(row))
    .map(row => (pins.has(sessionPinId(row)) ? { ...row, pinned: true } : row))

  return { ...copy, chats, messaging: messaging !== null }
}

/** Mark each copy settled. One that cannot be marked leaves none of them marked. */
async function markSettled(copies: readonly GatheredCopy[], held: HeldOwners): Promise<GatheredCopy[]> {
  const marked: GatheredCopy[] = []

  try {
    for (const copy of copies) {
      if (held.current()) {
        marked.push({ ...copy, settledAt: await setPortalProjectSettledSynced(copy.owner, copy.project, true) })
      }
    }
  } catch (error) {
    await Promise.allSettled(marked.map(unmark))

    throw error
  }

  return marked
}

const unmark = ({ owner, project, settledAt }: GatheredCopy) =>
  setPortalProjectSettledSynced(owner, project, false, settledAt)

/** Bring the project itself back for each agent whose chats all came back. For the others it stays settled, so that
 *  its Reopen still knows the rest, and the notice that says so offers just that. */
async function finishReopen(
  copies: readonly GatheredCopy[],
  outcome: SettleOutcome,
  copy: SettleCopy,
  onError: (error: unknown) => void
): Promise<void> {
  const { failed } = outcome
  const left = sentence(leftAlone(outcome, copy))
  const stuck = copies.filter(item => item.chats.some(chat => failed.includes(chat)))

  if (left) {
    notify({ kind: 'info', message: left })
  }

  if (stuck.length > 0) {
    tell(
      { kind: 'error', message: copy.reopenFailed(failed.length) },
      { label: copy.reopen, run: () => reopenProject(stuck, copy, onError).catch(onError), untimed: true }
    )
  }

  await Promise.all(copies.filter(item => !stuck.includes(item)).map(unmark)).catch(onError)
  copies.forEach(({ owner, project }) => refreshProjects(owner, [project.id]))
}

/** Bring a settled project back with the chats that settling it put away, for each agent it is given for. Every one of
 *  them is known before any is touched: where a gateway cannot name them all, nothing is changed. */
export async function reopenProject(
  copies: readonly ProjectCopy[],
  copy: SettleCopy,
  onError: (error: unknown) => void
): Promise<void> {
  const held = holdOwners()
  let gathered: GatheredCopy[]

  try {
    gathered = await Promise.all(
      copies.map(async ({ owner, project }) => {
        const theirs = (await listSettledChats(owner, held)).filter(row => row.settled_with === project.id)

        return { chats: chatsOf({ owner, project }, theirs, theirs), owner, project }
      })
    )
  } catch (error) {
    notifyError(error, copy.chatsUnread(copies[0].project.name))

    return
  }

  const outcome = await unsettleSessions(
    gathered.flatMap(item => item.chats),
    held
  )

  if (held.current()) {
    await finishReopen(gathered, outcome, copy, onError)
  }
}

const staysOpen = ({ changed, failed, live }: SettleOutcome) => changed.length + failed.length + live.length > 0

/** What came of settling a project, in one message. `unchecked`: some of its messaging chats may be missing. */
function projectNotice(
  outcome: SettleOutcome,
  { agents, name, unchecked }: { agents: number; name: string; unchecked: boolean },
  copy: SettleCopy
): NotificationInput {
  const { changed, failed, live, moved, pinned } = outcome
  const stays = staysOpen(outcome)
  const headline = !stays
    ? copy.settledProject(moved.length, name)
    : moved.length > 0
      ? copy.settledMany(moved.length, name)
      : copy.nothingSettled(name)

  return {
    kind: failed.length > 0 ? 'warning' : !stays || moved.length > 0 ? 'success' : 'info',
    message: sentence([
      headline,
      !stays && agents > 1 && copy.settledForAgents(agents),
      live.length > 0 && copy.leftLive(live.length),
      changed.length > 0 && copy.leftChanged(changed.length),
      failed.length > 0 && copy.leftFailed(failed.length),
      stays && copy.projectStays(name),
      pinned.length > 0 && copy.leftPinned(pinned.length),
      !stays && unchecked && copy.messagingUnchecked
    ])
  }
}

/** Settle a project: its idle, unpinned chats and then the project itself, for each agent it is given for
 *  with that agent's chats on screen. A chat that is running, waiting on the user, or could not be saved
 *  keeps the project in the list for all of them. An agent that `settled` its copy before is left as it is,
 *  whatever comes of this. Says what was settled and what was not, and resolves to whether the project
 *  itself is settled now. */
export async function settleProject(
  shared: readonly (ProjectCopy & { loaded: readonly SessionInfo[]; settled?: boolean })[],
  copy: SettleCopy,
  onError: (error: unknown) => void
): Promise<boolean> {
  const held = holdOwners()
  const { id, name } = shared[0].project
  const copies = shared.filter(item => !item.settled)
  let open: Awaited<ReturnType<typeof openProjectChats>>[]

  try {
    open = await Promise.all(
      copies.map(({ loaded, owner, project }) => openProjectChats({ owner, project }, loaded, held))
    )
  } catch (error) {
    notifyError(error, copy.chatsUnread(name))

    return false
  }

  // Marked first: a project that cannot be marked has settled no chat. An open chat keeps it listed meanwhile.
  const marked = await markSettled(open, held)
  const outcome = await settleSessions(
    open.flatMap(item => item.chats),
    { held, project: id }
  )

  if (!held.current()) {
    return false
  }

  const stays = staysOpen(outcome)

  if (stays) {
    await Promise.all(marked.map(unmark)).catch(onError)
  }

  const undo = async () => {
    const back = await undoMoves(outcome.moved, held)

    if (held.current()) {
      await finishReopen(marked, back, copy, onError)
    }
  }

  copies.forEach(({ owner, project }) => refreshProjects(owner, [project.id]))
  tell(
    projectNotice(outcome, { agents: shared.length, name, unchecked: !open.every(item => item.messaging) }, copy),
    !stays || outcome.moved.length > 0
      ? {
          label: copy.undo,
          run: () => undo().catch(onError),
          shortcut: true,
          stands: () => stillStands(outcome.moved, held)
        }
      : undefined
  )

  return !stays
}
