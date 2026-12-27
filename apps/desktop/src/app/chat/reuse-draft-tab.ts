import { defaultNewSessionTarget } from '@/app/session/new-session-route'
import { noteActiveTreeGroup, revealTreePane } from '@/components/pane-shell/tree/store'
import { freshDraftScope, requestComposerDraftSync, takeSessionDraft } from '@/store/composer'
import { $queuedPromptsBySession } from '@/store/composer-queue'
import { tabsGivenAgent } from '@/store/draft-agent'
import { draftTabFolder, resolveFreshDraftCwd } from '@/store/fresh-draft-cwd'
import {
  $activeGatewayProfile,
  $newChatProfile,
  type AgentProfileRoute,
  normalizeProfileKey,
  resolveNewChatOwnerRoute
} from '@/store/profile'
import { projectIdForCwd, resolveNewSessionCwd } from '@/store/projects'
import {
  $activeSessionId,
  $selectedStoredSessionId,
  $sessions,
  getSessionOwnerHints,
  sessionMatchesStoredId
} from '@/store/session'
import {
  $draftSessionIds,
  $sessionStates,
  $sessionTiles,
  focusOpenSession,
  type SessionTile
} from '@/store/session-states'

import { mainChatOccupied, opensOneChat } from '../open-session'
import { $workspaceIsPage } from '../routes'

const hasQueued = (...keys: (string | undefined)[]): boolean => {
  const queues = $queuedPromptsBySession.get()

  return keys.some(key => Boolean(key && queues[key]?.length))
}

// A composer stashes its text on a debounce, so flush the live editor before
// reading: a word typed a moment ago still counts as touched.
const draftIsEmpty = (target: string, scope: string): boolean => {
  requestComposerDraftSync('flush', target)
  const draft = takeSessionDraft(scope)

  return !draft.text.trim() && draft.attachments.length === 0
}

const sameRoute = (a: AgentProfileRoute, b: AgentProfileRoute): boolean =>
  a.connectionId === b.connectionId && normalizeProfileKey(a.profile) === normalizeProfileKey(b.profile)

/**
 * A blank draft is only a stand-in for a new session when it already belongs
 * to the owner a new session would get. Changing the default device/profile
 * deliberately leaves existing drafts where they are, so a draft of the old
 * owner must not swallow a "+" meant for the new one: the caller creates
 * under the default instead. No default means the ambient owner, as before.
 * `routes` are the draft's exact owners; `legacyProfile` its profile-only
 * owner when it has none.
 */
function ownedByDefault(routes: AgentProfileRoute[], legacyProfile: string): boolean {
  const target = defaultNewSessionTarget()

  if (!target) {
    return true
  }

  if (target.route) {
    const route = target.route

    return routes.some(owner => sameRoute(owner, route))
  }

  return routes.length === 0 && normalizeProfileKey(legacyProfile) === normalizeProfileKey(target.profile)
}

// The project a folder belongs to; Home (no folder) and folders outside every
// project are no project. A tab is judged by the folder the client last asked
// it to use: a Home tab's live cwd is the gateway's fallback folder, not ''.
const projectOf = (cwd: string): null | string => (cwd.trim() ? projectIdForCwd(cwd) : null)

/**
 * A blank draft only stands in for a generic new chat when it sits in the
 * project that chat would start in (none for Home, else the configured default
 * folder's). A blank draft from a project's "+" is that project's chat:
 * fronting it for the tab-strip "+" would drop the user back into the project.
 * Both a blank project draft and a blank Home draft may therefore be open.
 */
const inNewChatProject = (cwd: string, profile?: string): boolean =>
  projectOf(cwd) === projectOf(resolveNewSessionCwd(profile))

/**
 * A Sessions tab nobody has used: no listed row, a bound runtime whose state
 * reads zero messages and idle, nothing typed, nothing queued. A tab whose
 * state is not known yet (restored, still resuming, failed) is NOT untouched:
 * unknown never reads as empty.
 */
export function isUntouchedDraftTile(tile: SessionTile): boolean {
  if ((tile.workspaceMode ?? 'sessions') !== 'sessions' || tile.error || !tile.runtimeId) {
    return false
  }

  const state = $sessionStates.get()[tile.runtimeId]

  return (
    Boolean(state) &&
    state.messages.length === 0 &&
    !state.busy &&
    !tabsGivenAgent.has(tile.storedSessionId) &&
    ownedByDefault(getSessionOwnerHints(tile.storedSessionId), tile.ownerProfile || 'default') &&
    inNewChatProject(
      draftTabFolder(tile.runtimeId) ?? state.cwd ?? '',
      tile.ownerRoute?.profile || tile.ownerProfile
    ) &&
    !$sessions.get().some(session => sessionMatchesStoredId(session, tile.storedSessionId)) &&
    draftIsEmpty(`tile:${tile.storedSessionId}`, tile.storedSessionId) &&
    !hasQueued(tile.storedSessionId, tile.runtimeId)
  )
}

// A row without a message is this window's own, as a new split's is: no gateway lists a chat before its first one.
const neverSentWithText = (target: string, id: string, runtimeId: null | string | undefined): boolean =>
  !(runtimeId && $sessionStates.get()[runtimeId]?.messages.length) &&
  !$sessions.get().some(session => session.message_count > 0 && sessionMatchesStoredId(session, id)) &&
  (!draftIsEmpty(target, id) || hasQueued(id, runtimeId ?? undefined))

/** Something is typed in a chat that was never sent. The sidebar has a row for that only while it is open. */
export const tileHasUnsentText = ({ runtimeId, storedSessionId }: SessionTile): boolean =>
  neverSentWithText(`tile:${storedSessionId}`, storedSessionId, runtimeId)

/** The same of the chat in main. */
export function mainHasUnsentText(): boolean {
  const id = $selectedStoredSessionId.get()

  return id
    ? neverSentWithText('main', id, $activeSessionId.get())
    : !$workspaceIsPage.get() && !draftIsEmpty('main', freshDraftScope())
}

/** Whether a chat can take main's place. With one chat open at a time none does in which nothing was sent yet: the next
 *  one opened there would close it, with whatever is typed in it by then. */
export const canMoveIntoMain = (tile: SessionTile): boolean =>
  !opensOneChat() || !($draftSessionIds.get().includes(tile.storedSessionId) || tileHasUnsentText(tile))

/** Main holds a blank new chat in the new-chat project: no session yet, no page over it, nothing typed. */
function mainIsUntouchedDraft(): boolean {
  const owner = resolveNewChatOwnerRoute()

  return (
    !mainChatOccupied($activeSessionId.get(), $selectedStoredSessionId.get()) &&
    !$workspaceIsPage.get() &&
    ownedByDefault(owner ? [owner] : [], $newChatProfile.get() || $activeGatewayProfile.get()) &&
    inNewChatProject(resolveFreshDraftCwd()) &&
    draftIsEmpty('main', freshDraftScope())
  )
}

/**
 * The tab-strip "+" / ⌘T opens a new session as a tab. When this window
 * already shows a blank one owned by the default new-session owner, in the
 * project a new chat starts in, front it
 * instead of minting another identical "New session" tab, so repeated clicks land on the one pending draft (#145594).
 * Returns true when a draft was fronted and the caller must not create one.
 */
export function frontUntouchedDraftTab(): boolean {
  if (mainIsUntouchedDraft()) {
    revealTreePane('workspace')
    noteActiveTreeGroup(null)

    return true
  }

  const tile = $sessionTiles.get().find(isUntouchedDraftTile)

  return Boolean(tile && focusOpenSession(tile.storedSessionId) === 'tile')
}
