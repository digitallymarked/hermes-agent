/**
 * How the last turn of a chat ended, for the Inbox to say so until the user has read it.
 *
 * Only the gateway's word counts: its end-of-turn event, or the outcome `session.active_list` reports for a
 * turn this window saw running and missed the end of, or that no window here saw at all while its chat is
 * unread. A chat that merely stopped being busy (a dropped socket, a reload), or is only unread, proves nothing.
 *
 * A chat has one record: the last turn of it known here, and whether that was read. Whether someone read it, or
 * marked it unread, in another app is its list's to say, and of that turn only a list from after its end can. The
 * gateway gives the chat's counters along with the turn it tells of, and the rows of a list have them too.
 *
 * Stored ids are unique only within one gateway and profile, so a record is kept per owner, under the
 * chat's lineage root: compression changes the id, not the chat.
 */
import { atom, batch, computed } from 'nanostores'

import { ambientOwnerConnectionId } from '@/api/client'
import { sessionOwnerKey } from '@/app/chat/sidebar/simplified-session-identity'
import { ambiguousSessionIds } from '@/app/chat/sidebar/simplified-session-model'
import { persistentAtom } from '@/lib/persisted'
import { isMessagingSource } from '@/lib/session-source'
import { stableArray } from '@/lib/stable-array'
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
import { $focusedStoredSessionId, $shownStoredSessionId } from './session-focus'
import { listedTurns, liveStateIsOf } from './session-live-source'
import { $userSessionOpenRevision } from './session-open-intent'
import type { SessionOwnerScope } from './session-request-router'
import { $workingSessionIds, knownOwnerForSession, runtimeSessionOwner } from './session-states'
import { isMessagingCompletion } from './session-unread'
import { $unreadWriteGuard, guardedUnread } from './session-unread-remote'
import { isSidebarSnapshotRow } from './sidebar-snapshot'
import { isAuxiliaryWindow } from './windows'

export type InboxOutcomeKind = 'failed' | 'finished'

