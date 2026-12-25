/**
 * Settled projects: ones the user is done with for now. Their chats wait on the Inbox's Settled shelf, and
 * they keep their name, folder, colour and place in the order for when they come back.
 */
import type { SessionInfo } from '@/types/hermes'

import type { PortalProject } from './portal-projects'

/** The mark alone does not put a project aside: an open chat, or one active after the mark, brings it back.
 *  Pinned chats stay in the Pinned section, so `openChats` leaves them out. */
export function isProjectSettled(
  project: PortalProject,
  { openChats, settledChats }: { openChats: number; settledChats: readonly SessionInfo[] }
): boolean {
  const { archived, settledAt } = project

  return (
    !archived &&
    settledAt !== undefined &&
    openChats === 0 &&
    settledChats.every(row => (row.last_active || row.started_at || 0) <= settledAt)
  )
}

/** Of a project's settled chats, the ones settled along with it, which come back with it. */
export function chatsSettledWithProject(project: PortalProject, settledChats: readonly SessionInfo[]): SessionInfo[] {
  return settledChats.filter(row => Number(row.settled_at) >= (project.settledAt ?? 0))
}
