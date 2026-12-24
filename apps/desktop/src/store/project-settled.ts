/**
 * Settled projects: folders the user is done with for now. They wait on the sidebar's Settled shelf with
 * their chats, and keep their name, folder, colour and place in the order for when they come back.
 */
import type { SessionInfo } from '@/types/hermes'

import type { AgentSidebarOwner } from './agent-sidebar-preferences'
import type { PortalProject } from './portal-projects'

export interface SettledProject {
  owner: AgentSidebarOwner
  project: PortalProject
  /** Its settled chats, including any settled one by one before the project was. */
  sessions: SessionInfo[]
}

/** The mark alone does not hide a project: an open chat, or one active after the mark, brings it back.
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

/** The chats that were settled along with the project, which come back with it. */
export function chatsSettledWithProject({ project, sessions }: SettledProject): SessionInfo[] {
  return sessions.filter(row => Number(row.settled_at) >= (project.settledAt ?? 0))
}
