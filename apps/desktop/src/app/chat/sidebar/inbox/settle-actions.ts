import type { SessionInfo } from '@/hermes'
import { sessionTitle } from '@/lib/chat-runtime'
import type { AgentSidebarOwner } from '@/store/agent-sidebar-preferences'
import { $inboxShowing } from '@/store/chat-inbox'
import { $pinnedSessionIds } from '@/store/layout'
import { dismissNotification, type NotificationInput, notify } from '@/store/notifications'
import {
  $portalAgentProjects,
  $portalLocalProjectSessions,
  $portalOptimisticSessionProject,
  $portalProjectSessions,
  agentPortalProjectsFor,
  ownerSupportsProjectMembership,
  portalOptimisticKey,
  type PortalProject,
  portalProjectCacheKey,
  resolvePortalProjectForSession
} from '@/store/portal-projects'
import { fetchLocalPortalProjectSessions, portalProjectSessionsEntry } from '@/store/portal-projects-local'
import { setPortalProjectSettledSynced } from '@/store/portal-projects-settle'
import {
  fetchPortalProjectSessions,
  listPortalProjectChats,
  sessionRowMatchesPortalOwner,
  syncPortalAgentProjects
} from '@/store/portal-projects-sync'
import { $messagingSessions, $sessions, sessionPinId } from '@/store/session'
import {
  $lastSettleUndo,
  $settledSessionKeys,
  holdOwners,
  isSettledRow,
  listOpenMessagingChats,
  settledKey,
  type SettleOutcome,
  settleSessions,
  unsettleSessions
} from '@/store/session-settled'

import type { SettleCopy } from './settle-copy'

const UNDO_MS = 8_000

/** The notices that offer to take a settle or a reopen back. */
const offers = new Set<string>()

/** Say what came of it. The way to take it back is on offer in the Inbox alone, and goes when that does: no other
 *  sidebar settles anything. */
function tell({ action, ...notice }: NotificationInput): void {
  if (action && $inboxShowing.get()) {
    offers.add(notify({ ...notice, action }))
  } else {
    notify(notice)
  }
}

$inboxShowing.listen(showing => {
  if (!showing) {
    offers.forEach(id => dismissNotification(id))
    offers.clear()
  }
})

/** Project counts and pages are read per agent; bring the ones a settle or reopen moved up to date. */
function refreshProjects(owner: AgentSidebarOwner, projectIds: Iterable<string>): void {
  // A sync already in flight may have read the state before this change, so read once more after it.
  void syncPortalAgentProjects(owner).then(() => syncPortalAgentProjects(owner))

  for (const id of projectIds) {
    if ($portalProjectSessions.get()[portalProjectCacheKey(owner, id)]?.sessions) {
      void fetchPortalProjectSessions(owner, id, { force: true })
    }
  }
}

const projectIdsOf = (rows: readonly SessionInfo[]) => new Set(rows.flatMap(row => row.project_id || []))

const ownerOf = (row: SessionInfo): AgentSidebarOwner => ({
  connectionId: row.connection_id || null,
  profile: row.profile || 'default'
})

/** A selection can span agents: each one's projects are read on their own. */
function refreshProjectsOf(rows: readonly SessionInfo[]): void {
  const byOwner = new Map<string, SessionInfo[]>()

  for (const row of rows) {
    const key = JSON.stringify(ownerOf(row))
    byOwner.set(key, [...(byOwner.get(key) ?? []), row])
  }

  for (const theirs of byOwner.values()) {
    refreshProjects(ownerOf(theirs[0]), projectIdsOf(theirs))
  }
}

function undoAction(copy: SettleCopy, undo: () => unknown) {
  const once = () => {
    if ($lastSettleUndo.get() === once) {
      $lastSettleUndo.set(null)
    }

    void undo()
  }

  $lastSettleUndo.set(once)

  return { label: copy.undo, onClick: once }
}

/** Take back the last settle this window made; false when there is none left to take back. */
export function undoLastSettle(): boolean {
  const undo = $lastSettleUndo.get()

  undo?.()

  return undo !== null
}

/** Reopen chats; returns the ones that stayed settled. `silent` leaves saying so to the caller. */
async function reopenChats(
  rows: readonly SessionInfo[],
  copy: SettleCopy,
  { silent = false }: { silent?: boolean } = {}
): Promise<SessionInfo[]> {
  const failed = await unsettleSessions(rows)

  if (failed.length > 0 && !silent) {
    notify({ kind: 'error', message: copy.reopenFailed(failed.length) })
  }

  refreshProjectsOf(rows)

  return failed
}

