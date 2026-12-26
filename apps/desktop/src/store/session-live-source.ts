import { backendScopePrefix, LOCAL_CONNECTION_ID, registryBackendScopeKey } from '@hermes/shared'

import { ambientOwnerConnectionId } from '@/api/client'
import type { SessionInfo } from '@/types/hermes'

import { $inboxShowing } from './chat-inbox'
import { connectionsAlike } from './fleet-roster'
import { $sessions, lineageAliases, ownerLookupSessionRows, sessionMatchesStoredId } from './session'
import { isSessionOwnerRoute, type SessionOwnerRoute } from './session-request-router'
import { liveSnapshotScope } from './session-runtime-owners'
import {
  $deferringReconcileUnread,
  $sessionStates,
  $workingSessionIds,
  knownOwnerForSession,
  type ParkedReconnect,
  parkedReconnects,
  runtimeSessionOwner,
  sessionEventScopeFor
} from './session-states'

// The backend a submit sent each runtime's turn on, read only until that
// turn's first event proves its source. Sidebar-only on purpose: the event
// ledger also feeds owner routing and reconnect retirement, which this must
// not move.
const submitScopeByRuntimeId = new Map<string, string>()

const LOCAL_SCOPE_PREFIX = backendScopePrefix(LOCAL_CONNECTION_ID)

const liveSource = (runtimeId: string) => sessionEventScopeFor(runtimeId) ?? submitScopeByRuntimeId.get(runtimeId)

// The local gateway is named with and without its id; both are one backend.
// For comparing only: a request needs the id, or a remote primary serving a
// profile of the same name answers for this device.
const backendOf = (scope: string) =>
  scope.startsWith(LOCAL_SCOPE_PREFIX) ? scope.slice(LOCAL_SCOPE_PREFIX.length) : scope

const ranOn = (owner: string | undefined, scope: string) => !owner || backendOf(owner) === backendOf(scope)

export const matchesLiveSnapshot = (runtimeId: string, scope: string) =>
  ranOn(liveSource(runtimeId) ?? liveSnapshotScope($sessionStates.get()[runtimeId]), scope)

const parkedSource = ({ runtimeId, snapshotScope }: ParkedReconnect) => liveSource(runtimeId) ?? snapshotScope

export const ownsParkedReconnect = (scope: string) => (parked: ParkedReconnect) => ranOn(parkedSource(parked), scope)

export function matchesParkedReconnect(
  runtimeId: string,
  storedId: string,
  owns: (parked: ParkedReconnect) => boolean
): boolean {
  return [...parkedReconnects].every(([id, entry]) => (id !== storedId && entry.runtimeId !== runtimeId) || owns(entry))
}

/** A chat's live state is kept under its bare id, which a chat of another agent can share (an imported one). False
 *  where such a listed chat is the one whose agent ran it. Short of that it is this row's: what nothing has
 *  attributed to a backend can be anyone's, and a backend can go by another name than the row's agent does. */
export function liveStateIsOf(row: SessionInfo): boolean {
  const runtimes = Object.entries($sessionStates.get()).filter(([runtimeId, state]) =>
    sessionMatchesStoredId(row, state.storedSessionId ?? runtimeId)
  )

  const live = runtimes.filter(([, state]) => state.busy || state.needsInput)

  const sources = [
    ...(live.length > 0 ? live : runtimes).map(([id, state]) => liveSource(id) ?? liveSnapshotScope(state)),
    ...[...parkedReconnects].flatMap(([id, turn]) => (sessionMatchesStoredId(row, id) ? [parkedSource(turn)] : []))
  ]

  // Over any connection to its gateway: one that is saved twice lists the chat under both.
  const ran = (chat: SessionInfo) =>
    connectionsAlike(chat.connection_id || ambientOwnerConnectionId()).some(connectionId => {
      const scope = registryBackendScopeKey(connectionId, chat.profile)

      return sources.some(source => ranOn(source, scope))
    })

  return ran(row) || !ownerLookupSessionRows().some(other => sessionMatchesStoredId(other, row.id) && ran(other))
}

/** The chats that run or wait by the word of a gateway's list alone: no event of theirs has come here, so only its next
 *  list says that this is over. */
export const listedTurns = (): string[] =>
  Object.entries($sessionStates.get()).flatMap(([runtimeId, { busy, needsInput, storedSessionId }]) =>
    (busy || needsInput) && !liveSource(runtimeId) ? [storedSessionId ?? runtimeId] : []
  )

export function coldLiveSnapshot(runtimeId: string) {
  const state = $sessionStates.get()[runtimeId]
  const scope = state?.busy && liveSnapshotScope(state)

  return scope && matchesLiveSnapshot(runtimeId, scope) ? state : undefined
}

