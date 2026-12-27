import type { SessionInfo } from '@/hermes'
import { type InboxOutcomes, rowOutcome } from '@/store/inbox-outcomes'
import { rowDotState, type SessionDotState } from '@/store/session-dot-state'
import { liveStateIsOf } from '@/store/session-live-source'

import { sessionRowKey } from '../simplified-session-identity'

type DotStates = Readonly<Record<string, SessionDotState>>

export interface InboxSections {
  /** Ended, well or not, and not read since. */
  finished: SessionInfo[]
  needsYou: SessionInfo[]
  pinned: SessionInfo[]
  rest: SessionInfo[]
  working: SessionInfo[]
}

/** What an unpinned chat's section goes by. */
interface ChatStates {
  dots: DotStates
  outcomes: InboxOutcomes
  turns: ReadonlyMap<string, number>
}

interface ChatPlace {
  section: Exclude<keyof InboxSections, 'pinned'>
  /** When its turn started, which orders Working. */
  start?: number
}

/** A chat, by `sessionRowKey`, that stays where it was. */
export interface HeldChat extends ChatPlace {
  key: string
}

/** Where an unpinned chat's state puts it. */
export function placeOf(row: SessionInfo, { dots, outcomes, turns }: ChatStates): ChatPlace {
  const start = turns.get(row.id)

  if (rowDotState(row, dots) === 'needs-input') {
    return { section: 'needsYou' }
  }

  if (start !== undefined && liveStateIsOf(row)) {
    return { section: 'working', start }
  }

  return { section: rowOutcome(outcomes, row) ? 'finished' : 'rest' }
}

/** Each chat lands in one section. A pin holds a chat in Pinned, where its row says how it is doing;
 *  unpinned, it goes where its state puts it. */
export function arrangeInbox({
  archived,
  held,
  listed,
  pinned,
  rows,
  ...states
}: ChatStates & {
  /** The Archived view, which has no Finished. */
  archived: boolean
  held?: HeldChat | null
  /** Whether a chat is shown that neither asks for the user nor runs: one of a hidden agent is not. */
  listed: (row: SessionInfo) => boolean
  pinned: readonly SessionInfo[]
  /** In list order; may repeat the pinned chats. */
  rows: readonly SessionInfo[]
}): InboxSections {
  const pinnedKeys = new Set(pinned.map(row => sessionRowKey(row)))
  const sections: InboxSections = { finished: [], needsYou: [], pinned: [...pinned], rest: [], working: [] }
  const startedAt = new Map<SessionInfo, number>()

  for (const row of rows) {
    const key = sessionRowKey(row)

    if (pinnedKeys.has(key)) {
      continue
    }

    const { section, start = 0 } = held?.key === key ? held : placeOf(row, states)

    if (section === 'needsYou' || section === 'working' || listed(row)) {
      startedAt.set(row, start)
      sections[archived && section === 'finished' ? 'rest' : section].push(row)
    }
  }

  sections.working.sort((a, b) => startedAt.get(a)! - startedAt.get(b)! || a.id.localeCompare(b.id))

  return sections
}
