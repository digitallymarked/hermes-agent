// The new chat of a text from outside the main composer (Quick Entry): made for its owner, or not at all.
import { activeGatewayConnectionId } from '@/store/gateway'
import { $activeGatewayProfile, type AgentProfileRoute } from '@/store/profile'
import { $focusedStoredSessionId } from '@/store/session-focus'
import { isSessionOwnerRoute, requestForSessionProfile } from '@/store/session-request-router'
import type { SessionCreateResponse } from '@/types/hermes'

import { sessionContextDrift } from '../session-context-drift'

import type { SessionActionsOptions } from './options'
import { createGatewaySession, desktopSessionCreateParams } from './session-create-request'
import { resolveSessionOwner } from './utils'

type MainWindow = Pick<SessionActionsOptions, 'getRouteToken' | 'requestGateway' | 'selectedStoredSessionIdRef'>

/** Makes the chat on `owner`'s gateway. Null is an agent by its name alone, which is on the window's own. A chat that is
 *  not to have the text after all is closed again, as in createBackendSessionForSend. */
export async function createSessionForText(
  cwd: string,
  owner: AgentProfileRoute | null,
  { getRouteToken, requestGateway, selectedStoredSessionIdRef }: MainWindow
): Promise<{ created: SessionCreateResponse; stored: string }> {
  // IPC delivers the quick-entry submit as one task, and the drift guard
  // classifies by route/selection tokens. Capture them BEFORE the create:
  // the session.create round-trip is seconds long, and the caller's own
  // re-home onto the created session must never read as user drift
  // (same contract as createBackendSessionForSend's starting tokens).
  const startRouteToken = getRouteToken()
  const startSelectedStoredId = selectedStoredSessionIdRef.current
  // The legacy door for a bare name: a saved machine that the window is on can have an agent of that name too.
  const params = await desktopSessionCreateParams(cwd, owner, undefined, true)
  const profile = $activeGatewayProfile.get()

  // By name alone, the request goes to the gateway of the chat in front, and the prompt to the window's own.
  const inFront = $focusedStoredSessionId.get() ?? selectedStoredSessionIdRef.current
  const maker = owner ?? (await resolveSessionOwner(inFront)) ?? profile

  if (!owner && isSessionOwnerRoute(maker) && maker.connectionId !== activeGatewayConnectionId()) {
    throw new Error(`No new chat with "${profile}" by name alone: a chat of connection "${maker.connectionId}" is open`)
  }

  const created = await createGatewaySession(owner, params, requestGateway)
  const stored = created.stored_session_id
  const profileNow = $activeGatewayProfile.get()

  // Only a genuine user move to a DIFFERENT chat mid-create orphans the
  // minted session; the caller's own re-home names it, so it is not drift.
  const drift =
    stored &&
    (sessionContextDrift({
      startRouteToken,
      nowRouteToken: getRouteToken(),
      startSelectedStoredId,
      nowSelectedStoredId: selectedStoredSessionIdRef.current,
      submitTargetStoredId: stored
    }) ??
      // By name alone, the prompt follows the window's profile, so that must still be the create's.
      (owner || profile === profileNow ? null : `profile:${profile}->${profileNow}`))

  if (stored && !drift) {
    return { created, stored }
  }

  if (drift) {
    console.warn('[submit-drift-abort]', drift, { phase: 'quick-entry-new' })
  }

  await requestForSessionProfile(maker, requestGateway, 'session.close', { session_id: created.session_id }).catch(
    () => undefined
  )

  throw new Error(
    drift ? `Quick Entry destination changed mid-create: ${drift}` : 'The new session did not return a stored id.'
  )
}
