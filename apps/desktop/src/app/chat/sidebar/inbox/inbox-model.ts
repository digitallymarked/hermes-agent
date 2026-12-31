import type { SessionInfo } from '@/hermes'
import { hasLiveTurn, type SessionDotState, showsRunningArc } from '@/store/session-dot-state'

export interface InboxSections {
  /** Everything that is neither running nor settled. */
  chats: SessionInfo[]
  settled: SessionInfo[]
  working: SessionInfo[]
}

/** Whether a turn runs or waits on the user, which a settled chat's cannot. */
export const isLive = hasLiveTurn

/** Each chat in one place, in the order given: what a chat waits for, and whether it was read, moves it nowhere. Settled
 *  ones go by when they were settled, newest first, unless they are archived, which has a list of its own. Pinned chats
 *  are not among them: a pin keeps a chat in its place whatever it does. */
export function arrangeInbox(
  rows: readonly SessionInfo[],
  stateOf: (row: SessionInfo) => SessionDotState
): InboxSections {
  const sections: InboxSections = { chats: [], settled: [], working: [] }

  for (const row of rows) {
    const state = stateOf(row)

    if (showsRunningArc(state)) {
      sections.working.push(row)
    } else if (row.settled_at && !row.archived && !isLive(state)) {
      sections.settled.push(row)
    } else {
      sections.chats.push(row)
    }
  }

  sections.settled.sort((a, b) => Number(b.settled_at) - Number(a.settled_at))

  return sections
}
