/**
 * How the last turn of a chat ended, for the Inbox to say so until the user has read it.
 *
 * Only the gateway's word counts: its end-of-turn event, or the outcome `session.active_list` reports for a
 * turn this window saw running and missed the end of, or that no window here saw at all while its chat is
 * unread. A chat that merely stopped being busy (a dropped socket, a reload), or is only unread, proves nothing.
 * Its list then says that a chat was read, or marked unread, in another app.
 *
 * Stored ids are unique only within one gateway and profile, so a record is kept per owner, under the
 * chat's lineage root: compression changes the id, not the chat.
 */
import { atom, batch, computed } from 'nanostores'

import { ambientOwnerConnectionId } from '@/api/client'
import { sessionOwnerKey } from '@/app/chat/sidebar/simplified-session-identity'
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
import { $userSessionOpenRevision } from './session-open-intent'
import type { SessionOwnerScope } from './session-request-router'
import { $workingSessionIds, knownOwnerForSession, runtimeSessionOwner } from './session-states'
import { isMessagingCompletion } from './session-unread'
import { $unreadWriteGuard, guardedUnread } from './session-unread-remote'
import { isSidebarSnapshotRow } from './sidebar-snapshot'

export type InboxOutcomeKind = 'failed' | 'finished'

export interface InboxOutcome {
  at: number
  /** The label, until the chat is read or runs again. */
  kind?: InboxOutcomeKind
  /** The chat's `last_read_at` when the record was made: a later one is of a reading in another app. */
  readAt?: number
  /** The `runtime_revision` that the chat's row had as the turn was heard to end, null for none. That counts the ends of
   *  turns, so a row that still has it is from before. */
  revision?: null | number
  /** The backend session `turn` counts within. */
  session: string
  /** The newest turn accounted for (its execution generation), so a repeated or late end changes nothing. */
  turn?: number
  /** The label that reading took, for when the chat is marked unread. */
  was?: InboxOutcomeKind
}

export type InboxOutcomes = Readonly<Record<string, InboxOutcome>>

interface Turn {
  /** The agent whose gateway was asked, for a turn that no event has told of. */
  owner?: SessionOwnerScope
  runtimeId: string
  storedSessionId: string
  turn?: number
}

/** `kind` is null when the user stopped the turn. */
type TurnEnd = Turn & { kind: InboxOutcomeKind | null }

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
  const open = $shownStoredSessionId.get()

  return open ? keyOf(open) : null
}

/** The chat being read: on screen in a window that has focus. */
const readingKey = (): null | string => (document.hasFocus() ? openKey() : null)

const placeOf = ({ owner, runtimeId, storedSessionId }: Turn): Place =>
  locate(storedSessionId, runtimeSessionOwner(runtimeId) ?? owner, owner)

const latest = ({ keys }: Place): InboxOutcome | undefined => newest($inboxOutcomes.get(), keys)

const anyRecord = (match: (known: InboxOutcome) => unknown): boolean => Object.values($inboxOutcomes.get()).some(match)

const readAtOf = ({ row }: Place): number | undefined => row?.last_read_at ?? undefined

const revisionOf = ({ row }: Place): null | number => row?.runtime_revision ?? null

/** Whether its list calls the chat read, by someone who read it in another app since its record was made. A list from
 *  before `turn`, or from before its end, has no say about that one. */
const readSince = (place: Place, { readAt = 0, revision }: InboxOutcome, turn = 0): boolean =>
  !place.row?.unread &&
  Number(readAtOf(place)) > readAt &&
  (place.row?.runtime_generation ?? Infinity) >= turn &&
  revisionOf(place) !== revision

/** The chat being read needs no label. It has one if it is marked unread after all. */
function writeEnd(place: Place, { kind, runtimeId, turn }: TurnEnd, revision?: null | number): void {
  const label = kind ?? undefined
  const record = { at: Date.now(), readAt: readAtOf(place), revision, session: runtimeId, turn }
  write(place, readingKey() === place.key ? { ...record, was: label } : { ...record, kind: label })
}

/** The gateway runs this turn, so whatever came before it is over. */
export function noteTurnRunning(running: Turn): void {
  const { runtimeId, turn } = running

  if (!$inboxShowing.get() || turn === undefined) {
    return
  }

  const place = placeOf(running)
  const known = latest(place)
  const ended = known?.session === runtimeId ? (known.turn ?? -1) : -1

  if (ended < turn - 1 || (ended === turn - 1 && (known?.kind || known?.was))) {
    write(place, { at: Date.now(), readAt: readAtOf(place), session: runtimeId, turn: turn - 1 })
  }
}

/** The gateway ended a turn. */
export function noteTurnEnded(end: TurnEnd): void {
  const { runtimeId, turn } = end

  if (!$inboxShowing.get()) {
    return
  }

  const place = placeOf(end)
  const known = latest(place)
  const ended = known?.session === runtimeId ? known.turn : undefined

  // A turn's own later word may correct a label still showing, never bring back one already read.
  if (turn !== undefined && ended !== undefined && (turn < ended || (turn === ended && !known?.kind))) {
    return
  }

  writeEnd(place, { ...end, turn: turn ?? ended }, revisionOf(place))
}

