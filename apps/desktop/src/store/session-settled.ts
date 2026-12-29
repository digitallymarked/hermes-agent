/**
 * Settled chats: ones the user is done with for now. The gateway decides which they are (`settled_at` on their rows), and
 * brings one back on new activity or a pin. This store holds what the Inbox knows beyond its lists: the pages of settled
 * chats, and the outcome of its own writes until those lists have caught up.
 *
 * Each settle and reopen has a number (`settle_revision`). A write names the chat as it was seen, and an Undo names the
 * one settle it takes back, so a chat that has moved on is left as it is. No clocks are compared here.
 */
import { atom, computed } from 'nanostores'

import {
  $apiRequestLocalMode,
  $apiRequestScope,
  ambientOwnerConnectionId,
  getApiRequestConnection
} from '@/api/client'
import {
  listAllProfileSessions,
  setSessionSettledRemote,
  type SettleEdit,
  type SettleReceipt,
  type SettleRefusal
} from '@/api/sessions'
import { sessionOwnerKey } from '@/app/chat/sidebar/simplified-session-identity'
import { reconcileCoveredSlicePage } from '@/app/session/hooks/session-list-refresh-coverage'
import { isBrowserHostedDesktop } from '@/lib/platform'
import type { ProjectMembershipEdit, SessionInfo } from '@/types/hermes'

import { mapWithConcurrency } from '../../electron/map-with-concurrency'
import { sshTransferSource } from '../../electron/transfer-destination'

import { $connectionsRegistry } from './connection-registry-state'
import { $primaryGatewayRoute } from './gateway-primary-route'
import { $gatewaySwitching } from './gateway-switch'
import { $sessionListProfileScope, sidebarProfileForScope } from './profile'
import { sessionPinId } from './session'

const SHELF_PAGE = 200
const WRITE_CONCURRENCY = 4

/** A chat across its compressions: ids are unique only to their gateway and profile. */
export const settledKey = (row: SessionInfo): string => sessionOwnerKey(row, sessionPinId(row))

/** How far a chat's settles and reopens have come by this row; using the chat ends the last. The further of two reads of
 *  one chat is the later. */
const stageOf = ({ settle_revision: count = 0 }: SessionInfo): number => 2 * Math.abs(count) + (count < 0 ? 1 : 0)

const bySettledAt = (a: SessionInfo, b: SessionInfo) =>
  Number(b.settled_at) - Number(a.settled_at) || (settledKey(a) < settledKey(b) ? -1 : 1)

/** The settled chats read so far. */
const $shelf = atom<SessionInfo[]>([])
/** What this window's own writes left of each chat, by `settledKey`. */
const $written = atom<ReadonlyMap<string, SessionInfo>>(new Map())
/** The stage at which a chat was seen running, by `settledKey`: a settle of up to then is over. */
const $woken = atom<ReadonlyMap<string, number>>(new Map())

export const $settledHasMore = atom(false)

/** Everything known here of settled and reopened chats, for `withMarks`. */
export const $settleMarks = computed([$shelf, $written, $woken], (shelf, written, woken) => ({
  rows: [...shelf, ...written.values()],
  woken
}))

type SettleMarks = ReturnType<typeof $settleMarks.get>

/** These chats with the latest word on each, then the others that only the marks know. */
export function withMarks(listed: readonly SessionInfo[], { rows, woken }: SettleMarks): SessionInfo[] {
  const chats = new Map(listed.map(row => [settledKey(row), row]))

  for (const row of rows) {
    const key = settledKey(row)
    const seen = chats.get(key)

    if (!seen) {
      chats.set(key, row)
    } else if (seen.settled_at === undefined || stageOf(row) > stageOf(seen)) {
      chats.set(key, {
        ...seen,
        last_message_id: seen.last_message_id ?? row.last_message_id,
        settle_revision: row.settle_revision,
        settled_at: row.settled_at
      })
    }
  }

  return [...chats].map(([key, row]) =>
    row.settled_at && stageOf(row) <= (woken.get(key) ?? -1) ? { ...row, settled_at: null } : row
  )
}

