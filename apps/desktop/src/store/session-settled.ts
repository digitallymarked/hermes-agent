/**
 * Settled chats, kept in this client alone. The gateway it attaches to knows nothing of settling and is never told: every
 * settle, reopen and undo here is a write to this app's own storage, and the only requests made are list reads.
 *
 * A chat is known by its gateway connection, its profile and its thread (`settledKey`). The record of a settle holds how
 * far the chat had come when the user saw it. A chat that has gone further, or that is pinned or archived, is back.
 */
import { atom, computed, type ReadableAtom } from 'nanostores'

import { $apiRequestLocalMode, $apiRequestScope, ambientOwnerConnectionId } from '@/api/client'
import { listAllProfileSessions } from '@/api/sessions'
import { sessionOwnerKey } from '@/app/chat/sidebar/simplified-session-identity'
import { readKey, writeKey } from '@/lib/storage'
import type { SessionInfo } from '@/types/hermes'

import { $connectionsRegistry } from './connection-registry-state'
import { $gatewaySwitching } from './gateway-switch'
import { $sessionListProfileScope, sidebarProfileForScope } from './profile'
import { sessionPinId } from './session'

export const SETTLED_STORAGE_KEY = 'hermes.inbox.settled.v1'

const SCAN_PAGE = 200
const SCAN_PAGES = 10

export interface SettledRecord {
  /** Its newest activity when it was settled, and how many messages it had. */
  active: number
  /** When it was settled, epoch seconds. */
  at: number
  count: number
  /** Names this one settle, for an Undo. */
  n: number
  /** The chat as it was last read, for when no list has it loaded. */
  row: SessionInfo
}

type Book = Record<string, SettledRecord>
type Named = readonly [key: string, record: SettledRecord]

/** A chat across its compressions: ids are unique only to their gateway and profile. */
export const settledKey = (row: SessionInfo): string => sessionOwnerKey(row, sessionPinId(row))

function isRecord(value: unknown): value is SettledRecord {
  const record = value as null | Partial<SettledRecord>

  return (
    [record?.active, record?.at, record?.count, record?.n].every(Number.isFinite) && typeof record?.row?.id === 'string'
  )
}

function readBook(): Book {
  try {
    const stored = JSON.parse(readKey(SETTLED_STORAGE_KEY) ?? '{}') as Record<string, unknown>

    return Object.fromEntries(
      Object.entries(stored).filter((entry): entry is [string, SettledRecord] => isRecord(entry[1]))
    )
  } catch {
    return {}
  }
}

const $book = atom<Readonly<Book>>(readBook())
/** Every settle on record, by `settledKey`. */
export const $settledRecords: ReadableAtom<Readonly<Book>> = $book
/** Settled chats that a whole read of the lists did not find: archived, deleted or hidden there. */
const $missing = atom<ReadonlySet<string>>(new Set())
/** Chats that were settled until a moment ago: they stay in sight even where no list has them loaded. */
const $reopened = atom<ReadonlyMap<string, SessionInfo>>(new Map())

/** Take up what is stored now. */
function adopt(): void {
  const last = $book.get()
  const book = readBook()
  const gone = Object.entries(last).filter(([key]) => !book[key])

  $reopened.set(
    new Map([...$reopened.get(), ...gone.map(([key, { row }]) => [key, row] as const)].filter(([key]) => !book[key]))
  )
  $book.set(book)
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => {
    if (event.key === SETTLED_STORAGE_KEY || event.key === null) {
      adopt()
    }
  })
}

/** Change what is stored, from what is stored now: another window may have written since. False when it did not hold. */
function commit(change: (book: Book) => void): boolean {
  const next = readBook()
  change(next)
  const text = JSON.stringify(next)
  writeKey(SETTLED_STORAGE_KEY, text)
  adopt()

  return readKey(SETTLED_STORAGE_KEY) === text
}

/** Forget these settles, each only if it is still the one named. */
function forget(records: readonly Named[]): void {
  if (records.length > 0) {
    commit(book => {
      for (const [key, { n }] of records) {
        if (book[key]?.n === n) {
          delete book[key]
        }
      }
    })
  }
}

/** Whether the chat has moved on from where it was settled. */
const isBack = (row: SessionInfo, { active, count }: SettledRecord): boolean =>
  Boolean(row.pinned || row.archived) || (row.last_active ?? 0) > active || (row.message_count ?? 0) > count

