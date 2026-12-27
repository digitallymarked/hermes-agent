/**
 * Settled chats: ones the user is done with for now. They leave the Inbox's active lists for its Settled
 * shelf, keep their history, and come back on new activity, on a pin, or when reopened. Without the Inbox
 * they are listed like any other chat, and nothing here is read or written.
 *
 * The backend decides which chats are settled (`settled_at` on their rows) and leaves them out of the pages
 * the Inbox reads. This store holds the shelf and hides a chat at once, before those pages catch up. Each settle
 * and each reopen has a number (`settle_revision`). A write names the chat as it was seen by the number and the newest
 * message (`last_message_id`) of its row, and what takes a settle or reopen back names that one: no time is compared here.
 */
import { atom, computed } from 'nanostores'

import { $apiRequestLocalMode, $apiRequestScope, ambientOwnerConnectionId, getApiRequestConnection } from '@/api/client'
import { listAllProfileSessions, setSessionSettledRemote, type SettleEdit, type SettleReceipt } from '@/api/sessions'
import { sessionOwnerKey } from '@/app/chat/sidebar/simplified-session-identity'
import { reconcileCoveredSlicePage } from '@/app/session/hooks/session-list-refresh-coverage'
import { Codecs, persistentAtom } from '@/lib/persisted'
import { isMessagingSource } from '@/lib/session-source'
import type { PaginatedSessions, ProjectMembershipEdit, SessionInfo } from '@/types/hermes'

import { $inboxShowing } from './chat-inbox'
import { $primaryGatewayRoute } from './gateway-primary-route'
import { lastMessageSeen } from './inbox-outcomes'
import { $inboxTurns, isUnderWay } from './inbox-turns'
import { $pinnedSessionIds, adoptPinnedSession } from './layout'
import { gatewayOf, movePortalSettledRows, ownerOf, voidPortalProjectReads } from './portal-project-delta'
import { $sessionListProfileScope, sidebarProfileForScope } from './profile'
import { $messagingSessions, $sessions, sessionPinId, setMessagingSessions, setSessions } from './session'
import { $sessionDotStateById, hasLiveTurn, rowDotState, type SessionDotState } from './session-dot-state'
import {
  $sessionPinWriteIntent,
  type CapturedPinEdits,
  capturePinEdits,
  settleRemotePinWrite
} from './session-pin-sync'
import { $runtimeSessionOwnersVersion } from './session-runtime-owners'

/** The shelf's page: the backend's page cap. Older chats load a page at a time. */
const SHELF_LIMIT = 500
const WRITE_CONCURRENCY = 6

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
  const onThisComputer = $primaryGatewayRoute.get().mode === 'local'

  return {
    /** False once the gateway itself was changed: nothing more goes out then, and nothing late is listed. */
    current: () => asked === gateways,
    /** The rows as the lists name them now. Once another connection is active, those of one that has no name are
     *  left out: they would read as that other one's. */
    named: (rows: readonly SessionInfo[]): SessionInfo[] =>
      ambientOwnerConnectionId() === name
        ? [...rows]
        : rows.flatMap(row => (row.connection_id ? row : name ? { ...row, connection_id: name } : [])),
    route: (row: SessionInfo) => {
      const owner = row.connection_id || connectionId

      return {
        connectionId: owner,
        pinnedRoute: true as const,
        profile: row.profile || 'default',
        // No connection stands for the window's own gateway, which the main process moves on to the next one before
        // this window hears of it.
        ...(!owner && onThisComputer ? { expectedTransferSource: 'local' as const } : {})
      }
    }
  }
}

export type HeldOwners = ReturnType<typeof holdOwners>

/** Settled last comes first, whenever the chat was last active; chats settled in one instant keep one order. */
const bySettledAt = (a: SessionInfo, b: SessionInfo) =>
  Number(b.settled_at) - Number(a.settled_at) || (settledKey(a) < settledKey(b) ? -1 : 1)

export const isSettledRow = (row: SessionInfo): boolean => Boolean(row.settled_at) && !row.pinned

/** How far a chat's settles and reopens have come as this row has it; using the chat ends the last. */
const stageOf = ({ settle_revision: count = 0 }: SessionInfo): number => 2 * Math.abs(count) + (count < 0 ? 1 : 0)