/** Settle again what a reopen brought back. It says only what it had to leave open. */
async function undoReopen(rows: readonly SessionInfo[], copy: SettleCopy): Promise<void> {
  const { failed, live } = await settleSessions(rows)
  const left = [
    live.length > 0 && copy.leftLive(live.length),
    failed.length > 0 && copy.leftFailed(failed.length)
  ].filter(Boolean)

  refreshProjectsOf(rows)

  if (left.length > 0) {
    notify({ kind: failed.length > 0 ? 'warning' : 'info', message: left.join(' ') })
  }
}

/** Reopen the chats the user picked together, or one from its own row; returns the ones that stayed settled.
 *  One message says how many came back and how many did not, and its Undo settles the ones this reopened and
 *  no other. It is not for `undoLastSettle`: that takes back a settle. */
export async function reopenPicked(rows: readonly SessionInfo[], copy: SettleCopy): Promise<SessionInfo[]> {
  const held = holdOwners()
  const failed = await reopenChats(rows, copy, { silent: true })
  const reopened = rows.filter(row => !failed.includes(row))
  const parts = [
    reopened.length > 0 && copy.reopenedChats(reopened.length),
    failed.length > 0 && copy.reopenFailed(failed.length)
  ].filter(Boolean)

  tell({
    ...(reopened.length > 0
      ? { action: { label: copy.undo, onClick: () => void undoReopen(held(reopened), copy) } }
      : {}),
    ...(failed.length > 0 ? {} : { durationMs: UNDO_MS }),
    kind: failed.length > 0 ? 'warning' : 'success',
    message: parts.join(' ')
  })

  return failed
}

/** Settle one chat the user picked. `undo` also restores what settling dropped, such as its pin. */
export async function settleChat(
  row: SessionInfo,
  copy: SettleCopy,
  undo: (chat: SessionInfo) => Promise<unknown> = chat => reopenChats([chat], copy)
): Promise<boolean> {
  const held = holdOwners()
  const outcome = await settleSessions([row])
  const title = sessionTitle(row)

  if (outcome.settled.length === 0) {
    const live = outcome.live.length > 0
    notify({ kind: live ? 'info' : 'error', message: live ? copy.refusedOne(title) : copy.leftFailed(1) })

    return false
  }

  refreshProjects(ownerOf(row), projectIdsOf([row]))
  tell({
    action: undoAction(copy, () => undo(held([row])[0])),
    durationMs: UNDO_MS,
    kind: 'success',
    message: copy.settledOne(title)
  })

  return true
}

/** Settle the chats the user picked together. A pinned one (`pinned` set on its row), and one that is
 *  running or waiting on the user, is left alone. One message says how many were settled and how many
 *  were not, and its Undo reopens the ones this settled and no other. */
export async function settleChats(rows: readonly SessionInfo[], copy: SettleCopy): Promise<SettleOutcome> {
  const held = holdOwners()
  const outcome = await settleSessions(rows, { keepPinned: true })
  const { failed, live, pinned, settled } = outcome
  const parts = [
    settled.length > 0 && copy.settledChats(settled.length),
    live.length > 0 && copy.leftLive(live.length),
    pinned.length > 0 && copy.leftPinned(pinned.length),
    failed.length > 0 && copy.leftFailed(failed.length)
  ].filter(Boolean)

  refreshProjectsOf(settled)

  if (parts.length > 0) {
    tell({
      ...(settled.length > 0 ? { action: undoAction(copy, () => reopenChats(held(settled), copy)) } : {}),
      ...(failed.length > 0 ? {} : { durationMs: UNDO_MS }),
      kind: failed.length > 0 ? 'warning' : settled.length > 0 ? 'success' : 'info',
      message: parts.join(' ')
    })
  }

  return outcome
}

/** A project as one agent has it. Settling is per agent, so a project its host shares between agents is
 *  settled, and brought back, through the copy of each. */
export interface ProjectCopy {
  owner: AgentSidebarOwner
  project: PortalProject
}

/** The chats among `rows` filed in this agent's copy of the project, by the sidebar's rules. */
function filedIn({ owner, project }: ProjectCopy, rows: readonly SessionInfo[]): SessionInfo[] {
  const entry = agentPortalProjectsFor($portalAgentProjects.get(), owner)
  const theirs = rows.filter(row => sessionRowMatchesPortalOwner(row, owner))
  const backendSupportsProjectId = ownerSupportsProjectMembership(owner, theirs)
  const moving = $portalOptimisticSessionProject.get()

  return theirs.filter(row => {
    const optimistic = moving[portalOptimisticKey(owner, row.id)]

    return (
      resolvePortalProjectForSession(entry, row, undefined, { backendSupportsProjectId, optimistic }) === project.id
    )
  })
}

