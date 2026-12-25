/**
 * Settled chats: ones the user is done with for now. They leave the Inbox's active lists for its Settled
 * shelf, keep their history, and come back on new activity, on a pin, or when reopened. Without the Inbox
 * they are listed like any other chat, and nothing here is read or written.
 *
 * The backend stores one watermark (`sessions.settled_at`) and leaves settled chats out of the pages
 * the Inbox reads. This store holds the shelf and hides a chat at once, before those pages catch up.
 */
import { atom, computed, onMount } from 'nanostores'

import { $apiRequestLocalMode, $apiRequestScope, ambientOwnerConnectionId } from '@/api/client'
import { listAllProfileSessions, type SessionSourceFilter, setSessionSettledRemote } from '@/api/sessions'
import { sessionOwnerKey } from '@/app/chat/sidebar/simplified-session-identity'
import { reconcileCoveredSlicePage } from '@/app/session/hooks/session-list-refresh-coverage'
import { Codecs, persistentAtom } from '@/lib/persisted'
import { isMessagingSource, LOCAL_SESSION_SOURCE_IDS } from '@/lib/session-source'
import type { PaginatedSessions, SessionInfo } from '@/types/hermes'

import type { AgentSidebarOwner } from './agent-sidebar-preferences'
import { $inboxShowing } from './chat-inbox'
import { gatewayRouteState } from './gateway'
import { $sessionListProfileScope, sidebarProfileForScope } from './profile'
import { $messagingSessions, $sessions, setSessions } from './session'
import { $sessionDotStateById, hasLiveTurn } from './session-dot-state'

/** The shelf's page: the backend's page cap. Older chats load a page at a time. */
const SHELF_LIMIT = 500
const WRITE_CONCURRENCY = 6
const SETTLED_CHATS: SessionSourceFilter = { settled: 'only' }
const OPEN_MESSAGING_CHATS: SessionSourceFilter = {
  excludeSources: ['cron', ...LOCAL_SESSION_SOURCE_IDS],
  settled: 'exclude'
}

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
// By `settledKey`: the `settled_at` a listed chat was seen running past.
const ranPastSettle = new Map<string, number>()

/** The settled chats that are still settled given what this window knows: a chat that runs, or whose
 *  listed row is newer than its watermark, has come back even if the shelf was read before that. */