/** A chat in Settled is running: it is back, though its row does not say so until it is read again. */
export function noteWoken(rows: readonly SessionInfo[]): void {
  const news = rows.filter(row => stageOf(row) > ($woken.get().get(settledKey(row)) ?? -1))

  if (news.length > 0) {
    $woken.set(new Map([...$woken.get(), ...news.map(row => [settledKey(row), stageOf(row)] as const)]))
  }
}

// ── whose chats these are ─────────────────────────────────────────────────────

/** Which machine every connection leads to, and which one a row without a connection means. */
const $reach = computed(
  [$apiRequestScope, $apiRequestLocalMode, $connectionsRegistry, $primaryGatewayRoute],
  (_scope, _local, registry, primary) =>
    JSON.stringify([
      ambientOwnerConnectionId(),
      primary,
      registry?.connections.map(row => [row.id, row.kind, row.url, sshTransferSource(row), row.cloudMachineId, row.installId])
    ])
)

/** Moves when a chat's row can have come to mean another machine's chat. Whatever was picked, offered or under way
 *  before that is dropped: it is never sent to the machine that is there now. */
export const $settleEra = atom(0)

let wanted = SHELF_PAGE
let writes = 0
let loads = 0

function startOver(): void {
  loads += 1
  wanted = SHELF_PAGE
  $shelf.set([])
  $written.set(new Map())
  $woken.set(new Map())
  $settledHasMore.set(false)
  $settleEra.set($settleEra.get() + 1)
}

$reach.listen(startOver)
$gatewaySwitching.listen(switching => switching && startOver())

function routeOf(row: SessionInfo) {
  const connectionId = row.connection_id || getApiRequestConnection()

  return { connectionId, pinnedRoute: true as const, profile: row.profile || 'default' }
}

/** Has the main process refuse the write if it knows of another machine there before this window does. The Webapp reaches
 *  its connections through the gateway that serves it. */
function pinOf(connectionId: null | string) {
  const row = $connectionsRegistry.get()?.connections.find(({ id }) => id === connectionId)

  if (!row || row.kind === 'local' || isBrowserHostedDesktop()) {
    return {}
  }

  if (row.kind === 'ssh') {
    return { expectedTransferSource: sshTransferSource(row) }
  }

  return row.url ? { expectedTransferUrl: row.url.includes('://') ? row.url : `http://${row.url}` } : {}
}

// ── reading ───────────────────────────────────────────────────────────────────

/** Read the settled chats for the profile scope the sidebar lists. A failed read keeps the last good one, and one that
 *  raced a write is dropped: that write asks for the next. */
export async function loadSettledSessions(): Promise<void> {
  const load = ++loads
  const before = writes
  const scope = $sessionListProfileScope.get()
  const profile = sidebarProfileForScope(scope)
  const rows = new Map<string, SessionInfo>()
  const errors: { connection_id?: string; error: string; profile: string }[] = []
  const uncovered = new Set<string>()
  let more = true

  try {
    for (let offset = 0; more && offset < wanted; offset += SHELF_PAGE) {
      const page = await listAllProfileSessions(
        SHELF_PAGE,
        1,
        'exclude',
        'recent',
        profile,
        { fresh: true, settled: 'only' },
        offset
      )

      // A gateway older than settling answers with every chat it has, and none of those is settled.
      const settled = page.sessions.filter(row => row.settled_at && !row.pinned)
      more = settled.length > 0 && offset + SHELF_PAGE < page.total
      settled.forEach(row => rows.set(settledKey(row), row))
      errors.push(...(page.errors ?? []))
      page.uncovered_connections?.forEach(id => uncovered.add(id))
    }
  } catch {
    return
  }

  if (load !== loads || before !== writes || $sessionListProfileScope.get() !== scope) {
    return
  }

  const covered = errors.length === 0 && uncovered.size === 0
  const kept = [...$written.get()].filter(([key, row]) => (row.settled_at ? !covered && !rows.has(key) : true))

  $shelf.set(
    reconcileCoveredSlicePage({
      defaultOwner: ambientOwnerConnectionId() ?? null,
      errors,
      incoming: [...rows.values()],
      previous: $shelf.get(),
      uncoveredConnections: [...uncovered]
    }).toSorted(bySettledAt)
  )
  $written.set(new Map(kept))
  // The gateway has them as settled still: what was seen running has not reached it.
  $woken.set(new Map([...$woken.get()].filter(([key]) => !rows.has(key))))
  $settledHasMore.set(more)
}

