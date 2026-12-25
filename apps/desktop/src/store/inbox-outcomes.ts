/**
 * How the last turn of a chat ended, for the Inbox to say so until the user has read it.
 *
 * Only the gateway's word counts: its end-of-turn event, or the outcome `session.active_list` reports for a
 * turn this window saw running and missed the end of, or that no window here saw at all while its chat is
 * unread. A chat that merely stopped being busy (a dropped socket, a reload), or is only unread, proves nothing.
 *
 * Stored ids are unique only within one gateway and profile, so a record is kept per owner, under the
 * chat's lineage root: compression changes the id, not the chat.
 */
import { atom, computed } from 'nanostores'

import { ambientOwnerConnectionId } from '@/api/client'
import { sessionOwnerKey } from '@/app/chat/sidebar/simplified-session-identity'
import { persistentAtom } from '@/lib/persisted'
import { isMessagingSource } from '@/lib/session-source'
import { readJson } from '@/lib/storage'
import type { SessionInfo } from '@/types/hermes'

import type { AgentSidebarOwner } from './agent-sidebar-preferences'
import { $inboxShowing } from './chat-inbox'
import { connectionsAlike } from './fleet-roster'
import { $activeGatewayProfile } from './profile'
import {
  $lastReadAtBySessionId,
  $sessions,
  $unreadFinishedSessionIds,
  lineageAliases,
  ownerLookupSessionRows,
  sessionMatchesStoredId,
  sessionPinId
} from './session'
import { $focusedStoredSessionId } from './session-focus'
import { $userSessionOpenRevision } from './session-open-intent'
import type { SessionOwnerScope } from './session-request-router'
import { $workingSessionIds, knownOwnerForSession, runtimeSessionOwner } from './session-states'
import { isMessagingCompletion } from './session-unread'
import { $unreadWriteGuard, guardedUnread } from './session-unread-remote'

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

export type InboxOutcomes = Readonly<Record<string, InboxOutcome>>

interface Turn {
  /** The agent whose gateway was asked, for a turn that no event has told of. */
  owner?: SessionOwnerScope
  runtimeId: string
  storedSessionId: string
  turn?: number
}

const STORAGE_KEY = 'hermes.desktop.inboxOutcomes.v1'
const MAX_OUTCOMES = 200

export const $inboxOutcomes = persistentAtom<InboxOutcomes>(STORAGE_KEY, {})

/** The connections that list this chat: its own, and where its gateway is saved twice the other one. */
const connectionsOf = (row: SessionInfo) => connectionsAlike(row.connection_id || ambientOwnerConnectionId())

const rowKeys = (row: SessionInfo): string[] =>
  connectionsOf(row).flatMap(connection_id =>
    [row.id, row._lineage_root_id, ...(row._lineage_ids ?? [])].flatMap(id =>
      id ? [sessionOwnerKey({ ...row, connection_id }, id)] : []
    )
  )

function newest(outcomes: InboxOutcomes, keys: readonly string[]): InboxOutcome | undefined {
  return keys.flatMap(key => outcomes[key] ?? []).sort((a, b) => b.at - a.at)[0]
}

/** Whether all that has become of a chat since this record is that it was read. */
const onlyRead = (outcome: InboxOutcome, now: InboxOutcome | undefined): boolean =>
  now?.at === outcome.at && now.turn === outcome.turn && !now.kind

/** A label that reading took from a chat. */
interface TakenLabel {
  key: string
  /** The record that had it. */
  outcome: InboxOutcome
}

/** The label that the chat on screen had when it was read. The row keeps it, and with it its place in the list,
 *  until the reader goes on to another chat, so that opening a chat moves nothing under the pointer. It is this
 *  window's own, in memory: in another one, and after a reload, a chat that was read is where it belongs. */
const $kept = atom<null | TakenLabel>(null)

/** The records as this window shows them. */
export const $shownOutcomes = computed([$inboxOutcomes, $kept], (outcomes, kept) =>
  kept ? { ...outcomes, [kept.key]: kept.outcome } : outcomes
)

/** The label of a listed chat. */
export const rowOutcome = (outcomes: InboxOutcomes, row: SessionInfo): InboxOutcomeKind | undefined =>
  newest(outcomes, rowKeys(row))?.kind

/** Where a chat's record lives, and every key an earlier id of it may have left one under. */
interface Place {
  key: string
  keys: string[]
}

/** A chat as a row names it: by its owner, where that is known. */
const named = (id: string, owner: SessionOwnerScope) =>
  owner
    ? typeof owner === 'string'
      ? { id, profile: owner }
      : { connection_id: owner.connectionId, id, profile: owner.targetProfile || owner.profile }
    : null

