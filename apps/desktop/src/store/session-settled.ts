/**
 * Settled chats: ones the user is done with for now. They leave the Inbox's active lists for its Settled
 * shelf, keep their history, and come back on new activity, on a pin, or when reopened. Without the Inbox
 * they are listed like any other chat, and nothing here is read or written.
 *
 * The backend stores one watermark (`sessions.settled_at`) and leaves settled chats out of the pages
 * the Inbox reads. This store holds the shelf and hides a chat at once, before those pages catch up.
 */
import { LOCAL_CONNECTION_ID } from '@hermes/shared'
import { atom, computed, onMount } from 'nanostores'

import { $apiRequestLocalMode, $apiRequestScope, ambientOwnerConnectionId, getApiRequestConnection } from '@/api/client'
import {
  listAllProfileSessions,
  type SessionListRead,
  type SessionSourceFilter,
  setSessionSettledRemote,
  type SettleEdit
} from '@/api/sessions'
import { sessionOwnerKey } from '@/app/chat/sidebar/simplified-session-identity'
import { reconcileCoveredSlicePage } from '@/app/session/hooks/session-list-refresh-coverage'
import { Codecs, persistentAtom } from '@/lib/persisted'
import { isMessagingSource, LOCAL_SESSION_SOURCE_IDS } from '@/lib/session-source'
import type { PaginatedSessions, SessionInfo } from '@/types/hermes'

import type { AgentSidebarOwner } from './agent-sidebar-preferences'
import { $inboxShowing } from './chat-inbox'
import { gatewayRouteState } from './gateway'
import { movePortalSettledRows, voidPortalProjectReads } from './portal-project-delta'
import { $sessionListProfileScope, sidebarProfileForScope } from './profile'
import { $messagingSessions, $sessions, setMessagingSessions, setSessions } from './session'
import { $sessionDotStateById, hasLiveTurn, rowDotState, type SessionDotState } from './session-dot-state'
import { $runtimeSessionOwnersVersion } from './session-runtime-owners'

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

// Counts the changes of the gateway itself in Settings. Its routes lead to the next one from then on.
let gateways = 0

/** Whose chats an action is about, fixed as it is submitted. A row without a connection means whichever is
 *  active, and by the time its write has its turn, or its Undo comes, that can be another one. */
export function holdOwners() {
  const asked = gateways
  const connectionId = getApiRequestConnection()
  const name = ambientOwnerConnectionId()

  return {
    /** False once the gateway itself was changed: nothing more goes out then, and nothing late is listed. */
    current: () => asked === gateways,
    /** The rows as the lists name them now. Once another connection is active, those of one that has no name are
     *  left out: they would read as that other one's. */
    named: (rows: readonly SessionInfo[]): SessionInfo[] =>
      ambientOwnerConnectionId() === name
        ? [...rows]
        : rows.flatMap(row => (row.connection_id ? row : name ? { ...row, connection_id: name } : [])),
    route: (owner: Pick<SessionInfo, 'connection_id' | 'profile'>) => ({
      connectionId: owner.connection_id || connectionId,
      pinnedRoute: true as const,
      profile: owner.profile || 'default'
    })
  }
}

export type HeldOwners = ReturnType<typeof holdOwners>

/** Settled last comes first, whenever the chat was last active; chats settled in one instant keep one order. */
const bySettledAt = (a: SessionInfo, b: SessionInfo) =>
  Number(b.settled_at) - Number(a.settled_at) || (settledKey(a) < settledKey(b) ? -1 : 1)

export const isSettledRow = (row: SessionInfo): boolean =>
  Boolean(row.settled_at) && !row.pinned && activityOf(row) <= Number(row.settled_at)

const isLive = (row: SessionInfo, dots: Readonly<Record<string, SessionDotState>>): boolean =>
  hasLiveTurn(rowDotState(row, dots) ?? 'idle')

export const isLiveChat = (row: SessionInfo): boolean => isLive(row, $sessionDotStateById.get())

export const $settledSessions = atom<SessionInfo[]>([])
export const $settledShelfOpen = persistentAtom('hermes.desktop.portalSidebar.settledOpen.v1', false, Codecs.bool)

let shelved: SessionInfo[] = []
// By `settledKey`: the `settled_at` a listed chat was seen running past.
const ranPastSettle = new Map<string, number>()

/** The settled chats that are still settled given what this window knows: a chat that runs, or whose
 *  listed row is newer than its watermark, has come back even if the shelf was read before that. */
