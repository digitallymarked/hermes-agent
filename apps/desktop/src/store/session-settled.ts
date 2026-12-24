/**
 * Settled chats: ones the user is done with for now. They leave the sidebar's active lists for its
 * Settled shelf, keep their history, and come back on new activity, on a pin, or when reopened.
 *
 * The backend stores one watermark (`sessions.settled_at`) and leaves settled chats out of the pages
 * the sidebar reads. This store holds the shelf and hides a chat at once, before those pages catch up.
 */
import { atom, computed, onMount } from 'nanostores'

import { $apiRequestLocalMode, $apiRequestScope, ambientOwnerConnectionId } from '@/api/client'
import { listAllProfileSessions, setSessionSettledRemote } from '@/api/sessions'
import { sessionOwnerKey } from '@/app/chat/sidebar/simplified-session-identity'
import { Codecs, persistentAtom } from '@/lib/persisted'
import type { SessionInfo } from '@/types/hermes'

import { $sessionListProfileScope, sidebarProfileForScope } from './profile'
import { $messagingSessions, $sessions, setSessions } from './session'
import { $sessionDotStateById, hasLiveTurn } from './session-dot-state'

/** The shelf's page: the backend's page cap. Older chats load a page at a time. */
const SHELF_LIMIT = 500
const WRITE_CONCURRENCY = 6

const activityOf = (row: SessionInfo) => row.last_active || row.started_at || 0
/** A chat's identity here: its id is unique only to its connection and profile. */
export const settledKey = (row: SessionInfo): string => sessionOwnerKey(row)

/** Rows read or acted on now, for use later. One without a connection means whichever is active, so after a
 *  change of connection it has to name the one it came from. */
export function holdOwners(): (rows: readonly SessionInfo[]) => SessionInfo[] {
  const from = ambientOwnerConnectionId()

  return rows =>
    !from || ambientOwnerConnectionId() === from
      ? [...rows]
      : rows.map(row => (row.connection_id ? row : { ...row, connection_id: from }))
}

/** Settled last comes first, whenever the chat was last active; chats settled in one instant keep one order. */
const bySettledAt = (a: SessionInfo, b: SessionInfo) =>
  Number(b.settled_at) - Number(a.settled_at) || (settledKey(a) < settledKey(b) ? -1 : 1)

export const isSettledRow = (row: SessionInfo): boolean =>
  Boolean(row.settled_at) && !row.pinned && activityOf(row) <= Number(row.settled_at)

export const isLiveChat = (id: string): boolean => hasLiveTurn($sessionDotStateById.get()[id] ?? 'idle')

export const $settledSessions = atom<SessionInfo[]>([])
export const $settledShelfOpen = persistentAtom('hermes.desktop.portalSidebar.settledOpen.v1', false, Codecs.bool)

let shelved: SessionInfo[] = []

/** The settled chats that are still settled given what this window knows: a chat that runs, or whose
 *  listed row is newer than its watermark, has come back even if the shelf was read before that. */
export const $shelvedSessions = computed(
  [$settledSessions, $sessions, $messagingSessions, $sessionDotStateById],
  (rows, sessions, messaging, dots) => {
    const listed = new Map([...messaging, ...sessions].map(row => [settledKey(row), row]))

    const next = rows.filter(row => {
      const fresh = listed.get(settledKey(row))

      return !hasLiveTurn(dots[row.id] ?? 'idle') && !(fresh && activityOf(fresh) > Number(row.settled_at))
    })

    if (next.length !== shelved.length || next.some((row, index) => row !== shelved[index])) {
      shelved = next
    }

    return shelved
  }
)

/** By `settledKey`, which reads the active connection, so a change of it makes the set anew. */
export const $settledSessionKeys = computed(
  [$shelvedSessions, $apiRequestScope, $apiRequestLocalMode],
  rows => new Set(rows.map(settledKey))
)

let heldOwners = holdOwners()

function holdShelf(): void {
  const rows = $settledSessions.get()
  const held = heldOwners(rows)
  heldOwners = holdOwners()

  if (held.some((row, index) => row !== rows[index])) {
    $settledSessions.set(held)
  }
}

// Another connection was picked: the rows on the shelf are still the previous one's.
$apiRequestScope.listen(holdShelf)
$apiRequestLocalMode.listen(holdShelf)

// A turn that ends before the list refreshes must not read as settled again for that moment. Only while the
// shelf is read: a window without one must not keep every chat's live state computed.
onMount($shelvedSessions, () =>
  $sessionDotStateById.listen(dots => {
    const rows = $settledSessions.get()

    if (rows.some(row => hasLiveTurn(dots[row.id] ?? 'idle'))) {
      $settledSessions.set(rows.filter(row => !hasLiveTurn(dots[row.id] ?? 'idle')))
    }
  })
)

export function forgetSettledSession(row: SessionInfo): void {
  const key = settledKey(row)
  $settledSessions.set($settledSessions.get().filter(item => settledKey(item) !== key))
}

/** Whether the backend holds settled chats older than the ones the shelf has read. */
export const $settledHasMore = atom(false)

let writes = 0
let loads = 0
let wanted = SHELF_LIMIT