/** The last turn of each idle chat, as its gateway's answer has it, by `sessionOwnerKey`. */
export type ToldEnds = Map<string, TurnEnd & { turn: number }>

/** The polled agent's. The poll can come before the list that says which chats are unread, and waits here for it. */
let polledEnds: ToldEnds = new Map()

/** `session.active_list` names the last turn of an idle chat. That is news for one seen running before; for the
 *  others `labelTold` tells. */
export function noteTurnMissed(missed: Turn & { outcome: null | string | undefined }, told: ToldEnds): void {
  const { outcome, owner, runtimeId, storedSessionId, turn } = missed

  if (!outcome || turn === undefined || !$inboxShowing.get()) {
    return
  }

  const kind = outcome === 'interrupted' ? null : outcome === 'failed' ? 'failed' : 'finished'
  const chat = named(storedSessionId, owner)

  if (chat) {
    told.set(sessionOwnerKey(chat, storedSessionId), { kind, owner, runtimeId, storedSessionId, turn })
  }

  const isNews = (known: InboxOutcome) => known.session === runtimeId && turn > (known.turn ?? turn)

  // The poll names every idle chat, so the few records are asked before the chat is looked up.
  if (!anyRecord(isNews)) {
    return
  }

  const place = placeOf(missed)
  const known = latest(place)

  // One that its list calls read since has its label once that calls it unread, if this turn ended after.
  if (known && isNews(known) && !readSince(place, known, turn)) {
    // A messaging chat's reply went to its own app, so nobody is owed a label here.
    writeEnd(place, { ...missed, kind: isMessagingCompletion(storedSessionId) ? null : kind })
  }
}

/** The unread chats of which nobody here can say how their last turn ended (use-untold-turns.ts asks). */
export const $untoldChats = atom<readonly SessionInfo[]>([])

/** What is known of how the last turn of a listed chat ended. */
function lastTurn(row: SessionInfo) {
  const place = placeOfRow(row)
  const known = latest(place)
  const [end] = place.keys.flatMap(key => polledEnds.get(key) ?? []).sort((a, b) => b.turn - a.turn)
  const accounted = end && known?.session === end.runtimeId && end.turn <= (known.turn ?? end.turn)

  return {
    known,
    /** Its end that nothing here has an account of yet: it ran while the app was closed, or for another one. */
    news: accounted ? undefined : end,
    place,
    /** Whether that is the last one: with no word of its gateway, unless the list has counted another turn since. */
    told: Boolean(end || (known && (known.turn ?? Infinity) >= (row.runtime_generation ?? 0)))
  }
}

/** How many turns of a chat have been seen here: what its row counts, or the turn heard to end since that was read. */
export function turnsSeen(row: SessionInfo): number | undefined {
  const known = newest($inboxOutcomes.get(), rowKeys(row))
  const heardSince = known?.turn !== undefined && known.revision === (row.runtime_revision ?? null)

  return heardSince ? Math.max(known.turn!, row.runtime_generation ?? 0) : row.runtime_generation
}

/** Label an unread chat, unless it has been read since that turn. Answers whether it is known how the turn ended. */
function labelUnread(row: SessionInfo): boolean {
  const { known, news, place, told } = lastTurn(row)

  if (news) {
    writeEnd(place, news)
  } else if (known?.was && row.last_read_at === 0 && readingKey() !== place.key) {
    // Only a person's mark says 0. A chat read here is unread in its list as well, until that has heard of it.
    recallRowOutcome(row)
  }

  return told
}

function takeIfReadElsewhere(row: SessionInfo): void {
  const place = placeOfRow(row)
  const known = latest(place)

  if (known && readSince(place, known, known.turn)) {
    take(place)
  }
}

// What the chats were last looked over for.
let listed: readonly SessionInfo[] = []
let marked: readonly string[] = []

/** Goes over the listed chats once, for all that their list has to say of their labels. */
function lookOver(): void {
  const rows = $sessions.get()
  const untold: SessionInfo[] = []
  listed = rows
  marked = $unreadFinishedSessionIds.get()

  if ($inboxShowing.get()) {
    const rowsOf = (ids: readonly string[]) => new Set(ids.flatMap(id => lineageAliases(id, rows)))
    const writes = $unreadWriteGuard.get()
    const running = rowsOf($workingSessionIds.get())
    const unseen = rowsOf(marked)
    const labels = anyRecord(({ kind }) => kind)

    batch(() => {
      for (const row of rows) {
        const saving = writes.get(row.id)
        const unread = guardedUnread(row, saving)

        // A mark on its way can still be refused, and a list saved at the last quit is no word of its gateway.
        if (saving?.pending || isSidebarSnapshotRow(row)) {
          continue
        }

        if (labels && !unread && row.last_read_at) {
          takeIfReadElsewhere(row)
        }

        const labelled = (unread || unseen.has(row.id)) && !isMessagingSource(row.source)

        if (labelled && !labelUnread(row) && !running.has(row.id)) {
          untold.push(row)
        }
      }
    })
  }

  $untoldChats.set(stableArray($untoldChats.get(), untold))
}

