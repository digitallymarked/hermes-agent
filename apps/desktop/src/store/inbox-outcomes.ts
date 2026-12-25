/**
 * How the last turn of a chat ended, for the Inbox to say so until the user has read it.
 *
 * Only the gateway's word counts: its end-of-turn event, or the outcome `session.active_list` reports for a
 * turn this window saw running and missed the end of. A chat that merely stopped being busy (a dropped
 * socket, a reload) proves nothing, and old unread chats never gain a label they did not earn.
 *
 * Stored ids are unique only within one gateway and profile, so a record is kept per owner, under the
 * chat's lineage root: compression changes the id, not the chat.
 */
import { sessionOwnerKey } from '@/app/chat/sidebar/simplified-session-identity'
import { persistentAtom } from '@/lib/persisted'
import { readJson } from '@/lib/storage'
import type { SessionInfo } from '@/types/hermes'

import type { AgentSidebarOwner } from './agent-sidebar-preferences'
import { $inboxShowing } from './chat-inbox'
import { $activeGatewayProfile } from './profile'
import {
  $sessions,
  $unreadFinishedSessionIds,
  lineageAliases,
  ownerLookupSessionRows,
  sessionMatchesStoredId,
  sessionPinId
} from './session'
import { $focusedStoredSessionId } from './session-focus'
import type { SessionOwnerScope } from './session-request-router'
import { $workingSessionIds, knownOwnerForSession, runtimeSessionOwner } from './session-states'
import { isMessagingCompletion } from './session-unread'

export type InboxOutcomeKind = 'failed' | 'finished'

export interface InboxOutcome {
  at: number
  /** The label, until the chat is read or runs again. */
  kind?: InboxOutcomeKind
  /** The backend session `turn` counts within. */
  session: string
  /** The newest turn accounted for (its execution generation), so a repeated or late end changes nothing. */
  turn?: number
}

type Outcomes = Readonly<Record<string, InboxOutcome>>

interface Turn {
  /** The agent whose gateway was asked, for a turn that no event has told of. */
  owner?: SessionOwnerScope
  runtimeId: string
  storedSessionId: string
  turn?: number
}

const STORAGE_KEY = 'hermes.desktop.inboxOutcomes.v1'
const MAX_OUTCOMES = 200

export const $inboxOutcomes = persistentAtom<Outcomes>(STORAGE_KEY, {})

const rowKeys = (row: SessionInfo): string[] =>
  [row.id, row._lineage_root_id, ...(row._lineage_ids ?? [])].flatMap(id => (id ? [sessionOwnerKey(row, id)] : []))

function newest(outcomes: Outcomes, keys: readonly string[]): InboxOutcome | undefined {
  return keys.flatMap(key => outcomes[key] ?? []).sort((a, b) => b.at - a.at)[0]
}

/** The label of a listed chat. */
export const rowOutcome = (outcomes: Outcomes, row: SessionInfo): InboxOutcomeKind | undefined =>
  newest(outcomes, rowKeys(row))?.kind

/** Where a chat's record lives, and every key an earlier id of it may have left one under. */
interface Place {
  key: string
  keys: string[]
}

function locate(id: string, owner: SessionOwnerScope): Place {
  const rows = ownerLookupSessionRows().filter(row => sessionMatchesStoredId(row, id))

  const named = owner
    ? typeof owner === 'string'
      ? { id, profile: owner }
      : { connection_id: owner.connectionId, id, profile: owner.targetProfile || owner.profile }
    : null

  // With no proven owner, the one agent that lists the chat has it; between several, the agent in view.
  const lone = new Set(rows.map(row => sessionOwnerKey(row, id))).size === 1 ? rows[0] : null
  const mine = sessionOwnerKey(named ?? lone ?? { id, profile: $activeGatewayProfile.get() }, id)
  const row = rows.find(candidate => sessionOwnerKey(candidate, id) === mine)

  return row
    ? { key: sessionOwnerKey(row, sessionPinId(row)), keys: [...rowKeys(row), mine] }
    : { key: mine, keys: [mine] }
}

function write({ key, keys }: Place, outcome: InboxOutcome): void {
  const others = Object.entries($inboxOutcomes.get()).filter(([other]) => other !== key && !keys.includes(other))
  const entries = [...others, [key, outcome] as const].sort(([, a], [, b]) => b.at - a.at)
  $inboxOutcomes.set(Object.fromEntries(entries.slice(0, MAX_OUTCOMES)))
}

/** The chat being read: on screen in a window that has focus. */
function readingKey(): null | string {
  const focused = document.hasFocus() ? $focusedStoredSessionId.get() : null

  return focused ? locate(focused, knownOwnerForSession(focused)).key : null
}

const placeOf = ({ owner, runtimeId, storedSessionId }: Turn): Place =>
  locate(storedSessionId, runtimeSessionOwner(runtimeId) ?? owner)

/** The gateway runs this turn, so whatever came before it is over. */
export function noteTurnRunning(running: Turn): void {
  const { runtimeId, turn } = running

  if (!$inboxShowing.get() || turn === undefined) {
    return
  }

  const place = placeOf(running)
  const known = newest($inboxOutcomes.get(), place.keys)
  const ended = known?.session === runtimeId ? (known.turn ?? -1) : -1

  if (ended < turn - 1 || (ended === turn - 1 && known?.kind)) {
    write(place, { at: Date.now(), session: runtimeId, turn: turn - 1 })
  }
}