function locate(id: string, owner: SessionOwnerScope): Place {
  const rows = ownerLookupSessionRows().filter(row => sessionMatchesStoredId(row, id))

  // With no proven owner, the one agent that lists the chat has it; between several, the agent in view.
  const lone = new Set(rows.map(row => sessionOwnerKey(row, id))).size === 1 ? rows[0] : null
  const mine = sessionOwnerKey(named(id, owner) ?? lone ?? { id, profile: $activeGatewayProfile.get() }, id)
  const row = rows.find(candidate => sessionOwnerKey(candidate, id) === mine)

  return row
    ? {
        key: sessionOwnerKey({ ...row, connection_id: connectionsOf(row)[0] }, sessionPinId(row)),
        keys: [...rowKeys(row), mine]
      }
    : { key: mine, keys: [mine] }
}

function write({ key, keys }: Place, outcome: InboxOutcome): void {
  const others = Object.entries($inboxOutcomes.get()).filter(([other]) => other !== key && !keys.includes(other))
  const entries = [...others, [key, outcome] as const].sort(([, a], [, b]) => b.at - a.at)
  $inboxOutcomes.set(Object.fromEntries(entries.slice(0, MAX_OUTCOMES)))
  dropKept(key)
}

/** A kept label is of the turn before: whatever happens to the chat next is newer. */
function dropKept(key: string): void {
  if ($kept.get()?.key === key) {
    $kept.set(null)
  }
}

const keyOf = (id: string): string => locate(id, knownOwnerForSession(id)).key

/** The chat on screen, whether or not anyone is looking at this window. */
function openKey(): null | string {
  const open = $focusedStoredSessionId.get()

  return open ? keyOf(open) : null
}

/** The chat being read: on screen in a window that has focus. */
const readingKey = (): null | string => (document.hasFocus() ? openKey() : null)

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

/** A turn that the poll says is over, with the label for it. */
type PolledEnd = Turn & { kind: InboxOutcomeKind; turn: number }

/** The last one of each idle chat, by `sessionOwnerKey`. The poll can come before the list that says which chats are
 *  unread, and waits here for it. */
const polledEnds = new Map<string, PolledEnd>()

/** `session.active_list` names the last turn of an idle chat. That is news for one seen running before; for the
 *  others `labelUnread` tells. */
export function noteTurnMissed(missed: Turn & { outcome: null | string | undefined }): void {
  const { outcome, owner, runtimeId, storedSessionId, turn } = missed

  if (!outcome || turn === undefined || !$inboxShowing.get()) {
    return
  }

  const kind = outcome === 'interrupted' ? null : outcome === 'failed' ? 'failed' : 'finished'
  const chat = named(storedSessionId, owner)
  const key = chat && sessionOwnerKey(chat, storedSessionId)

  if (key && kind) {
    polledEnds.set(key, { kind, owner, runtimeId, storedSessionId, turn })
  } else if (key) {
    polledEnds.delete(key)
  }

  const isNews = (known?: InboxOutcome) => known?.session === runtimeId && turn > (known.turn ?? turn)

  // The poll names every idle chat, so the few records are asked before the chat is looked up.
  if (Object.values($inboxOutcomes.get()).some(isNews) && isNews(newest($inboxOutcomes.get(), placeOf(missed).keys))) {
    // A messaging chat's reply went to its own app, so nobody is owed a label here.
    noteTurnEnded({ ...missed, kind: isMessagingCompletion(storedSessionId) ? null : kind })
  }
}

function isUnread(row: SessionInfo): boolean {
  const write = $unreadWriteGuard.get().get(row.id)

  // A mark on its way can still be refused.
  return (
    !write?.pending &&
    (guardedUnread(row, write) || $unreadFinishedSessionIds.get().some(id => sessionMatchesStoredId(row, id)))
  )
}

/** Label the unread chats whose last turn the gateway says is over and nothing here has an account of: it ran while
 *  the app was closed, or for another one. */
export function labelUnread(): void {
  if (polledEnds.size === 0) {
    return
  }

  for (const row of $sessions.get()) {
    if (!isUnread(row) || isMessagingSource(row.source)) {
      continue
    }

    const keys = rowKeys(row)
    const [end] = keys.flatMap(key => polledEnds.get(key) ?? []).sort((a, b) => b.turn - a.turn)
    const known = newest($inboxOutcomes.get(), keys)

    // It had its label then, or was read.
    const accounted = end && known?.session === end.runtimeId && end.turn <= (known.turn ?? end.turn)

    if (end && !accounted) {
      noteTurnEnded(end)
    }
  }
}