/** A gateway has told of the last turns of an agent's chats. What the polled one told stands until its next word;
 *  another agent's turns end unheard, and what it told may be over by the next list. */
export function labelTold(told: ToldEnds, polled: boolean): void {
  const kept = polledEnds
  polledEnds = polled ? told : new Map([...kept, ...told])
  lookOver()

  if (!polled) {
    polledEnds = kept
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

/** Another turn of the chat runs: of the one before it nothing is left to say. */
function forget(id: string): void {
  if (!anyRecord(({ kind, was }) => kind || was)) {
    return
  }

  const place = locate(id, knownOwnerForSession(id))
  const outcome = latest(place)

  if (outcome?.kind || outcome?.was) {
    write(place, { ...outcome, kind: undefined, was: undefined })
  }
}

/** Reading takes a chat's label. The one on screen keeps it here meanwhile. */
function take(place: Place): null | TakenLabel {
  const outcome = latest(place)

  if (!outcome?.kind) {
    return null
  }

  const taken = { key: place.key, outcome }
  write(place, { ...outcome, kind: undefined, was: outcome.kind })

  if (taken.key === openKey()) {
    $kept.set(taken)
  }

  return taken
}

// The label taken in this very moment. `openSession` and the menu's Mark as read both take the chat's unread mark
// away first, and with it the label, and only then say which of the two it is.
let justTaken: null | TakenLabel = null

function read(id: string, owner: SessionOwnerScope = knownOwnerForSession(id)): void {
  // The watch runs with the Inbox off too, so that labels left from when it was on are not waiting when
  // it comes back. With none to take away, a focus change must not cost a search of every chat.
  const taken = anyRecord(({ kind }) => kind) ? take(locate(id, owner)) : null

  if (taken) {
    justTaken = taken
    queueMicrotask(() => (justTaken = null))
  }
}

/** The user marked this chat unread, and it has the label back that reading took, if that is of its last turn. Returns
 *  what takes it away again where the mark could not be saved, unless something newer happened to the chat. */
export function recallRowOutcome(row: SessionInfo): () => void {
  const { known, news, place, told } = lastTurn(row)

  if (!known?.was || news || !told) {
    return () => {}
  }

  // The mark is newer than the turn, and so is what the list says of it.
  const recalled = { ...known, kind: known.was, readAt: readAtOf(place), revision: undefined, was: undefined }
  write(place, recalled)

  return () => {
    if (latest(place) === recalled) {
      write(place, known)
    }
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

    if (taken && !running && !opened && onlyRead(taken.outcome, latest(place))) {
      write(place, taken.outcome)
    }
  }
}

function readOpenChat(): void {
  const open = document.hasFocus() ? $shownStoredSessionId.get() : null

  if (open) {
    read(open)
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

  // A list change also moves the unread marks, and both tell of it.
  const onListed = () => {
    if (listed !== $sessions.get() || marked !== $unreadFinishedSessionIds.get()) {
      lookOver()
    }
  }

  const stops = [
    $shownStoredSessionId.subscribe(() => {
      if ($kept.get() && $kept.get()?.key !== openKey()) {
        $kept.set(null)
      }

      readOpenChat()
      // One that was marked unread while it was open has its label from now on.
      lookOver()
    }),
    $workingSessionIds.listen(next => {
      const started = next.filter(id => !working.includes(id))
      working = next
      started.forEach(forget)

      if ($kept.get()) {
        started.forEach(id => dropKept(keyOf(id)))
      }
    }),
    $unreadFinishedSessionIds.listen(next => {
      const gone = unread.filter(id => !lineageAliases(id, $sessions.get()).some(alias => next.includes(alias)))
      unread = next
      // Coming on screen drops the unread mark even in a window nobody is looking at.
      gone.filter(id => document.hasFocus() || id !== $focusedStoredSessionId.get()).forEach(id => read(id))
      onListed()
    }),
    $sessions.listen(onListed),
    $inboxShowing.listen(lookOver),
    // The user opened the chat, which comes on screen a few frames later.
    $userSessionOpenRevision.listen(() => justTaken && $kept.set(justTaken)),
    () => $kept.set(null),
    () => $untoldChats.set([]),
    () => (polledEnds = new Map())
  ]

  window.addEventListener('focus', readOpenChat)
  window.addEventListener('storage', adopt)

  return () => {
    stops.forEach(stop => stop())
    window.removeEventListener('focus', readOpenChat)
    window.removeEventListener('storage', adopt)
  }
}