/** The first `want` settled chats of a scope in the backend's order, a page at a time. */
async function readSettled(scope: string, want: number) {
  const rows = new Map<string, SessionInfo>()

  for (let offset = 0, total = Infinity; offset < Math.min(want, total); offset += SHELF_LIMIT) {
    const page = await listAllProfileSessions(
      SHELF_LIMIT,
      1,
      'exclude',
      'recent',
      sidebarProfileForScope(scope),
      { settled: 'only' },
      offset
    )

    total = page.sessions.length > 0 ? page.total : 0

    for (const row of page.sessions) {
      rows.set(settledKey(row), row)
    }
  }

  return [...rows.values()]
}

/** Read the shelf for the profile scope the sidebar lists. A failed read keeps the last good shelf, and
 *  one that raced a settle or reopen is dropped: the caller's next refresh reads it again. */
export async function loadSettledSessions(): Promise<void> {
  const load = ++loads
  const writesBefore = writes
  const scope = $sessionListProfileScope.get()
  const connection = ambientOwnerConnectionId()
  const want = wanted

  try {
    // One row past the page says whether there is more without trusting a merged total.
    const rows = await readSettled(scope, want + 1)

    const sameScope = $sessionListProfileScope.get() === scope && ambientOwnerConnectionId() === connection

    if (load === loads && writesBefore === writes && sameScope) {
      $settledSessions.set(rows.slice(0, want).filter(isSettledRow).sort(bySettledAt))
      $settledHasMore.set(rows.length > want)
    }
  } catch {
    // Keep the last good shelf.
  }
}

/** What takes back the last settle, for its toast and for the shortcut: whichever runs first is the only one. */
export const $lastSettleUndo = atom<(() => void) | null>(null)

/** The gateway itself changed (gateway-switch.ts): its chats, a read still on its way, and an Undo that would
 *  now reach the next gateway all go. */
export function resetSettledSessions(): void {
  loads += 1
  wanted = SHELF_LIMIT
  $settledSessions.set([])
  $settledHasMore.set(false)
  $lastSettleUndo.set(null)
}

export function loadMoreSettledSessions(): Promise<void> {
  wanted += SHELF_LIMIT

  return loadSettledSessions()
}

/** Every settled chat of the listed scope, for a batch that must not stop at what the shelf has read. */
export async function listEverySettledSession(): Promise<SessionInfo[]> {
  return (await readSettled($sessionListProfileScope.get(), Infinity)).filter(isSettledRow)
}

async function forEachLimited<T>(items: readonly T[], run: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items]

  await Promise.all(
    Array.from({ length: Math.min(WRITE_CONCURRENCY, queue.length) }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
        await run(item)
      }
    })
  )
}

const ownerOf = (row: SessionInfo) => ({
  connectionId: row.connection_id || undefined,
  profile: row.profile || 'default'
})

/** The backend's own refusal of a chat with queued or running work, which this window may not know of. */
const refusedAsLive = (error: unknown) =>
  /\b(session_busy|unknown_execution)\b/.test(error instanceof Error ? error.message : String(error))

export interface SettleOutcome {
  failed: SessionInfo[]
  /** Running, queued, or waiting on the user: left alone. */
  live: SessionInfo[]
  /** Pinned chats a batch leaves alone. */
  pinned: SessionInfo[]
  settled: SessionInfo[]
}

/** Settle each chat that is idle; the outcome names every chat that was left alone and why. */
export async function settleSessions(
  rows: readonly SessionInfo[],
  { keepPinned = false }: { keepPinned?: boolean } = {}
): Promise<SettleOutcome> {
  const results = new Map<SessionInfo, keyof SettleOutcome>()
  writes += 1

  await forEachLimited(rows, async row => {
    if (keepPinned && row.pinned) {
      results.set(row, 'pinned')

      return
    }

    if (isLiveChat(row.id)) {
      results.set(row, 'live')

      return
    }

    try {
      await setSessionSettledRemote(row.id, true, ownerOf(row))
      results.set(row, 'settled')
    } catch (error) {
      results.set(row, refusedAsLive(error) ? 'live' : 'failed')
    }
  })

  writes += 1
  const pick = (kind: keyof SettleOutcome) => rows.filter(row => results.get(row) === kind)
  const settled = pick('settled')
  const keys = new Set(settled.map(settledKey))
  const now = Date.now() / 1000

  $settledSessions.set(
    [
      ...settled.map(row => ({ ...row, pinned: false, settled_at: Math.max(now, activityOf(row)) })),
      ...$settledSessions.get().filter(row => !keys.has(settledKey(row)))
    ].sort(bySettledAt)
  )

  return { failed: pick('failed'), live: pick('live'), pinned: pick('pinned'), settled }
}

/** Reopen chats; returns the ones the backend did not save, which stay settled. */
export async function unsettleSessions(rows: readonly SessionInfo[]): Promise<SessionInfo[]> {
  const failed: SessionInfo[] = []
  const reopened: SessionInfo[] = []
  writes += 1

  await forEachLimited(rows, async row => {
    try {
      await setSessionSettledRemote(row.id, false, ownerOf(row))
      reopened.push({ ...row, settled_at: null })
    } catch {
      failed.push(row)
    }
  })

  writes += 1
  const keys = new Set(reopened.map(settledKey))
  $settledSessions.set($settledSessions.get().filter(row => !keys.has(settledKey(row))))
  setSessions(sessions => [
    ...sessions.filter(row => !keys.has(settledKey(row))),
    ...reopened.filter(row => !sessions.some(listed => settledKey(listed) === settledKey(row))),
    ...sessions.filter(row => keys.has(settledKey(row))).map(row => ({ ...row, settled_at: null }))
  ])

  return failed
}