/** The gateway ended a turn; `kind` is null when the user stopped it. The chat being read needs no label. */
export function noteTurnEnded(end: Turn & { kind: InboxOutcomeKind | null }): void {
  const { kind, runtimeId, turn } = end

  if (!$inboxShowing.get()) {
    return
  }

  const place = placeOf(end)
  const known = newest($inboxOutcomes.get(), place.keys)
  const ended = known?.session === runtimeId ? known.turn : undefined

  // A turn's own later word may correct a label still showing, never bring back one already read.
  if (turn !== undefined && ended !== undefined && (turn < ended || (turn === ended && !known?.kind))) {
    return
  }

  write(place, {
    at: Date.now(),
    kind: kind && readingKey() !== place.key ? kind : undefined,
    session: runtimeId,
    turn: turn ?? ended
  })
}

/** `session.active_list` names the last turn of an idle chat. News only for a turn seen running before. */
export function noteTurnMissed(missed: Turn & { outcome: null | string | undefined }): void {
  const { outcome, runtimeId, storedSessionId, turn } = missed
  const isNews = (known?: InboxOutcome) =>
    known?.session === runtimeId && turn !== undefined && turn > (known.turn ?? turn)

  // The poll names every idle chat, so the few records are asked before the chat is looked up.
  if (
    !outcome ||
    !Object.values($inboxOutcomes.get()).some(isNews) ||
    !isNews(newest($inboxOutcomes.get(), placeOf(missed).keys))
  ) {
    return
  }

  // A messaging chat's reply went to its own app, so nobody is owed a label here.
  const told = outcome !== 'interrupted' && !isMessagingCompletion(storedSessionId)
  noteTurnEnded({ ...missed, kind: told ? (outcome === 'failed' ? 'failed' : 'finished') : null })
}

/** What every record of one agent starts with: a key is `sessionOwnerKey`'s `[connection, profile, id]`. */
const ownerPrefix = ({ connectionId, profile }: AgentSidebarOwner) =>
  `${JSON.stringify([connectionId?.trim() || 'local', profile.trim() || 'default']).slice(0, -1)},`

/** A removed profile's records go with it, or a later profile of its name would show them; a renamed one's
 *  move to the new name (`dropTilesForProfile`, `migrateTilesForProfile`). */
export function rekeyInboxOutcomes(from: AgentSidebarOwner, to?: AgentSidebarOwner): void {
  const prefix = ownerPrefix(from)
  const moved = to && ownerPrefix(to)
  const entries = Object.entries($inboxOutcomes.get())

  if (entries.some(([key]) => key.startsWith(prefix))) {
    $inboxOutcomes.set(
      Object.fromEntries(
        entries.flatMap(([key, outcome]) =>
          !key.startsWith(prefix) ? [[key, outcome]] : moved ? [[moved + key.slice(prefix.length), outcome]] : []
        )
      )
    )
  }
}

function forget(id: string, owner: SessionOwnerScope = knownOwnerForSession(id)): void {
  // The watch runs with the Inbox off too, so that labels left from when it was on are not waiting when
  // it comes back. With none to take away, a focus change must not cost a search of every chat.
  if (!Object.values($inboxOutcomes.get()).some(known => known.kind)) {
    return
  }

  const place = locate(id, owner)
  const known = newest($inboxOutcomes.get(), place.keys)

  if (known?.kind) {
    write(place, { ...known, kind: undefined })
  }
}

/** The user marked this chat read. */
export function forgetRowOutcome(row: SessionInfo): void {
  const profile = row.profile || 'default'
  forget(row.id, row.connection_id ? { connectionId: row.connection_id, profile } : profile)
}

function forgetReading(): void {
  const focused = document.hasFocus() ? $focusedStoredSessionId.get() : null

  if (focused) {
    forget(focused)
  }
}

/** A label goes when its chat is read, marked read, or runs again. Returns the stop. */
export function watchInboxOutcomes(): () => void {
  let working: readonly string[] = $workingSessionIds.get()
  let unread: readonly string[] = $unreadFinishedSessionIds.get()

  // Another window (a chat popped out) reads and labels chats too. The stored record, not the event's:
  // events queue, and an older one must not undo what was written here since.
  const adopt = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY) {
      $inboxOutcomes.set(readJson<Outcomes>(STORAGE_KEY) ?? {})
    }
  }

  const stops = [
    $focusedStoredSessionId.subscribe(forgetReading),
    $workingSessionIds.listen(next => {
      const started = next.filter(id => !working.includes(id))
      working = next
      started.forEach(id => forget(id))
    }),
    $unreadFinishedSessionIds.listen(next => {
      const gone = unread.filter(id => !lineageAliases(id, $sessions.get()).some(alias => next.includes(alias)))
      unread = next
      // Coming on screen drops the unread mark even in a window nobody is looking at.
      gone.filter(id => document.hasFocus() || id !== $focusedStoredSessionId.get()).forEach(id => forget(id))
    })
  ]

  window.addEventListener('focus', forgetReading)
  window.addEventListener('storage', adopt)

  return () => {
    stops.forEach(stop => stop())
    window.removeEventListener('focus', forgetReading)
    window.removeEventListener('storage', adopt)
  }
}