/** What every record of one agent starts with: a key is `sessionOwnerKey`'s `[connection, profile, id]`. */
const ownerPrefix = ({ connectionId, profile }: AgentSidebarOwner) =>
  `${JSON.stringify([connectionId?.trim() || 'local', profile.trim() || 'default']).slice(0, -1)},`

/** A removed profile's records go with it, or a later profile of its name would show them; a renamed one's
 *  move to the new name (`dropTilesForProfile`, `migrateTilesForProfile`, and rename-profile-dialog.tsx for one on
 *  another gateway). */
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

function forget(id: string, owner: SessionOwnerScope = knownOwnerForSession(id)): null | TakenLabel {
  // The watch runs with the Inbox off too, so that labels left from when it was on are not waiting when
  // it comes back. With none to take away, a focus change must not cost a search of every chat.
  if (!Object.values($inboxOutcomes.get()).some(known => known.kind)) {
    return null
  }

  const place = locate(id, owner)
  const outcome = newest($inboxOutcomes.get(), place.keys)

  if (!outcome?.kind) {
    return null
  }

  write(place, { ...outcome, kind: undefined })

  return { key: place.key, outcome }
}

// The label taken in this very moment. `openSession` and the menu's Mark as read both take the chat's unread mark
// away first, and with it the label, and only then say which of the two it is.
let justTaken: null | TakenLabel = null

/** Reading takes a chat's label. The one on screen keeps it here meanwhile. */
function read(id: string, owner?: SessionOwnerScope): void {
  const taken = forget(id, owner)

  if (taken) {
    justTaken = taken
    queueMicrotask(() => (justTaken = null))
  }

  if (taken && taken.key === openKey()) {
    $kept.set(taken)
  }
}

/** The user marked this chat read. Returns what puts its label back where that could not be saved, unless the chat
 *  has run or was opened since. */
export function forgetRowOutcome(row: SessionInfo): () => void {
  const profile = row.profile || 'default'
  const owner = row.connection_id ? { connectionId: row.connection_id, profile } : profile
  const place = locate(row.id, owner)
  const seenAt = () => $lastReadAtBySessionId.get()[row.id]
  read(row.id, owner)
  const taken = justTaken?.key === place.key ? justTaken : null
  const seen = seenAt()

  return () => {
    const running = $workingSessionIds.get().includes(row.id)
    const opened = seenAt() !== seen || readingKey() === place.key

    if (taken && !running && !opened && onlyRead(taken.outcome, newest($inboxOutcomes.get(), place.keys))) {
      write(place, taken.outcome)
    }
  }
}

function readOpenChat(): void {
  const focused = document.hasFocus() ? $focusedStoredSessionId.get() : null

  if (focused) {
    read(focused)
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
      const key = openKey() ?? ''
      const had = newest($inboxOutcomes.get(), [key])
      $inboxOutcomes.set(readJson<InboxOutcomes>(STORAGE_KEY) ?? {})
      const has = newest($inboxOutcomes.get(), [key])

      // Read over there, it is still the one on screen here.
      if (had?.kind && onlyRead(had, has)) {
        $kept.set({ key, outcome: had })
      }
    }
  }

  const stops = [
    $focusedStoredSessionId.subscribe(() => {
      if ($kept.get() && $kept.get()?.key !== openKey()) {
        $kept.set(null)
      }

      readOpenChat()
    }),
    $workingSessionIds.listen(next => {
      const started = next.filter(id => !working.includes(id))
      working = next
      started.forEach(id => forget(id))

      if ($kept.get()) {
        started.forEach(id => dropKept(keyOf(id)))
      }
    }),
    $unreadFinishedSessionIds.listen(next => {
      const gone = unread.filter(id => !lineageAliases(id, $sessions.get()).some(alias => next.includes(alias)))
      unread = next
      // Coming on screen drops the unread mark even in a window nobody is looking at.
      gone.filter(id => document.hasFocus() || id !== $focusedStoredSessionId.get()).forEach(id => read(id))
      labelUnread()
    }),
    $sessions.listen(labelUnread),
    // The user opened the chat, which comes on screen a few frames later.
    $userSessionOpenRevision.listen(() => justTaken && $kept.set(justTaken)),
    () => $kept.set(null),
    () => polledEnds.clear()
  ]

  window.addEventListener('focus', readOpenChat)
  window.addEventListener('storage', adopt)

  return () => {
    stops.forEach(stop => stop())
    window.removeEventListener('focus', readOpenChat)
    window.removeEventListener('storage', adopt)
  }
}
