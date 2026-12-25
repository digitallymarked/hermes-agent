import type { SessionInfo } from '@/hermes'
import { type InboxOutcomes, rowOutcome } from '@/store/inbox-outcomes'
import { hasLiveTurn, rowDotState, type SessionDotState } from '@/store/session-dot-state'
import { liveStateIsOf } from '@/store/session-live-source'

import { sessionRowKey } from '../simplified-session-identity'

type DotStates = Readonly<Record<string, SessionDotState>>

/** A reply shorter than this finishes in its place instead of jumping down to Working and back. */
export const DOCK_AFTER_MS = 2_000

export interface TurnTracker {
  /** Running chats that belong in Working, with the start that orders them (epoch ms). */
  docked: ReadonlyMap<string, number>
  /** When a turn still in its place is due to dock. */
  nextCheckAt: null | number
  turns: ReadonlyMap<string, { seenAt: number; startedAt: number }>
}

/** Follow each running turn from the first moment it is seen, through a wait for the user. Its start is fixed
 *  then, so Working keeps its order however busy a chat gets. Turns already running on load (`previous` null)
 *  dock at once. `unconfirmed` chats lost their connection mid-turn: until the backend answers they stay put. */
export function trackTurns(
  previous: null | TurnTracker,
  dots: DotStates,
  startedAt: Readonly<Record<string, null | number | undefined>>,
  now: number,
  unconfirmed: readonly string[] = []
): TurnTracker {
  const turns = new Map<string, { seenAt: number; startedAt: number }>()
  const docked = new Map<string, number>()
  let nextCheckAt: null | number = null

  const live = Object.keys(dots).filter(id => hasLiveTurn(dots[id]))

  for (const id of new Set([...live, ...unconfirmed.filter(held => previous?.turns.has(held))])) {
    const turn = previous?.turns.get(id) ?? {
      seenAt: previous ? now : now - DOCK_AFTER_MS,
      startedAt: startedAt[id] ?? now
    }
    const dueAt = turn.seenAt + DOCK_AFTER_MS
    turns.set(id, turn)

    if (dueAt <= now) {
      docked.set(id, turn.startedAt)
    } else {
      nextCheckAt = Math.min(nextCheckAt ?? dueAt, dueAt)
    }
  }

  return { docked, nextCheckAt, turns }
}

export interface InboxSections {
  /** Ended, well or not, and not read since. */
  finished: SessionInfo[]
  needsYou: SessionInfo[]
  pinned: SessionInfo[]
  rest: SessionInfo[]
  working: SessionInfo[]
}

/** Each chat lands in one section. A pin holds a chat in Pinned, where its row says how it is doing;
 *  unpinned, it goes where its state puts it. */
export function arrangeInbox({
  archived,
  dots,
  listed,
  outcomes,
  pinned,
  rows,
  turns
}: {
  /** The Archived view, which has no Finished. */
  archived: boolean
  dots: DotStates
  /** Whether a chat is shown that neither asks for the user nor runs: one of a hidden agent is not. */
  listed: (row: SessionInfo) => boolean
  outcomes: InboxOutcomes
  pinned: readonly SessionInfo[]
  /** In list order; may repeat the pinned chats. */
  rows: readonly SessionInfo[]
  turns: ReadonlyMap<string, number>
}): InboxSections {
  const pinnedKeys = new Set(pinned.map(row => sessionRowKey(row)))
  const sections: InboxSections = { finished: [], needsYou: [], pinned: [...pinned], rest: [], working: [] }

  for (const row of rows) {
    if (pinnedKeys.has(sessionRowKey(row))) {
      continue
    }

    if (rowDotState(row, dots) === 'needs-input') {
      sections.needsYou.push(row)
    } else if (turns.has(row.id) && liveStateIsOf(row)) {
      sections.working.push(row)
    } else if (listed(row)) {
      sections[!archived && rowOutcome(outcomes, row) ? 'finished' : 'rest'].push(row)
    }
  }

  sections.working.sort((a, b) => turns.get(a.id)! - turns.get(b.id)! || a.id.localeCompare(b.id))

  return sections
}
