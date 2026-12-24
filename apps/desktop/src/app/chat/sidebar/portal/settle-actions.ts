import type { SessionInfo } from '@/hermes'
import { sessionTitle } from '@/lib/chat-runtime'
import type { AgentSidebarOwner } from '@/store/agent-sidebar-preferences'
import { $pinnedSessionIds } from '@/store/layout'
import { notify } from '@/store/notifications'
import {
  $portalLocalProjectSessions,
  $portalProjectSessions,
  type PortalProject,
  portalProjectCacheKey
} from '@/store/portal-projects'
import { fetchLocalPortalProjectSessions, portalProjectSessionsEntry } from '@/store/portal-projects-local'
import { setPortalProjectSettledSynced } from '@/store/portal-projects-settle'
import {
  fetchPortalProjectSessions,
  listPortalProjectChats,
  syncPortalAgentProjects
} from '@/store/portal-projects-sync'
import { sessionPinId } from '@/store/session'
import {
  $lastSettleUndo,
  holdOwners,
  isSettledRow,
  type SettleOutcome,
  settleSessions,
  unsettleSessions
} from '@/store/session-settled'

import type { PortalSettleCopy } from './portal-settle-copy'

const UNDO_MS = 8_000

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

function undoAction(copy: PortalSettleCopy, undo: () => unknown) {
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

/** Reopen chats; returns the ones that stayed settled. */
export async function reopenChats(rows: readonly SessionInfo[], copy: PortalSettleCopy): Promise<SessionInfo[]> {
  const failed = await unsettleSessions(rows)

  if (failed.length > 0) {
    notify({ kind: 'error', message: copy.reopenFailed(failed.length) })
  }

  refreshProjectsOf(rows)

  return failed
}

/** Settle one chat the user picked. `undo` also restores what settling dropped, such as its pin. */
export async function settleChat(
  row: SessionInfo,
  copy: PortalSettleCopy,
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
  notify({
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
export async function settleChats(rows: readonly SessionInfo[], copy: PortalSettleCopy): Promise<SettleOutcome> {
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
    notify({
      ...(settled.length > 0 ? { action: undoAction(copy, () => reopenChats(held(settled), copy)) } : {}),
      ...(failed.length > 0 ? {} : { durationMs: UNDO_MS }),
      kind: failed.length > 0 ? 'warning' : settled.length > 0 ? 'success' : 'info',
      message: parts.join(' ')
    })
  }

  return outcome
}

/** The project's open chats, including those past the page the sidebar has loaded. */
async function openProjectChats(owner: AgentSidebarOwner, project: PortalProject, loaded: readonly SessionInfo[]) {
  if (project.backend) {
    return listPortalProjectChats(owner, project.id)
  }

  await fetchLocalPortalProjectSessions(owner, project.id)
  const entry = portalProjectSessionsEntry(project, owner, {}, $portalLocalProjectSessions.get())

  return [...new Map([...(entry?.sessions ?? []), ...loaded].map(row => [row.id, row])).values()]
}

/** Bring a settled project back with the chats that were settled along with it. */
export async function reopenProject(
  owner: AgentSidebarOwner,
  project: PortalProject,
  chats: readonly SessionInfo[],
  copy: PortalSettleCopy
): Promise<void> {
  await setPortalProjectSettledSynced(owner, project, false)
  await reopenChats(chats, copy)
  refreshProjects(owner, [project.id])
}

/** Settle a project: its idle, unpinned chats and then the project itself. A chat that is running, waiting
 *  on the user, or could not be saved keeps the project in the list. Says what was settled and what was not,
 *  and resolves to whether the project itself is settled now. */
export async function settleProject(
  owner: AgentSidebarOwner,
  project: PortalProject,
  loaded: readonly SessionInfo[],
  copy: PortalSettleCopy,
  onError: (error: unknown) => void
): Promise<boolean> {
  const held = holdOwners()
  const pins = new Set($pinnedSessionIds.get())
  // A chat settled before keeps its own settle time, so it is not part of this batch or of its Undo.
  const rows = (await openProjectChats(owner, project, loaded))
    .filter(row => !row.provisional && !row.archived && !row.hidden && !isSettledRow(row))
    .map(row => (pins.has(sessionPinId(row)) ? { ...row, pinned: true } : row))

  // Marked first: the chats that go with the project then carry a later settle time than it does, which
  // tells them from ones settled before. An open chat keeps the project listed meanwhile.
  await setPortalProjectSettledSynced(owner, project, true)
  const { failed, live, pinned, settled } = await settleSessions(rows, { keepPinned: true })
  const stays = live.length > 0 || failed.length > 0

  if (stays) {
    await setPortalProjectSettledSynced(owner, project, false)
  }

  const headline = !stays
    ? copy.settledProject(settled.length, project.name)
    : settled.length > 0
      ? copy.settledMany(settled.length, project.name)
      : copy.nothingSettled(project.name)
  const left = [
    live.length > 0 && copy.leftLive(live.length),
    failed.length > 0 && copy.leftFailed(failed.length),
    stays && copy.projectStays(project.name),
    pinned.length > 0 && copy.leftPinned(pinned.length)
  ].filter(Boolean)
  const undo = () => void reopenProject(owner, project, held(settled), copy).catch(onError)

  refreshProjects(owner, [project.id])
  notify({
    ...(!stays || settled.length > 0 ? { action: undoAction(copy, undo) } : {}),
    ...(failed.length > 0 ? {} : { durationMs: UNDO_MS }),
    kind: failed.length > 0 ? 'warning' : !stays || settled.length > 0 ? 'success' : 'info',
    message: [headline, ...left].join(' ')
  })

  return !stays
}