const inProfile = (profile: string) => (row: SessionInfo) => profile === 'all' || (row.profile || 'default') === profile

/** Every settled chat is in the drawer at once: they are all stored here. */
export const $settledHasMore = atom(false)

/** Everything known here of settled chats, for `withMarks`. */
export const $settleMarks = computed(
  [$book, $missing, $reopened, $sessionListProfileScope],
  (book, missing, reopened, scope) => ({
    book,
    /** What to list where no list has it. */
    kept: [
      ...Object.entries(book).flatMap(([key, { row }]) => (missing.has(key) ? [] : [row])),
      ...reopened.values()
    ].filter(inProfile(sidebarProfileForScope(scope)))
  })
)

type SettleMarks = ReturnType<typeof $settleMarks.get>

// A row keeps its marked copy until its marks change, so that a settle repaints one row and not the list.
const marked = new WeakMap<SessionInfo, SessionInfo>()

function mark(row: SessionInfo, record: SettledRecord | undefined): SessionInfo {
  const [settle_revision, settled_at] = record && !isBack(row, record) ? [record.n, record.at] : [0, null]
  const last = marked.get(row)

  if (last?.settle_revision === settle_revision && last.settled_at === settled_at) {
    return last
  }

  const next = { ...row, settle_revision, settled_at }
  marked.set(row, next)

  return next
}

/** These chats, each settled or open, then the ones settled or just reopened that no list has loaded. */
export function withMarks(listed: readonly SessionInfo[], { book, kept }: SettleMarks): SessionInfo[] {
  const keys = new Set(listed.map(settledKey))

  return [...listed, ...kept.filter(row => !keys.has(settledKey(row)))].map(row => mark(row, book[settledKey(row)]))
}

const recordsOf = (rows: readonly SessionInfo[], which: (row: SessionInfo, record: SettledRecord) => boolean): Named[] =>
  rows.flatMap(row => {
    const key = settledKey(row)
    const record = $book.get()[key]

    return record && which(row, record) ? [[key, record] as const] : []
  })

/** Forget the settles of chats that these rows show to be back, so that they stay back once no list has them. */
export const noteListed = (rows: readonly SessionInfo[]): void => forget(recordsOf(rows, isBack))

/** Chats in Settled are running: they are back. */
export const noteWoken = (rows: readonly SessionInfo[]): void => forget(recordsOf(rows, () => true))

// ── whose chats these are ─────────────────────────────────────────────────────

const $reach = computed([$apiRequestScope, $apiRequestLocalMode, $connectionsRegistry], (_scope, _local, registry) =>
  JSON.stringify([ambientOwnerConnectionId(), registry?.connections.map(({ id, kind, url }) => [id, kind, url])])
)

/** Moves when a chat's row can have come to mean another machine's chat: what was picked or offered before is dropped. */
export const $settleEra = atom(0)

let loads = 0

function startOver(): void {
  loads += 1
  $missing.set(new Set())
  $reopened.set(new Map())
  $settleEra.set($settleEra.get() + 1)
}

$reach.listen(startOver)
$gatewaySwitching.listen(switching => switching && startOver())

// ── reading ───────────────────────────────────────────────────────────────────

/** Look the settled chats up in the gateway's own lists, newest activity first: one that is back lies above where the
 *  oldest of them was settled. A failed or partial read changes nothing but what it did find. */
export async function loadSettledSessions(): Promise<void> {
  const load = ++loads
  const profile = sidebarProfileForScope($sessionListProfileScope.get())
  const wanted = Object.entries($book.get()).filter(([, { row }]) => inProfile(profile)(row))

  if (wanted.length === 0) {
    return
  }

  const oldest = Math.min(...wanted.map(([, { active }]) => active))
  const found = new Map<string, SessionInfo>()
  let whole = false

  try {
    for (let page = 0; page < SCAN_PAGES && !whole; page += 1) {
      const offset = page * SCAN_PAGE
      const { errors, sessions, total } = await listAllProfileSessions(SCAN_PAGE, 1, 'exclude', 'recent', profile, {}, offset)

      if (load !== loads) {
        return
      }

      sessions.forEach(row => found.set(settledKey(row), row))

      if (errors?.length) {
        break
      }

      const last = sessions.at(-1)
      whole = !last || offset + SCAN_PAGE >= total || last.last_active < oldest
    }
  } catch {
    return
  }

  const back: Named[] = []
  const renewed = new Map<string, readonly [number, SessionInfo]>()

  for (const [key, record] of wanted) {
    const row = found.get(key)

    if (row && isBack(row, record)) {
      back.push([key, record])
    } else if (row && JSON.stringify(row) !== JSON.stringify(record.row)) {
      renewed.set(key, [record.n, row])
    }
  }

  forget(back)

  // The newest title, project and the like, for the drawer.
  if (renewed.size > 0) {
    commit(book => {
      for (const [key, [n, row]] of renewed) {
        if (book[key]?.n === n) {
          book[key] = { ...book[key], row }
        }
      }
    })
  }

  if (whole) {
    $missing.set(new Set(wanted.flatMap(([key]) => (found.has(key) ? [] : [key]))))
  }
}