/** The last turn of a chat. */
export interface InboxOutcome {
  /** When it was noted. The next turn of the chat has another time. */
  at: number
  /** Its label. Null for none: the user stopped it, or the next one has begun. Absent until its end is known. */
  kind?: InboxOutcomeKind | null
  /** Its last message, where its end was heard here and named one. */
  message?: number
  read?: boolean
  /** The `runtime_revision` that the chat's row had as the end was noted, null for none. That counts the ends of
   *  turns, so a row that still has it is from before. */
  revision?: null | number
  /** The backend session `turn` counts within. */
  session: string
  /** Its execution generation, or how far its gateway has counted since without another turn. */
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

/** `kind` is null when the user stopped the turn. `message` is the last one that it saved. */
type TurnEnd = Turn & { kind: InboxOutcomeKind | null; message?: number }

/** The last turn of an idle chat by its gateway's word, and the chat's counters (`runtime_*`) as of that. */
interface ToldEnd extends TurnEnd {
  generation: number
  revision: number
  turn: number
}

/** A record: whose it is, and when it was noted. */
interface RecordName {
  at: number
  key: string
}

const STORAGE_KEY = 'hermes.desktop.inboxLastTurns.v1'
const MAX_OUTCOMES = 200

export const $inboxOutcomes = persistentAtom<InboxOutcomes>(STORAGE_KEY, {})

/** The connections that list this chat: its own, and where its gateway is saved twice the other one. */
const connectionsOf = (row: SessionInfo) => connectionsAlike(row.connection_id || ambientOwnerConnectionId())

const idsOf = (row: SessionInfo): string[] =>
  [row.id, row._lineage_root_id, ...(row._lineage_ids ?? [])].flatMap(id => id || [])

const rowKeys = (row: SessionInfo): string[] =>
  connectionsOf(row).flatMap(connection_id => idsOf(row).map(id => sessionOwnerKey({ ...row, connection_id }, id)))

function newest(outcomes: InboxOutcomes, keys: readonly string[]): InboxOutcome | undefined {
  return keys.flatMap(key => outcomes[key] ?? []).sort((a, b) => b.at - a.at)[0]
}

const isLabel = ({ kind, read }: InboxOutcome): boolean => Boolean(kind) && !read

/** Whether the chat's row counts no turn after this one. */
const isLast = ({ turn = Infinity }: InboxOutcome, row: SessionInfo): boolean => turn >= (row.runtime_generation ?? 0)

/** A record, where its turn counts within this backend session. */
const countedIn = (session: string, record: InboxOutcome | undefined): InboxOutcome | undefined =>
  record?.session === session ? record : undefined

/** The record whose label the chat on screen had when it was read. The row keeps that, and with it its place in the
 *  list, until the reader goes on to another chat, so that opening a chat moves nothing under the pointer. It is this
 *  window's own, in memory: in another one, and after a reload, a chat that was read is where it belongs. */
const $kept = atom<null | RecordName>(null)

/** The records as this window shows them. */
export const $shownOutcomes = computed([$inboxOutcomes, $kept], (outcomes, kept) => {
  const record = kept ? outcomes[kept.key] : undefined

  // No turn to go by: opening a chat can count in its row as another one does.
  return kept && record?.at === kept.at
    ? { ...outcomes, [kept.key]: { ...record, read: false, turn: undefined } }
    : outcomes
})

/** The label of a listed chat. */
export function rowOutcome(outcomes: InboxOutcomes, row: SessionInfo): InboxOutcomeKind | undefined {
  const record = newest(outcomes, rowKeys(row))

  return record && isLabel(record) && isLast(record, row) ? (record.kind ?? undefined) : undefined
}

/** Where a chat's record lives, and every key an earlier id of it may have left one under. */
interface Place {
  key: string
  keys: string[]
  row?: SessionInfo
}

const placeOfRow = (row: SessionInfo): Place => ({
  key: sessionOwnerKey({ ...row, connection_id: connectionsOf(row)[0] }, sessionPinId(row)),
  keys: rowKeys(row),
  row
})

/** A chat as a row names it: by its owner, where that is known. */
const named = (id: string, owner: SessionOwnerScope) =>
  owner
    ? typeof owner === 'string'
      ? { id, profile: owner }
      : { connection_id: owner.connectionId, id, profile: owner.targetProfile || owner.profile }
    : null

/** `asked` is the agent whose gateway told of the chat. It goes first: another gateway can have a copy of the chat, and
 *  `owner` can be of an event from there. */
function locate(id: string, owner: SessionOwnerScope, asked?: SessionOwnerScope): Place {
  const rows = ownerLookupSessionRows().filter(row => sessionMatchesStoredId(row, id))

  // With no proven owner, the one agent that lists the chat has it; between several, the agent in view.
  const lone = new Set(rows.map(row => sessionOwnerKey(row, id))).size === 1 ? rows[0] : null
  const chat = named(id, owner) ?? lone ?? { id, profile: $activeGatewayProfile.get() }

  for (const one of [named(id, asked), chat]) {
    const key = one && sessionOwnerKey(one, id)
    const row = rows.find(candidate => sessionOwnerKey(candidate, id) === key)

    if (key && row) {
      const place = placeOfRow(row)

      return { ...place, keys: [...place.keys, key] }
    }
  }

  const key = sessionOwnerKey(chat, id)

  return { key, keys: [key] }
}

/** The chat on screen, whether or not anyone is looking at this window. */
function openKey(): null | string {
  const open = $shownStoredSessionId.get()

  return open ? locate(open, knownOwnerForSession(open)).key : null
}

/** The chat being read: on screen in a window that has focus. */
const readingKey = (): null | string => (document.hasFocus() ? openKey() : null)

const placeOf = ({ owner, runtimeId, storedSessionId }: Turn): Place =>
  locate(storedSessionId, runtimeSessionOwner(runtimeId) ?? owner, owner)

const latest = ({ keys }: Place): InboxOutcome | undefined => newest($inboxOutcomes.get(), keys)

let stamped = 0

/** The time, and later than any before it. */
const stamp = (): number => (stamped = Math.max(Date.now(), stamped + 1))

function write(place: Place, record: InboxOutcome): void {
  const { key, keys } = place
  const before = latest(place)
  const others = Object.entries($inboxOutcomes.get()).filter(([other]) => other !== key && !keys.includes(other))
  $inboxOutcomes.set(Object.fromEntries([...others, [key, record]]))

  if (record.read && before?.at === record.at && isLabel(before) && key === openKey()) {
    $kept.set({ at: record.at, key })
  }
}

/** The chat being read needs no label. It has one if it is marked unread after all. A messaging chat's reply went to
 *  its own app, so nobody is owed one there. */
const ended = (place: Place, { kind, message, runtimeId, storedSessionId }: TurnEnd, turn?: number): InboxOutcome => ({
  at: stamp(),
  kind: isMessagingCompletion(storedSessionId) ? null : kind,
  message,
  read: readingKey() === place.key,
  revision: place.row?.runtime_revision ?? null,
  session: runtimeId,
  turn
})

/** The gateway runs this turn, so whatever came before it is over. An older gateway gives it no number. */
export function noteTurnRunning(running: Turn): void {
  const { runtimeId, turn } = running

  if (!$inboxShowing.get()) {
    return
  }

  const place = placeOf(running)
  const known = latest(place)

  if (turn === undefined ? known?.kind : (countedIn(runtimeId, known)?.turn ?? -1) < turn) {
    write(place, { at: stamp(), session: runtimeId, turn })
  }
}

/** The gateway ended a turn. */
export function noteTurnEnded(end: TurnEnd): void {
  if (!$inboxShowing.get()) {
    return
  }

  const place = placeOf(end)
  const known = countedIn(end.runtimeId, latest(place))
  const turn = known?.turn ?? -1
  const isOver = known?.read || known?.kind === null

  // A turn's own later word may correct a label still showing, never bring back one already read.
  if (end.turn !== undefined && (end.turn < turn || (end.turn === turn && isOver))) {
    return
  }

  write(place, ended(place, end, end.turn ?? known?.turn))
}

// The gateways' last words, by `sessionOwnerKey`. One can come before the list that says who has read the chat, and
// waits here for it.
const told = new Map<string, ToldEnd>()

/** `session.active_list` names the last turn of an idle chat, if it can tell how that ended. For `labelChats` to go by. */
export function noteTurnTold(
  last: Turn & { generation?: null | number; outcome?: null | string; revision?: null | number }
): void {
  const { generation, outcome, owner, revision, runtimeId, storedSessionId, turn } = last
  const chat = named(storedSessionId, owner)

  if (!chat || !$inboxShowing.get()) {
    return
  }

  const key = sessionOwnerKey(chat, storedSessionId)

  if (!outcome || turn === undefined) {
    told.delete(key)

    return
  }

  told.set(key, {
    generation: generation ?? turn,
    kind: outcome === 'interrupted' ? null : outcome === 'failed' ? 'failed' : 'finished',
    owner,
    // No list is known to be from after the end, where the gateway does not say when that was.
    revision: revision ?? Infinity,
    runtimeId,
    storedSessionId,
    turn
  })
}

/** What a chat's gateway told last, unless its list or this window knows of another turn since. */
function lastWord(place: Place, row: SessionInfo, known: InboxOutcome | undefined): ToldEnd | undefined {
  const [end] = place.keys.flatMap(key => told.get(key) ?? []).sort((a, b) => b.generation - a.generation)
  const seen = end && countedIn(end.runtimeId, known)?.turn

  return end && end.generation >= Math.max(seen ?? 0, row.runtime_generation ?? 0) ? end : undefined
}

/** The chat's record, given that this is its last turn. */
function withEnd(place: Place, known: InboxOutcome | undefined, end: ToldEnd, owed: boolean): InboxOutcome | undefined {
  const here = countedIn(end.runtimeId, known)
  const turn = here?.turn ?? -1

  // News, for one who has yet to read the chat or has followed it here.
  if (turn < end.turn || (turn === end.turn && here?.kind === undefined)) {
    return here || owed ? ended(place, end, end.generation) : known
  }

  return here?.kind !== undefined && turn < end.generation ? { ...here, turn: end.generation } : known
}

/** What its list says of reading a chat: `marked` where a person has marked it unread. */
type ListWord = 'marked' | 'read' | 'unread'

/** Brings the record of a listed chat up to what its gateway and its list have said. Answers whether its gateway has yet
 *  to tell how its last turn ended, or if that was before the chat was read. */
function bringUp(row: SessionInfo, word: ListWord | undefined, owed: boolean): boolean {
  const place = placeOfRow(row)
  const known = latest(place)
  const end = lastWord(place, row, known)
  let record = end ? withEnd(place, known, end, owed) : known

  if (record?.kind && isLast(record, row)) {
    const after = end !== undefined && (row.runtime_revision ?? -1) >= end.revision
    const recalled = word === 'marked' && readingKey() !== place.key
    const read = (word === 'read' && after) || (Boolean(record.read) && !recalled)

    record = read === Boolean(record.read) ? record : { ...record, read }
  }

  if (record && record !== known) {
    write(place, record)
  }

  return record?.kind === undefined || !isLast(record, row) ? owed : isLabel(record) && word === 'read' && !end
}

/** Every loaded chat keeps its record. Of the others the oldest go. */
function trim(): void {
  const records = Object.entries($inboxOutcomes.get())

  if (records.length <= MAX_OUTCOMES) {
    return
  }

  const loaded = new Set(ownerLookupSessionRows().flatMap(rowKeys))
  const spare = records.filter(([key]) => !loaded.has(key)).sort(([, a], [, b]) => a.at - b.at)
  const gone = new Set(spare.slice(0, records.length - MAX_OUTCOMES).map(([key]) => key))

  if (gone.size > 0) {
    $inboxOutcomes.set(Object.fromEntries(records.filter(([key]) => !gone.has(key))))
  }
}

/** The chats of which no gateway has told enough yet, for use-untold-turns.ts to ask. */
export const $untoldChats = atom<readonly SessionInfo[]>([])

// What the chats were last looked over for.
let listed: readonly SessionInfo[] = []
let marked: readonly string[] = []

/** Goes over the listed chats once, for all that their gateways and their list have said of their last turns. */
export function labelChats(): void {
  const rows = $sessions.get()
  const untold: SessionInfo[] = []
  listed = rows
  marked = $unreadFinishedSessionIds.get()

  // The window of a single chat has no list to label.
  if ($inboxShowing.get() && !isAuxiliaryWindow()) {
    const rowsOf = (ids: readonly string[]) => new Set(ids.flatMap(id => lineageAliases(id, rows)))
    const writes = $unreadWriteGuard.get()
    const running = rowsOf($workingSessionIds.get())
    const toldToRun = rowsOf(listedTurns())
    const unseen = rowsOf(marked)
    // What is kept by the bare id is of nobody where two agents have a chat of that id.
    const shared = ambiguousSessionIds(rows.filter(row => unseen.has(row.id)))
    const noted = new Set(Object.keys($inboxOutcomes.get()).map(key => (JSON.parse(key) as string[])[2]))

    const says = (row: SessionInfo): ListWord | undefined => {
      const saving = writes.get(row.id)

      // A mark on its way can still be refused, and a list saved at the last quit is no word of its gateway.
      if (saving?.pending || isSidebarSnapshotRow(row)) {
        return undefined
      }

      if (guardedUnread(row, saving)) {
        return row.last_read_at === 0 ? 'marked' : 'unread'
      }

      // Until the gateway follows who reads a chat, it is unread with more messages than were seen here.
      if (typeof row.last_read_at !== 'number') {
        return unseen.has(row.id) && !shared.has(row.id) ? 'unread' : undefined
      }

      return row.unread ? undefined : 'read'
    }

    batch(() => {
      for (const row of rows) {
        const word = says(row)
        const owed = (word === 'marked' || word === 'unread') && !isMessagingSource(row.source)
        const isUntold = (owed || idsOf(row).some(id => noted.has(id))) && bringUp(row, word, owed)
        const runs = running.has(row.id) && liveStateIsOf(row)

        // The end of a turn that runs comes by itself, unless nothing but a list has told of it.
        if (runs ? toldToRun.has(row.id) : isUntold) {
          untold.push(row)
        }
      }

      trim()
    })
  }

  $untoldChats.set(stableArray($untoldChats.get(), untold))
}

/** The last message of a chat that was seen here: the one its row tells of, or that of a turn heard to end since the row
 *  was read. 0 where that is none. */
export function lastMessageSeen(row: SessionInfo): number {
  const known = newest($inboxOutcomes.get(), rowKeys(row))
  const heard = known?.revision === (row.runtime_revision ?? null) ? known.message : undefined

  return Math.max(heard ?? 0, row.last_message_id ?? 0)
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

// The label taken in this very moment. `openSession` and the menu's Mark as read both take the chat's unread mark
// away first, and with it the label, and only then say which of the two it is.
let justTaken: null | RecordName = null

/** Reading takes a chat's label. */
function take(place: Place): void {
  const known = latest(place)

  if (known && isLabel(known)) {
    write(place, { ...known, read: true })
    justTaken = { at: known.at, key: place.key }
    queueMicrotask(() => (justTaken = null))
  }
}

function read(id: string): void {
  // The watch runs with the Inbox off too, so that labels left from when it was on are not waiting when
  // it comes back. With none to take away, a focus change must not cost a search of every chat.
  if (Object.values($inboxOutcomes.get()).some(isLabel)) {
    take(locate(id, knownOwnerForSession(id)))
  }
}

/** The user marked this chat unread, and it has the label back that reading took, if that is of its last turn. Returns
 *  what takes it away again where the mark could not be saved, unless something newer happened to the chat. */
export function recallRowOutcome(row: SessionInfo): () => void {
  const place = placeOfRow(row)
  const known = latest(place)

  if (!known?.kind || !known.read || !isLast(known, row)) {
    return () => {}
  }

  write(place, { ...known, read: false })

  return () => {
    const now = latest(place)

    if (now?.at === known.at) {
      write(place, { ...now, read: true })
    }
  }
}

/** The user marked this chat read. Returns what puts its label back where that could not be saved, unless the chat
 *  has run or was opened since. */
export function forgetRowOutcome(row: SessionInfo): () => void {
  const place = placeOfRow(row)
  const seenAt = () => $lastReadAtBySessionId.get()[row.id]
  take(place)
  const taken = justTaken?.key === place.key ? justTaken : null
  const seen = seenAt()

  return () => {
    const now = latest(place)
    const opened = seenAt() !== seen || readingKey() === place.key

    if (taken && now?.at === taken.at && !opened) {
      write(place, { ...now, read: false })
    }
  }
}

function readOpenChat(): void {
  const open = document.hasFocus() ? $shownStoredSessionId.get() : null

  if (open) {
    read(open)
  }
}

/** A label goes when its chat is read or marked read. Returns the stop. */
export function watchInboxOutcomes(): () => void {
  let unread: readonly string[] = $unreadFinishedSessionIds.get()

  // Another window (a chat popped out) reads and labels chats too. The stored record, not the event's:
  // events queue, and an older one must not undo what was written here since.
  const adopt = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY) {
      const key = openKey()
      const had = key ? $inboxOutcomes.get()[key] : undefined
      $inboxOutcomes.set(readJson<InboxOutcomes>(STORAGE_KEY) ?? {})

      // Read over there, it is still the one on screen here.
      if (key && had && isLabel(had)) {
        $kept.set({ at: had.at, key })
      }

      // The other window can note the end of a turn after it was read here.
      readOpenChat()
    }
  }