/** The project's open chats: the ones its own read lists, past the page the sidebar has loaded, and the ones
 *  the sidebar files under it, on screen (`loaded`) or hidden by a search or a filter. The backend's read leaves
 *  messaging chats out, so those come from `known`: settled without them, the project would take them out of
 *  sight still open. */
async function openProjectChats(copy: ProjectCopy, loaded: readonly SessionInfo[], known: readonly SessionInfo[]) {
  const { owner, project } = copy
  let listed: readonly SessionInfo[]

  if (project.backend) {
    listed = await listPortalProjectChats(owner, project.id)
  } else {
    await fetchLocalPortalProjectSessions(owner, project.id)
    listed = portalProjectSessionsEntry(project, owner, {}, $portalLocalProjectSessions.get())?.sessions ?? []
  }

  return [...new Map([...listed, ...filedIn(copy, known), ...loaded].map(row => [row.id, row])).values()]
}

/** Mark each copy settled or open. One that cannot be marked settled leaves none of them marked. */
async function markProject(copies: readonly ProjectCopy[], settled: boolean): Promise<void> {
  const marked: ProjectCopy[] = []

  try {
    for (const { owner, project } of copies) {
      await setPortalProjectSettledSynced(owner, project, settled)
      marked.push({ owner, project })
    }
  } catch (error) {
    if (settled) {
      await Promise.allSettled(marked.map(({ owner, project }) => setPortalProjectSettledSynced(owner, project, false)))
    }

    throw error
  }
}

/** Bring a settled project back with the chats that were settled along with it. */
export async function reopenProject(
  copies: readonly ProjectCopy[],
  chats: readonly SessionInfo[],
  copy: SettleCopy
): Promise<void> {
  await markProject(copies, false)
  await reopenChats(chats, copy)
  copies.forEach(({ owner, project }) => refreshProjects(owner, [project.id]))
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
  const pins = new Set($pinnedSessionIds.get())
  const { name } = shared[0].project
  const copies = shared.filter(item => !item.settled)
  const messaging = await listOpenMessagingChats().catch(() => null)
  const known = [...$messagingSessions.get(), ...$sessions.get(), ...(messaging?.rows ?? [])]
  const open = await Promise.all(copies.map(item => openProjectChats(item, item.loaded, known)))
  const before = $settledSessionKeys.get()
  // A chat settled before keeps its own settle time, so it is not part of this batch or of its Undo.
  const rows = open
    .flat()
    .filter(
      row => !row.provisional && !row.archived && !row.hidden && !isSettledRow(row) && !before.has(settledKey(row))
    )
    .map(row => (pins.has(sessionPinId(row)) ? { ...row, pinned: true } : row))

  // Marked first: the chats that go with the project then carry a later settle time than it does, which
  // tells them from ones settled before. An open chat keeps the project listed meanwhile.
  await markProject(copies, true)
  const { failed, live, pinned, settled } = await settleSessions(rows, { keepPinned: true })
  const stays = live.length > 0 || failed.length > 0

  if (stays) {
    await markProject(copies, false)
  }

  const headline = !stays
    ? copy.settledProject(settled.length, name)
    : settled.length > 0
      ? copy.settledMany(settled.length, name)
      : copy.nothingSettled(name)
  const left = [
    !stays && shared.length > 1 && copy.settledForAgents(shared.length),
    live.length > 0 && copy.leftLive(live.length),
    failed.length > 0 && copy.leftFailed(failed.length),
    stays && copy.projectStays(name),
    pinned.length > 0 && copy.leftPinned(pinned.length),
    !stays && !copies.every(({ owner }) => messaging?.covers(owner)) && copy.messagingUnchecked
  ].filter(Boolean)
  const undo = () => void reopenProject(copies, held(settled), copy).catch(onError)

  copies.forEach(({ owner, project }) => refreshProjects(owner, [project.id]))
  tell({
    ...(!stays || settled.length > 0 ? { action: undoAction(copy, undo) } : {}),
    ...(failed.length > 0 ? {} : { durationMs: UNDO_MS }),
    kind: failed.length > 0 ? 'warning' : !stays || settled.length > 0 ? 'success' : 'info',
    message: [headline, ...left].join(' ')
  })

  return !stays
}
