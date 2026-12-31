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
  stateOf: (row: SessionInfo) => SessionDotState,
  jobEndOf?: (row: SessionInfo) => number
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

  if (jobEndOf && sections.finished.some(row => jobEndOf(row) > 0)) {
    raiseEndedJobs(sections.finished, jobEndOf)
  }

  return sections
}

/** A job that ends in silence does not touch its chat: put the chat where its job's end belongs, and leave the others in
 *  the order they have. */
function raiseEndedJobs(rows: SessionInfo[], jobEndOf: (row: SessionInfo) => number): void {
  const finishedAt = (row: SessionInfo) => Math.max(jobEndOf(row), row.last_active || row.started_at)
  const raised = rows.filter(row => jobEndOf(row) > (row.last_active || row.started_at))
  const rest = rows.filter(row => !raised.includes(row))

  for (const row of raised.sort((a, b) => finishedAt(a) - finishedAt(b))) {
    const place = rest.findIndex(other => finishedAt(other) <= finishedAt(row))
    rest.splice(place < 0 ? rest.length : place, 0, row)
  }

  rows.splice(0, rows.length, ...rest)
}