export const $shelvedSessions = computed(
  [$settledSessions, $sessions, $messagingSessions, $sessionDotStateById, $runtimeSessionOwnersVersion],
  (rows, sessions, messaging, dots) => {
    const listed = new Map([...messaging, ...sessions].map(row => [settledKey(row), row]))

    const read = rows.filter(row => {
      const fresh = listed.get(settledKey(row))

      return !isLive(row, dots) && !(fresh && activityOf(fresh) > Number(row.settled_at))
    })

    // A listed chat can be settled and not on the shelf's page: one past it, or one whose row was read on
    // its own, as opening and renaming do. Its own row says so, until the chat is seen running: from then
    // on that settle is over, though the row goes on saying it until the list is read again.
    const onShelf = new Set(rows.map(settledKey))
    const strays = [...listed].flatMap(([key, row]) => {
      if (onShelf.has(key) || !isSettledRow(row)) {
        return []
      }

      if (isLive(row, dots)) {
        ranPastSettle.set(key, Number(row.settled_at))
      }

      return Number(row.settled_at) > (ranPastSettle.get(key) ?? 0) ? [row] : []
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

let shelfOwners = holdOwners()

function holdShelf(): void {
  const rows = $settledSessions.get()
  const held = shelfOwners.named(rows)
  shelfOwners = holdOwners()

  if (rows.some((row, index) => row !== held[index])) {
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

    if (rows.some(row => isLive(row, dots))) {
      $settledSessions.set(rows.filter(row => !isLive(row, dots)))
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
// By list: the writes there had been when it was last asked for.
const askedAfter = new Map<string, number>()

/** `fresh` for a list that is asked for the first time since a settle or reopen made here: an answer already on its
 *  way may be from before it. */
export function freshAfterWrite(list: string): true | undefined {
  const before = askedAfter.get(list) ?? 0
  askedAfter.set(list, writes)

  return before === writes ? undefined : true
}

/** The first `want` chats that a read lists for a profile, or for all, a page at a time, and whose chats the
 *  answer left out: the gateways it did not reach and the profiles it failed to read. `short`: it stopped short of
 *  its own count, with an empty page. */
async function readChats(read: SessionListRead, profile: string, want: number) {
  const rows = new Map<string, SessionInfo>()
  const errors: NonNullable<PaginatedSessions['errors']> = []
  const uncovered = new Set<string>()
  let short = false

  for (let offset = 0, more = true; more && offset < want; offset += SHELF_LIMIT) {
    const page = await listAllProfileSessions(SHELF_LIMIT, 1, 'exclude', 'recent', profile, read, offset)

    short = page.sessions.length === 0 && offset < page.total
    more = !short && offset + SHELF_LIMIT < page.total
    errors.push(...(page.errors ?? []))
    page.uncovered_connections?.forEach(id => uncovered.add(id))

    for (const row of page.sessions) {
      rows.set(settledKey(row), row)
    }
  }

  return { short, errors, rows: [...rows.values()], uncovered: [...uncovered] }
}

/** Read the shelf for the profile scope the sidebar lists. A failed read keeps the last good shelf, and
 *  one that raced a settle or reopen is dropped: the caller's next refresh reads it again. */
export async function loadSettledSessions(): Promise<void> {
  const load = ++loads
  const writesBefore = writes
  const scope = $sessionListProfileScope.get()
  const connection = ambientOwnerConnectionId()
  const want = wanted
  const read = { ...SETTLED_CHATS, fresh: freshAfterWrite('shelf') }

  try {
    // One row past the page says whether there is more without trusting a merged total.
    const { errors, rows, uncovered } = await readChats(read, sidebarProfileForScope(scope), want + 1)

    // A gateway older than settling ignores the filter and lists every chat: none of those is settled. Several
    // gateways' first pages come one after another, so what is past the page shows only once they are in order.
    const settled = rows.filter(isSettledRow).sort(bySettledAt)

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

/** What takes back the last settle, for the shortcut, while its notice offers it too. */
export const $lastSettleUndo = atom<(() => void) | null>(null)

function clearShelf(): void {
  loads += 1
  wanted = SHELF_LIMIT
  ranPastSettle.clear()
  $settledSessions.set([])
  $settledHasMore.set(false)
  $lastSettleUndo.set(null)
}

/** The gateway itself changed (gateway-switch.ts): the shelf, a read still on its way, the rest of an action under
 *  way, and an Undo that would now reach the next gateway all go. */
export function resetSettledSessions(): void {
  gateways += 1
  clearShelf()
}

$inboxShowing.listen(clearShelf)

export function loadMoreSettledSessions(): Promise<void> {
  wanted += SHELF_LIMIT

  return loadSettledSessions()
}

/** Every chat of one agent that `filter` lists, from its own gateway, for an action that must not miss one: it
 *  rejects unless the answer is the whole of it. */
async function listAgentChats(owner: AgentSidebarOwner, filter: SessionSourceFilter, held: HeldOwners) {
  const { connectionId, profile } = held.route({ connection_id: owner.connectionId ?? '', profile: owner.profile })
  const { short, errors, rows, uncovered } = await readChats(
    { ...filter, connectionId, fresh: true },
    profile,
    Infinity
  )
  // The Webapp answers with every gateway's chats, whichever was asked.
  const asked = connectionId || LOCAL_CONNECTION_ID

  const isTheirs = (item: { connection_id?: string; profile?: string }) =>
    (item.connection_id || asked) === asked && (item.profile || 'default') === profile

  // A gateway that could not be read at all names no profile of its own.
  const failed = errors.find(error => isTheirs(error.profile === 'all' ? { ...error, profile } : error))

  if (failed || uncovered.includes(asked) || short) {
    throw new Error(failed?.error)
  }

  return rows.filter(isTheirs)
}

export const listSettledChats = async (owner: AgentSidebarOwner, held: HeldOwners): Promise<SessionInfo[]> =>
  (await listAgentChats(owner, SETTLED_CHATS, held)).filter(isSettledRow)

/** The backend leaves these out of a project's own chats, and the sidebar loads one page of them. */
export const listOpenMessagingChats = async (owner: AgentSidebarOwner, held: HeldOwners): Promise<SessionInfo[]> =>
  (await listAgentChats(owner, OPEN_MESSAGING_CHATS, held)).filter(row => isMessagingSource(row.source))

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

/** A chat that an action here settled or reopened, with what takes back that and nothing that came after it. */
export interface SettleMove {
  /** How many turns the chat had run when it was reopened. */
  generation: number
  /** The chat as it was before. */
  row: SessionInfo
  /** When it was settled; null where it was reopened. */
  settledAt: null | number
}

/** What came of an action on several chats. One that was as asked already, by someone else's doing, is in none of
 *  the lists: it is not this action's to report or to take back. */
export interface SettleOutcome {
  /** Used, archived, or settled anew since this window last knew of it: left as it is. */
  changed: SessionInfo[]
  failed: SessionInfo[]
  /** Running, queued, or waiting on the user: left alone. */
  live: SessionInfo[]
  moved: SettleMove[]
  /** Pinned chats are left alone: only a chat's own row takes its pin off to settle it. */
  pinned: SessionInfo[]
}

/** The gateway's word on a chat it leaves as it is. It knows of work, pins and turns this window has not seen. */
const REFUSALS = [
  [/\b(session_busy|unknown_execution)\b/, 'live'],
  [/\bsession_pinned\b/, 'pinned'],
  [/\b(session_archived|stale_generation)\b/, 'changed']
] as const

const refusalOf = (error: unknown) => {
  const text = error instanceof Error ? error.message : String(error)

  return REFUSALS.find(([reason]) => reason.test(text))?.[1] ?? 'failed'
}

/** The chats of the lists with the time of their last activity. */
const listedTimes = (): ReadonlyMap<string, number> =>
  new Map([...$sessions.get(), ...$messagingSessions.get()].map(row => [settledKey(row), row.last_active]))

/** Put each chat where its gateway has it as of now: on the shelf, or open in the list that has it, else in the one
 *  its kind is read into. `before`: `listedTimes` as the gateway was asked. */
function publish(rows: readonly SessionInfo[], before: ReadonlyMap<string, number>): void {
  const answers = new Map(rows.map(row => [settledKey(row), row]))
  const others = $settledSessions.get().filter(row => !answers.has(settledKey(row)))
  const listed = new Set([...$sessions.get(), ...$messagingSessions.get()].map(settledKey))
  const missing = rows.filter(row => !row.settled_at && !listed.has(settledKey(row)))

  const update = (row: SessionInfo): SessionInfo => {
    const key = settledKey(row)
    const answer = answers.get(key)

    if (!answer) {
      return row
    }

    const { settled_at, settled_with } = answer
    // The gateway knew of nothing newer than the settle. A later time from before it is this computer's own
    // (`touchSessionActivity`), whose clock runs ahead.
    const known = [answer.last_active, before.get(key)].includes(row.last_active)
    const ahead = settled_at && known && row.last_active > settled_at

    return { ...row, last_active: ahead ? settled_at : row.last_active, settled_at, settled_with }
  }

  const updateList = (messaging: boolean) => (list: SessionInfo[]) => {
    const added = missing.filter(row => isMessagingSource(row.source) === messaging)

    return added.length > 0 || list.some(row => answers.has(settledKey(row))) ? [...list.map(update), ...added] : list
  }

  $settledSessions.set([...others, ...rows.filter(row => row.settled_at).map(update)].sort(bySettledAt))
  setSessions(updateList(false))
  setMessagingSessions(updateList(true))
  movePortalSettledRows(rows)
}

interface SettleAsk {
  edit: SettleEdit
  /** Only while the chat has run no turn since this one. */
  generation?: number
  row: SessionInfo
}

/** Ask each chat's gateway for its change, a few at a time. What it answers decides what is listed, reported and
 *  offered to be taken back, not what was asked of it. */
async function change(asks: readonly SettleAsk[], held: HeldOwners): Promise<SettleOutcome> {
  const outcome: SettleOutcome = { changed: [], failed: [], live: [], moved: [], pinned: [] }
  const answered: SessionInfo[] = []
  const before = listedTimes()
  writes += 1

  await forEachLimited(asks, async ({ edit, generation, row }) => {
    if (!held.current()) {
      return
    }

    const stays = edit.settled && ((row.pinned && 'pinned') || (isLiveChat(row) && 'live'))

    if (stays) {
      outcome[stays].push(row)

      return
    }

    try {
      const receipt = await setSessionSettledRemote(row.id, edit, held.route(row), generation)
      const { settled_at: at, settled_changed: moved } = receipt

      answered.push({
        ...row,
        pinned: false,
        settled_at: at,
        settled_with: (at && (moved ? edit.settled_with : row.settled_with)) || null
      })

      if (moved) {
        outcome.moved.push({ generation: receipt.execution_generation, row, settledAt: at })
      } else if (edit.settled === (at === null)) {
        outcome.changed.push(row)
      }
    } catch (error) {
      outcome[refusalOf(error)].push(row)
    }
  })

  writes += 1

  if (!held.current()) {
    return { changed: [], failed: [], live: [], moved: [], pinned: [] }
  }

  publish(held.named(answered), before)
  voidPortalProjectReads(held.named(outcome.moved.map(move => move.row)))
  $settledWrites.set(writes)

  return outcome
}

interface SettleOptions {
  /** Fixed before this, by an action that had to read its chats first. */
  held?: HeldOwners
  /** The project whose settling puts the chats away. */
  project?: string
}

/** Settle each chat that is idle and not pinned. */
export const settleSessions = (
  rows: readonly SessionInfo[],
  { held = holdOwners(), project }: SettleOptions = {}
): Promise<SettleOutcome> =>
  change(
    rows.map(row => ({ edit: { settled: true, settled_with: project }, row })),
    held
  )

export const unsettleSessions = (rows: readonly SessionInfo[], held = holdOwners()): Promise<SettleOutcome> =>
  change(
    rows.map(row => ({ edit: { settled: false }, row })),
    held
  )

/** Whether an Undo still has something to take back: a chat that is settled as this action settled it, or still open
 *  where it was reopened. One whose connection has no name is not listed while another is active, so it may be. A
 *  project settled with no chat has only its own mark, which nothing here takes off. */
export function stillStands(moves: readonly SettleMove[], held: HeldOwners): boolean {
  const shelf = new Map($shelvedSessions.get().map(row => [settledKey(row), row.settled_at]))

  return (
    moves.length === 0 ||
    moves.some(({ row, settledAt }) => {
      const [named] = held.named([row])

      return !named || (shelf.get(settledKey(named)) ?? null) === settledAt
    })
  )
}

/** Take back what an action here did, chat by chat, and only where nothing has happened to the chat since. */
export const undoMoves = (moves: readonly SettleMove[], held: HeldOwners): Promise<SettleOutcome> =>
  change(
    moves.map(({ generation, row, settledAt }) =>
      settledAt === null
        ? { edit: { settled: true, settled_with: row.settled_with ?? undefined }, generation, row }
        : { edit: { expected_settled_at: settledAt, settled: false }, row }
    ),
    held
  )