export const loadMoreSettledSessions = loadSettledSessions

// ── writing ───────────────────────────────────────────────────────────────────

export type SettleRefusal = 'busy' | 'changed' | 'failed' | 'pinned' | 'unconfirmed'

/** A chat that an action here settled or reopened, with the settle it made or ended. */
export interface SettleMove {
  era: number
  record: SettledRecord
  row: SessionInfo
  settled: boolean
}

export interface SettleOutcome {
  /** What an Undo can take back. */
  moved: SettleMove[]
  /** Left as they are. */
  refused: { row: SessionInfo; why: SettleRefusal }[]
}

/** Decide each chat on what is stored now, and store all of it at once. */
function change<T extends { row: SessionInfo }>(
  asks: readonly T[],
  decide: (ask: T, book: Book) => null | SettleMove | SettleRefusal
): SettleOutcome {
  const outcome: SettleOutcome = { moved: [], refused: [] }

  const held = commit(book => {
    for (const ask of asks) {
      const answer = decide(ask, book)

      if (typeof answer === 'string') {
        outcome.refused.push({ row: ask.row, why: answer })
      } else if (answer) {
        outcome.moved.push(answer)
      }
    }
  })

  return held
    ? outcome
    : { moved: [], refused: [...outcome.refused, ...outcome.moved.map(({ row }) => ({ row, why: 'failed' as const }))] }
}

/** Whether a settle can be recorded for the row: a stored chat, with its marks from `withMarks`. */
export const canSettle = (row: SessionInfo): boolean =>
  !row.provisional && !row.archived && row.settled_at !== undefined && row.settle_revision !== undefined

let lastNumber = 0

/** Never given twice, not even within a millisecond or for a settle that has been taken back since. */
const nextNumber = (book: Book): number =>
  (lastNumber = Math.max(Date.now(), lastNumber + 1, ...Object.values(book).map(({ n }) => n + 1)))

/** Settle or reopen these chats. `era` is the one they were seen in. */
export async function settleSessions(
  rows: readonly SessionInfo[],
  settled: boolean,
  { era = $settleEra.get() }: { era?: number; inProject?: boolean } = {}
): Promise<SettleOutcome> {
  if (era !== $settleEra.get()) {
    return { moved: [], refused: rows.map(row => ({ row, why: 'changed' })) }
  }

  return change(
    rows.map(row => ({ row })),
    ({ row }, book) => {
      const key = settledKey(row)
      const known = book[key]

      if (!settled) {
        delete book[key]

        return known ? { era, record: known, row, settled } : null
      }

      if (row.pinned) {
        return 'pinned'
      }

      if (known && !isBack(row, known)) {
        return null
      }

      const { settle_revision: _revision, settled_at: _at, ...plain } = row

      const record: SettledRecord = {
        active: row.last_active ?? 0,
        at: Date.now() / 1000,
        count: row.message_count ?? 0,
        n: nextNumber(book),
        row: plain
      }

      book[key] = record

      return { era, record, row, settled }
    }
  )
}

/** Take back what an action here did, chat by chat, and only where nothing here has changed it since. */
export async function undoMoves(moves: readonly SettleMove[]): Promise<SettleOutcome> {
  return change(moves, ({ era, record, row, settled }, book) => {
    const key = settledKey(row)

    if (era !== $settleEra.get() || (settled ? book[key]?.n !== record.n : book[key])) {
      return 'changed'
    }

    if (settled) {
      delete book[key]
    } else {
      book[key] = record
    }

    return { era, record, row, settled: !settled }
  })
}