export const $shelvedSessions = computed(
  [$settledSessions, $sessions, $messagingSessions, $sessionDotStateById],
  (rows, sessions, messaging, dots) => {
    const listed = new Map([...messaging, ...sessions].map(row => [settledKey(row), row]))
    const idle = (row: SessionInfo) => !hasLiveTurn(dots[row.id] ?? 'idle')

    const read = rows.filter(row => {
      const fresh = listed.get(settledKey(row))

      return idle(row) && !(fresh && activityOf(fresh) > Number(row.settled_at))
    })

    // A listed chat can be settled and not on the shelf's page: one past it, or one whose row was read on
    // its own, as opening and renaming do. Its own row says so, until the chat is seen running: from then
    // on that settle is over, though the row goes on saying it until the list is read again.
    const onShelf = new Set(rows.map(settledKey))
    const strays = [...listed].flatMap(([key, row]) => {
      if (onShelf.has(key) || !isSettledRow(row)) {
        return []
      }

      if (!idle(row)) {
        ranPastSettle.set(key, Number(row.settled_at))
      }

      return idle(row) && Number(row.settled_at) > (ranPastSettle.get(key) ?? 0) ? [row] : []
    })
    const next = strays.length > 0 ? [...read, ...strays].sort(bySettledAt) : read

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

/** A chat's agent, whatever the chat. */
const ownerKey = (owner: Pick<SessionInfo, 'connection_id' | 'profile'>) => sessionOwnerKey({ ...owner, id: '' })

let settling: ReadonlySet<string> = new Set()

/** The agents whose gateway can settle chats. Such a gateway lists `settled_at` on every chat, null while the
 *  chat is open; one older than settling lists it on none, and a Settle sent there can only fail. */
export const $settlingOwners = computed(
  [$sessions, $messagingSessions, $settledSessions, $apiRequestScope, $apiRequestLocalMode],
  (sessions, messaging, settled) => {
    const next = new Set(
      [...sessions, ...messaging, ...settled].flatMap(row => (Object.hasOwn(row, 'settled_at') ? [ownerKey(row)] : []))
    )

    if (next.size !== settling.size || [...next].some(owner => !settling.has(owner))) {
      settling = next
    }

    return settling
  }
)

/** Whether the agent of this chat, or this agent, can settle. One with no chat listed yet answers through
 *  its own socket, as its project reads do. */
export function settlesFor(
  owners: ReadonlySet<string>,
  owner: Pick<SessionInfo, 'connection_id' | 'profile'>
): boolean {
  const { connection_id: connectionId, profile } = owner

  return (
    owners.has(ownerKey(owner)) ||
    gatewayRouteState(connectionId?.trim() || null, profile?.trim() || 'default').gateway?.settledSessions === true
  )
}

/** False once the chats listed show that no agent can settle: there is no shelf to read then, and nothing
 *  for a settle shortcut to act on. With no chat listed it is not known yet, and a shelf may hold them all. */
export const $settlingPossible = computed(
  [$settlingOwners, $sessions, $messagingSessions],
  (owners, sessions, messaging) => owners.size > 0 || sessions.length + messaging.length === 0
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
/** Moves when a settle or reopen made here is through: the shelf's next read is the backend's record of it. */
export const $settledWrites = atom(0)

let writes = 0
let loads = 0
let wanted = SHELF_LIMIT

/** The first `want` chats of a scope that `filter` lists, in the backend's order, a page at a time, and whose
 *  chats the answer left out: the gateways it did not reach and the profiles it failed to read. */
async function readChats(filter: SessionSourceFilter, scope: string, want: number) {
  const rows = new Map<string, SessionInfo>()
  const errors: NonNullable<PaginatedSessions['errors']> = []
  const uncovered = new Set<string>()

  for (let offset = 0, total = Infinity; offset < Math.min(want, total); offset += SHELF_LIMIT) {
    const page = await listAllProfileSessions(
      SHELF_LIMIT,
      1,
      'exclude',
      'recent',
      sidebarProfileForScope(scope),
      filter,
      offset
    )

    total = page.sessions.length > 0 ? page.total : 0
    errors.push(...(page.errors ?? []))
    page.uncovered_connections?.forEach(id => uncovered.add(id))

    for (const row of page.sessions) {
      rows.set(settledKey(row), row)
    }
  }

  return { errors, rows: [...rows.values()], uncovered: [...uncovered] }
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
    const { errors, rows, uncovered } = await readChats(SETTLED_CHATS, scope, want + 1)
    // A gateway older than settling ignores the filter and lists every chat: none of those is settled.
    const settled = rows.filter(isSettledRow)

    const sameScope = $sessionListProfileScope.get() === scope && ambientOwnerConnectionId() === connection

    if (load === loads && writesBefore === writes && sameScope) {
      // An owner the answer did not cover keeps the settled chats it had, as the sidebar's lists keep its
      // rows: dropped here, they would show as active again there.
      const shelf = reconcileCoveredSlicePage({
        defaultOwner: connection ?? null,
        errors,
        incoming: settled.slice(0, want),
        previous: $settledSessions.get(),
        uncoveredConnections: uncovered
      })
      $settledSessions.set(shelf.toSorted(bySettledAt))
      $settledHasMore.set(settled.length > want)
    }
  } catch {
    // Keep the last good shelf.
  }
}

/** What takes back the last settle, for its toast and for the shortcut: whichever runs first is the only one. */
export const $lastSettleUndo = atom<(() => void) | null>(null)

/** The gateway itself changed (gateway-switch.ts), or the Inbox came or went: the shelf, a read still on its way,
 *  and an Undo that would now reach the next gateway all go. */
export function resetSettledSessions(): void {
  loads += 1
  wanted = SHELF_LIMIT
  ranPastSettle.clear()
  $settledSessions.set([])
  $settledHasMore.set(false)
  $lastSettleUndo.set(null)
}

$inboxShowing.listen(() => resetSettledSessions())

export function loadMoreSettledSessions(): Promise<void> {
  wanted += SHELF_LIMIT

  return loadSettledSessions()
}

/** Every settled chat of the listed scope, for a batch that must not stop at what the shelf has read. */
export async function listEverySettledSession(): Promise<SessionInfo[]> {
  return (await readChats(SETTLED_CHATS, $sessionListProfileScope.get(), Infinity)).rows.filter(isSettledRow)
}

/** Every open messaging chat of the listed scope, for the settling of a project: the backend leaves them out of
 *  the project's own chats, and the sidebar loads one page. `covers`: whether the answer speaks for an agent. */
export async function listOpenMessagingChats() {
  const scope = $sessionListProfileScope.get()
  const { errors, rows, uncovered } = await readChats(OPEN_MESSAGING_CHATS, scope, Infinity)

  const covers = ({ connectionId, profile }: AgentSidebarOwner): boolean => {
    // A gateway that could not be read at all names no profile of its own.
    const failed = errors.map(error => (error.profile === 'all' ? { ...error, profile } : error))
    const unreached = uncovered.map(connection_id => ({ connection_id, profile }))
    const agent = ownerKey({ connection_id: connectionId ?? undefined, profile })

    return ![...failed, ...unreached].some(missing => ownerKey(missing) === agent)
  }

  return { covers, rows: rows.filter(row => isMessagingSource(row.source)) }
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
  // A write waits for its turn, and another connection can be the active one by then.
  const held = holdOwners()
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
      await setSessionSettledRemote(row.id, true, ownerOf(held([row])[0]))
      results.set(row, 'settled')
    } catch (error) {
      results.set(row, refusedAsLive(error) ? 'live' : 'failed')
    }
  })

  writes += 1
  const pick = (kind: keyof SettleOutcome) => rows.filter(row => results.get(row) === kind)
  const settled = pick('settled')
  const theirs = held(settled)
  const keys = new Set(theirs.map(settledKey))
  const now = Date.now() / 1000

  $settledSessions.set(
    [
      ...theirs.map(row => ({ ...row, pinned: false, settled_at: Math.max(now, activityOf(row)) })),
      ...$settledSessions.get().filter(row => !keys.has(settledKey(row)))
    ].sort(bySettledAt)
  )
  $settledWrites.set(writes)

  return { failed: pick('failed'), live: pick('live'), pinned: pick('pinned'), settled }
}

/** Reopen chats; returns the ones the backend did not save, which stay settled. */
export async function unsettleSessions(rows: readonly SessionInfo[]): Promise<SessionInfo[]> {
  const failed: SessionInfo[] = []
  const saved: SessionInfo[] = []
  const held = holdOwners()
  writes += 1

  await forEachLimited(rows, async row => {
    try {
      await setSessionSettledRemote(row.id, false, ownerOf(held([row])[0]))
      saved.push({ ...row, settled_at: null })
    } catch {
      failed.push(row)
    }
  })

  writes += 1
  const reopened = held(saved)
  const keys = new Set(reopened.map(settledKey))
  $settledSessions.set($settledSessions.get().filter(row => !keys.has(settledKey(row))))
  setSessions(sessions => [
    ...sessions.filter(row => !keys.has(settledKey(row))),
    ...reopened.filter(row => !sessions.some(listed => settledKey(listed) === settledKey(row))),
    ...sessions.filter(row => keys.has(settledKey(row))).map(row => ({ ...row, settled_at: null }))
  ])
  $settledWrites.set(writes)

  return failed
}