/** Of two reads of one chat the further one is the later, whichever list it is from. */
const laterOf = (row: SessionInfo, other: SessionInfo): SessionInfo => (stageOf(other) > stageOf(row) ? other : row)

/** The latest row of each chat among these, by `settledKey`. */
function latestOf(rows: readonly SessionInfo[]): Map<string, SessionInfo> {
  const latest = new Map<string, SessionInfo>()

  for (const row of rows) {
    const key = settledKey(row)
    latest.set(key, laterOf(latest.get(key) ?? row, row))
  }

  return latest
}

const isLive = (row: SessionInfo, dots: Readonly<Record<string, SessionDotState>>): boolean =>
  hasLiveTurn(rowDotState(row, dots) ?? 'idle')

/** Whether the row says that its chat runs or waits on the user, or may. */
export const isLiveChat = (row: SessionInfo): boolean => isUnderWay(row, $sessionDotStateById.get(), $inboxTurns.get())

export const $settledSessions = atom<SessionInfo[]>([])
export const $settledShelfOpen = persistentAtom('hermes.desktop.portalSidebar.settledOpen.v1', false, Codecs.bool)

let shelved: SessionInfo[] = []
// By `settledKey`: the stage a chat was seen running past.
const ranPast = new Map<string, number>()
// By `settledKey`: the number that the last settle or reopen made here has left a chat with. A row from before that can
// be on screen for long, as a search lists a chat the way it was found.
const leftAt = new Map<string, number | undefined>()

/** Whether a chat runs, or was seen running since the settle that its row tells of. That one is over, though the row
 *  goes on telling of it until it is read again. */
function hasRunSince(row: SessionInfo, dots: Readonly<Record<string, SessionDotState>>): boolean {
  const key = settledKey(row)

  if (isLive(row, dots)) {
    ranPast.set(key, stageOf(row))
  }

  return stageOf(row) <= (ranPast.get(key) ?? -1)
}

/** The chats that are settled given what this window knows: the shelf's, and with them the listed ones whose own row
 *  says so, as it can of one past the shelf's page or read on its own since. */
