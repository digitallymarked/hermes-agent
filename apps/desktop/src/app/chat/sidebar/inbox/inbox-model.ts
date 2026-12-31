import type { SessionInfo } from '@/hermes'
import type { SessionDotState } from '@/store/session-dot-state'

export type InboxSection = 'finished' | 'needsInput' | 'rest' | 'settled' | 'working'

/** Whether a turn runs or waits on the user, which a settled chat's cannot. */
export const isLive = (state: SessionDotState): boolean => state === 'needs-input' || sectionOf(state) === 'working'

function sectionOf(state: SessionDotState): InboxSection {
  switch (state) {
    case 'needs-input':
      return 'needsInput'
    case 'background':

    case 'delegating':

    case 'stalled':

    case 'working':
      return 'working'
    case 'unread':
      return 'finished'
    default:
      return 'rest'
  }
}

/** Each chat in one section, in the order given; settled ones by when they were settled, newest first, unless they are
 *  archived, which has a list of its own. Pinned chats are not among them: a pin keeps a chat in Pinned whatever it does. */
export function arrangeInbox(
  rows: readonly SessionInfo[],
  stateOf: (row: SessionInfo) => SessionDotState
): Record<InboxSection, SessionInfo[]> {
  const sections: Record<InboxSection, SessionInfo[]> = {
    finished: [],
    needsInput: [],
    rest: [],
    settled: [],
    working: []
  }

  for (const row of rows) {
    const state = stateOf(row)

    sections[row.settled_at && !row.archived && !isLive(state) ? 'settled' : sectionOf(state)].push(row)
  }

  sections.settled.sort((a, b) => Number(b.settled_at) - Number(a.settled_at))

  return sections
}