// Inverse of `registryBackendScopeKey`. Profile names cannot contain a colon.
function ownerForScope(scope: string): SessionOwnerRoute | string {
  const separator = scope.startsWith('conn:') ? scope.lastIndexOf('::') : -1

  return separator < 0
    ? scope
    : { connectionId: scope.slice('conn:'.length, separator), profile: scope.slice(separator + 2) }
}

/** The gateways whose word parked turns wait for, in the pruner's keys (`liveSessionScopes`). A question the turn
 *  asks, or how it ended, comes over that gateway's own socket. None without the Inbox: parked, a turn is out of
 *  Working and holds no socket, as it always was. */
export const parkedReconnectScopes = (): string[] =>
  $inboxShowing.get() ? [...parkedReconnects.values()].flatMap(parked => parkedSource(parked) ?? []) : []

/** Run `look` now, and whenever a turn starts, ends or is parked, once that is through: a busy claim is retired
 *  a moment before its turn is parked, and in between nothing says that the turn may still run. */
export function watchLiveTurns(look: () => void): () => void {
  const onceThrough = () => {
    if (!$deferringReconcileUnread.get()) {
      look()
    }
  }

  const stops = [$workingSessionIds.subscribe(onceThrough), $deferringReconcileUnread.listen(onceThrough)]

  return () => stops.forEach(stop => stop())
}

/** Whom to ask about the turns a reconnect parked, by backend. A turn no event,
 *  submit or poll attributed names nobody: any gateway's next list settles it. */
export function parkedReconnectOwners(): Map<string, SessionOwnerRoute | string> {
  const owners = new Map<string, SessionOwnerRoute | string>()

  for (const parked of parkedReconnects.values()) {
    const scope = parkedSource(parked)

    if (scope) {
      owners.set(backendOf(scope), runtimeSessionOwner(parked.runtimeId) ?? ownerForScope(scope))
    }
  }

  return owners
}

/** Record the registry backend a submit sends `runtimeId`'s turn on, so the
 *  turn is that backend's from the moment it shows busy, not only once its
 *  first event lands. A route a create just published outranks `sent` (the
 *  destination captured before that create). A primary with no registry id
 *  names nobody. */
export function recordSessionSubmitScope(runtimeId: string, sent: { connectionId: string; profile: string }): void {
  const owner = knownOwnerForSession(runtimeId)
  // `sent` names the active profile, but a chat another profile owns runs there.
  const source = isSessionOwnerRoute(owner) ? owner : { ...sent, profile: owner || sent.profile }
  const connectionId = source.connectionId.trim()
  const states = $sessionStates.get()

  for (const id of submitScopeByRuntimeId.keys()) {
    if (!states[id]) {
      submitScopeByRuntimeId.delete(id)
    }
  }

  if (!connectionId) {
    submitScopeByRuntimeId.delete(runtimeId)

    return
  }

  submitScopeByRuntimeId.set(runtimeId, registryBackendScopeKey(connectionId, source.profile))
}

/** Every id (compression lineage aliases included) of sessions whose turn —
 *  running or just finished — was delivered by a backend OTHER than
 *  `connectionId`.
 *
 *  A gateway pick is a live activation, not a switch: the outgoing backend
 *  keeps its socket, its turns keep publishing into `$sessionStates`, and the
 *  fleet rail and agents panel are meant to show them there. The sidebar,
 *  though, pages ONE backend per refresh — so liveness alone must never claim
 *  a row for the list on screen, or the other backend's conversation is
 *  painted into this backend's sidebar as if it lived here. A turn that
 *  finishes while the new backend's page is in flight lands in the settle
 *  grace set instead, so the settled state counts too. The keep set holds
 *  every alias of a live chat and the merge matches a row by its lineage
 *  root, so excluding only the current stored id would keep a compressed
 *  chat through its root.
 *
 *  Untagged events are the local primary's; a bare profile scope is the legacy
 *  local secondary pool. Both belong to this device. No published route yet
 *  (boot, reconnect blip) has no opinion and keeps everything.
 */
export function sessionIdsOutsideSource(connectionId: null | string | undefined): string[] {
  const active = String(connectionId ?? '').trim()

  if (!active) {
    return []
  }

  // `registryBackendScopeKey` tags a registry route `conn:<id>::<profile>`;
  // anything else is a local route (untagged primary events, profile-only pool).
  const activePrefix = backendScopePrefix(active)

  const onActiveSource = (scope: string | undefined): boolean =>
    scope?.startsWith('conn:') ? scope.startsWith(activePrefix) : active === LOCAL_CONNECTION_ID

  const sessions = $sessions.get()
  const ids = new Set<string>()

  for (const [runtimeId, state] of Object.entries($sessionStates.get())) {
    if (!state || onActiveSource(liveSource(runtimeId))) {
      continue
    }

    for (const alias of lineageAliases(state.storedSessionId ?? runtimeId, sessions)) {
      ids.add(alias)
    }
  }

  return [...ids]
}