export function loadMoreSettledSessions(): Promise<void> {
  wanted += SHELF_PAGE

  return loadSettledSessions()
}

// ── writing ───────────────────────────────────────────────────────────────────

/** A chat that an action here settled or reopened. */
export interface SettleMove {
  era: number
  row: SessionInfo
  settled: boolean
}

export interface SettleOutcome {
  /** What an Undo can take back: only what the gateway said this action did. */
  moved: SettleMove[]
  /** Left as they are, or not known to have changed. */
  refused: { row: SessionInfo; why: SettleRefusal }[]
}

interface SettleAsk {
  edit: SettleEdit
  era: number
  row: SessionInfo
}

const underWay = new Set<string>()

async function change(asks: readonly SettleAsk[]): Promise<SettleOutcome> {
  const outcome: SettleOutcome = { moved: [], refused: [] }
  const fresh = asks.filter(({ row }) => !underWay.has(settledKey(row)))
  const keys = fresh.map(({ row }) => settledKey(row))
  const answers: SessionInfo[] = []
  const era = $settleEra.get()
  const stands = (ask: SettleAsk) => ask.era === $settleEra.get()

  // Whose each chat is, before anything is waited for.
  const routed = fresh.map(ask => ({ ask, route: routeOf(ask.row) }))

  keys.forEach(key => underWay.add(key))
  writes += 1

  try {
    await mapWithConcurrency(routed, WRITE_CONCURRENCY, async ({ ask, route }) => {
      const { edit, row } = ask

      const answer: SettleReceipt | SettleRefusal = stands(ask)
        ? await setSessionSettledRemote(row.id, edit, route, pinOf(route.connectionId), () => stands(ask))
        : 'changed'

      if (typeof answer === 'string') {
        outcome.refused.push({ row, why: answer })

        return
      }

      const { settle_revision, settled_at, settled_changed } = answer
      const now = { ...row, settle_revision, settled_at }
      answers.push(now)

      if (settled_changed) {
        outcome.moved.push({ era: ask.era, row: now, settled: edit.settled })
      } else if (edit.settled !== Boolean(settled_at)) {
        outcome.refused.push({ row, why: 'changed' })
      }
    })
  } finally {
    writes += 1
    keys.forEach(key => underWay.delete(key))
  }

  // Another machine is there by now, whose chats these are not.
  if (era !== $settleEra.get()) {
    return { moved: [], refused: [] }
  }

  const left = new Map(answers.map(row => [settledKey(row), row]))
  $written.set(new Map([...$written.get(), ...left]))
  $woken.set(new Map([...$woken.get()].filter(([key]) => !left.has(key))))

  return outcome
}

const membershipOf = ({ project_id: project }: SessionInfo): ProjectMembershipEdit =>
  project ? { project_id: project, state: 'assigned' } : { state: project === '' ? 'detached' : 'auto' }

/** Whether the row tells enough of its chat to name it in a write. One painted from a snapshot or found by a search does
 *  not, and neither does one from a gateway older than settling. */
export const canSettle = (row: SessionInfo): boolean =>
  !row.provisional && !row.archived && row.settled_at !== undefined && row.settle_revision !== undefined

/** Settle or reopen these chats, each only if it still is as its row here tells. `inProject`: they were picked among the
 *  chats of a project, and one that is filed elsewhere by now was not meant. `era` is the one they were seen in. */
export const settleSessions = (
  rows: readonly SessionInfo[],
  settled: boolean,
  { era = $settleEra.get(), inProject = false }: { era?: number; inProject?: boolean } = {}
): Promise<SettleOutcome> =>
  change(
    rows.map(row => ({
      edit: {
        settle_revision: row.settle_revision,
        settled,
        ...(settled ? { seen_message_id: row.last_message_id ?? 0 } : {}),
        ...(inProject ? { seen_project: membershipOf(row) } : {})
      },
      era,
      row
    }))
  )

/** Take back what an action here did, chat by chat, and only where nothing has happened to the chat since. */
export const undoMoves = (moves: readonly SettleMove[]): Promise<SettleOutcome> =>
  change(moves.map(({ era, row, settled }) => ({ edit: { settle_revision: row.settle_revision, settled: !settled }, era, row })))
