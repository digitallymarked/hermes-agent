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
  stateOf: (row: SessionInfo) => SessionDotState,
  jobEndOf?: (row: SessionInfo) => number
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

  if (jobEndOf && sections.chats.some(row => jobEndOf(row) > 0)) {
    raiseEndedJobs(sections.chats, jobEndOf)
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