  // A list change also moves the unread marks, and both tell of it.
  const onListed = () => {
    if (listed !== $sessions.get() || marked !== $unreadFinishedSessionIds.get()) {
      labelChats()
    }
  }

  const stops = [
    $shownStoredSessionId.subscribe(() => {
      if ($kept.get() && $kept.get()?.key !== openKey()) {
        $kept.set(null)
      }

      readOpenChat()
      // One that was marked unread while it was open has its label from now on.
      labelChats()
    }),
    $unreadFinishedSessionIds.listen(next => {
      const rows = $sessions.get()
      const gone = unread.filter(id => !lineageAliases(id, rows).some(alias => next.includes(alias)))
      const shared = ambiguousSessionIds(rows.filter(row => gone.includes(row.id)))
      unread = next
      gone
        // Coming on screen drops the unread mark even in a window nobody is looking at.
        .filter(id => !shared.has(id) && (document.hasFocus() || id !== $focusedStoredSessionId.get()))
        .forEach(read)
      onListed()
    }),
    $sessions.listen(onListed),
    $inboxShowing.listen(labelChats),
    // The user opened the chat, which comes on screen a few frames later.
    $userSessionOpenRevision.listen(() => justTaken && $kept.set(justTaken)),
    () => $kept.set(null),
    () => $untoldChats.set([]),
    () => told.clear()
  ]

  window.addEventListener('focus', readOpenChat)
  window.addEventListener('storage', adopt)

  return () => {
    stops.forEach(stop => stop())
    window.removeEventListener('focus', readOpenChat)
    window.removeEventListener('storage', adopt)
  }
}