export const $shelvedSessions = computed(
  [$settledSessions, $sessions, $messagingSessions, $sessionDotStateById, $runtimeSessionOwnersVersion],
  (rows, sessions, messaging, dots) => {
    const chats = latestOf([...rows, ...messaging, ...sessions])
    const next = [...chats.values()].filter(row => isSettledRow(row) && !hasRunSince(row, dots)).sort(bySettledAt)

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
const ownerKey = (row: SessionInfo) => sessionOwnerKey(row, '')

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

/** Whether the agent of this chat can settle. For one with no chat listed yet its gateway says so, as for its project
 *  reads. */
export const settlesFor = (owners: ReadonlySet<string>, row: SessionInfo): boolean =>
  owners.has(ownerKey(row)) || gatewayOf(ownerOf(row))?.settledSessions === true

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

/** The first `want` settled chats of a profile, or of all, a page at a time, and whose chats the answer left out:
 *  the gateways it did not reach and the profiles it failed to read. */
async function readShelf(profile: string, want: number) {
  const read = { fresh: freshAfterWrite('shelf'), settled: 'only' } as const
  const rows = new Map<string, SessionInfo>()
  const errors: NonNullable<PaginatedSessions['errors']> = []
  const uncovered = new Set<string>()

  for (let offset = 0, more = true; more && offset < want; offset += SHELF_LIMIT) {
    const page = await listAllProfileSessions(SHELF_LIMIT, 1, 'exclude', 'recent', profile, read, offset)

    more = page.sessions.length > 0 && offset + SHELF_LIMIT < page.total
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
    const { errors, rows, uncovered } = await readShelf(sidebarProfileForScope(scope), want + 1)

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
      // A turn seen here that never reached the gateway has brought nothing back.
      settled.forEach(row => ranPast.delete(settledKey(row)))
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
  ranPast.clear()
  leftAt.clear()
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

/** A chat that an action here settled or reopened. */
export interface SettleMove {
  /** Names that settle or reopen (`settle_revision`), so that taking it back takes back nothing that came after it. */
  revision: number
  /** Its pin went off with the settle, and comes back with it: the pins as they were, for its place among them. */
  pins?: readonly string[]
  /** The chat as it was before. */
  row: SessionInfo
  settled: boolean
}

/** What came of an action on several chats. One that was as asked already, by someone else's doing, is in none of
 *  the lists: it is not this action's to report or to take back. */
export interface SettleOutcome {
  /** Used, archived, settled or reopened, or moved to another project since the person saw it: left as it is. */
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

/** The chats as they were read last, whichever list has the latest of one. */
const latestRead = () => latestOf([...$settledSessions.get(), ...$messagingSessions.get(), ...$sessions.get()])

/** Put each chat where its gateway has it as of now: on the shelf, or open in the list that has it, else in the one
 *  its kind is read into. An answer from before the last read of its chat puts it nowhere. */
function publish(answered: readonly SessionInfo[]): void {
  const latest = latestRead()
  const rows = answered.filter(row => laterOf(row, latest.get(settledKey(row)) ?? row) === row)
  const answers = new Map(rows.map(row => [settledKey(row), row]))
  const others = $settledSessions.get().filter(row => !answers.has(settledKey(row)))
  const listed = new Set([...$sessions.get(), ...$messagingSessions.get()].map(settledKey))
  const missing = rows.filter(row => !row.settled_at && !listed.has(settledKey(row)))

  // A row read since then can say that the chat was used meanwhile.
  const update = (row: SessionInfo): SessionInfo => {
    const answer = answers.get(settledKey(row))

    return answer && stageOf(answer) > stageOf(row)
      ? { ...row, settle_revision: answer.settle_revision, settled_at: answer.settled_at }
      : row
  }

  const updateList = (messaging: boolean) => (list: SessionInfo[]) => {
    const added = missing.filter(row => isMessagingSource(row.source) === messaging)

    return added.length > 0 || list.some(row => answers.has(settledKey(row))) ? [...list.map(update), ...added] : list
  }

  $settledSessions.set([...others, ...rows.filter(row => row.settled_at)].sort(bySettledAt))
  setSessions(updateList(false))
  setMessagingSessions(updateList(true))
  movePortalSettledRows(rows)
  answers.forEach((row, key) => leftAt.set(key, row.settle_revision))
}

/** The window's own pins follow one that went off or came back with a settle, unless the user has changed it since. One
 *  that comes back goes behind the last of those it followed in `order` that are pinned still, and moves none of them. */
function followPin(row: SessionInfo, pinned: boolean, edits: CapturedPinEdits, order: readonly string[]): void {
  if (edits.superseded()) {
    return
  }

  const id = sessionPinId(row)
  const owner = { connectionId: row.connection_id ?? null, profile: row.profile || 'default' }

  // The sidebar holds on to a pin it has just saved itself, unless it hears of a newer one.
  $sessionPinWriteIntent.set({ ...owner, id, value: pinned })
  settleRemotePinWrite(row, pinned, edits)

  const pins = $pinnedSessionIds.get()
  const others = pins.filter(pin => pin !== id)

  if (order.includes(id) && others.length < pins.length) {
    const ahead = order.slice(0, order.indexOf(id)).findLast(pin => others.includes(pin))
    adoptPinnedSession(id, others.indexOf(ahead ?? '') + 1)
  }
}

interface SettleAsk {
  edit: SettleEdit
  /** As in `SettleMove`, where the pin comes back. */
  pins?: readonly string[]
  row: SessionInfo
}

// The settles and reopens on their way.
const underWay = new Map<string, Promise<SettleReceipt>>()

/** Asked for twice at once, a settle or reopen is one: the second has the first one's answer. */
function ask({ edit, row }: SettleAsk, held: HeldOwners): Promise<SettleReceipt> {
  const route = held.route(row)
  const key = JSON.stringify([gateways, route, row.id, edit])
  const receipt =
    underWay.get(key) ?? setSessionSettledRemote(row.id, edit, route, held.current).finally(() => underWay.delete(key))
  underWay.set(key, receipt)

  return receipt
}

/** Ask each chat's gateway for its change, a few at a time. What it answers decides what is listed, reported and
 *  offered to be taken back, not what was asked of it. */
async function change(asks: readonly SettleAsk[], held: HeldOwners): Promise<SettleOutcome> {
  const outcome: SettleOutcome = { changed: [], failed: [], live: [], moved: [], pinned: [] }
  const answered: SessionInfo[] = []
  const repins: (() => void)[] = []
  writes += 1

  await forEachLimited(asks, async asked => {
    const { edit, pins = [], row } = asked

    if (!held.current()) {
      return
    }

    const pinned = edit.pinned ?? Boolean(row.pinned)
    const stays = edit.settled && ((pinned && 'pinned') || (isLiveChat(row) && 'live'))

    if (stays) {
      outcome[stays].push(row)

      return
    }

    const edits = edit.pinned === undefined ? null : capturePinEdits(row)

    try {
      const { settle_revision: revision, settled_at: at, settled_changed: moved, unpinned } = await ask(asked, held)

      answered.push({ ...row, pinned: moved && edit.pinned === true, settle_revision: revision, settled_at: at })

      if (moved) {
        const before = unpinned ? $pinnedSessionIds.get() : undefined

        outcome.moved.push({ pins: before, revision, row, settled: edit.settled })

        if (edits) {
          repins.push(() => followPin(row, edit.pinned === true, edits, pins))
        }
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

  publish(held.named(answered))
  repins.forEach(follow => follow())
  voidPortalProjectReads(held.named(outcome.moved.map(move => move.row)))
  $settledWrites.set(writes)

  return outcome
}

export interface SettlePick {
  /** The list was narrowed to a project, so a chat that is in another one by now was not meant. */
  inProject?: boolean
  /** Take the pin off with the settle. Without this a pinned chat is left alone. */
  unpins?: boolean
}

/** The chats as this window knows them at this moment, for what is done with them, now or later, to be done to that and
 *  to nothing that has come since. It knows more than their rows where a turn was heard to end after they were read, or
 *  where a list has a later settle or reopen, or one was made here. */
export function asSeen(rows: readonly SessionInfo[]): SessionInfo[] {
  const latest = latestRead()

  return rows.map(row => {
    const key = settledKey(row)
    const left = { ...row, settle_revision: leftAt.get(key) ?? row.settle_revision }
    const { settle_revision } = laterOf(laterOf(row, left), latest.get(key) ?? row)

    return { ...row, last_message_id: lastMessageSeen(row), settle_revision }
  })
}

const membershipOf = ({ project_id: project }: SessionInfo): ProjectMembershipEdit =>
  project ? { project_id: project, state: 'assigned' } : { state: project === '' ? 'detached' : 'auto' }

/** What these rows tell of their chats beside what was said, for the gateway to change none that is not so any more. */
const asTold = (row: SessionInfo, inProject = false) => ({
  seen_project: inProject ? membershipOf(row) : undefined,
  settle_revision: row.settle_revision
})

/** Settle each chat that is idle and not pinned, and still is as its row here tells. */
export const settleSessions = (
  rows: readonly SessionInfo[],
  held = holdOwners(),
  { inProject, unpins }: SettlePick = {}
): Promise<SettleOutcome> =>
  change(
    rows.map(row => ({
      edit: {
        ...asTold(row, inProject),
        pinned: unpins ? false : undefined,
        seen_message_id: row.last_message_id ?? 0,
        settled: true
      },
      row
    })),
    held
  )

/** Reopen each chat that is settled as its row here tells. */
export const unsettleSessions = (
  rows: readonly SessionInfo[],
  held = holdOwners(),
  { inProject }: Pick<SettlePick, 'inProject'> = {}
): Promise<SettleOutcome> =>
  change(
    rows.map(row => ({ edit: { ...asTold(row, inProject), settled: false }, row })),
    held
  )

/** Whether an Undo still has something to take back: a chat that is settled as this action settled it, or still open
 *  where it was reopened. One whose connection has no name is not listed while another is active, so it may be. */
export function stillStands(moves: readonly SettleMove[], held: HeldOwners): boolean {
  const shelf = new Map($shelvedSessions.get().map(row => [settledKey(row), row.settle_revision]))

  return moves.some(({ revision, row, settled }) => {
    const [named] = held.named([row])

    return !named || shelf.get(settledKey(named)) === (settled ? revision : undefined)
  })
}

/** Take back what an action here did, chat by chat, and only where nothing has happened to the chat since. */
export const undoMoves = (moves: readonly SettleMove[], held: HeldOwners): Promise<SettleOutcome> =>
  change(
    moves.map(({ pins, revision, row, settled }) => ({
      edit: { ...(pins ? { pinned: true } : {}), settle_revision: revision, settled: !settled },
      pins,
      row
    })),
    held
  )
