/**
 * The agent chosen in a new chat's message box, which is that chat's alone.
 *
 * It is held where the owner of the unsent chat always is (`$newChatRoute` and its kin), so that Send, the chat's row and
 * the box itself all read the one thing. Here is only who new chats start with otherwise, for every one but that.
 */
import { LOCAL_CONNECTION_ID } from '@hermes/shared'
import { atom, computed, map } from 'nanostores'

import { routeSessionId } from '@/app/routes'
import { hostHas } from '@/lib/host-capabilities'

import { $freshDraftKey, freshDraftScope, newSessionDraftAnnouncedFor } from './composer'
import { $connectionsRegistry } from './connection-registry-state'
import { $defaultProfileRoute } from './default-profile'
import { $fleetRoster } from './fleet-roster'
import { $primaryGatewayRoute } from './gateway-primary-route'
import { notifyError } from './notifications'
import { machineOrderKey } from './portal-agent-order'
import { isPortalOwnerRegistered } from './portal-projects'
import {
  $activeGatewayProfile,
  $newChatProfile,
  $newChatRoute,
  type AgentProfileRoute,
  ensureGatewayAgent,
  normalizeProfileKey,
  pinLegacyNewChatProfile,
  pinNewChatProfile,
  pinNewChatRoute,
  requestFreshSession,
  resolveActiveSourceOwnerRoute,
  resolveNewChatOwnerRoute
} from './profile'
import { $selectedStoredSessionId } from './session'
import { noteUserSessionOpen } from './session-open-intent'
import { windowConnectionOverride } from './windows'

interface NewChatOwner {
  profile: string
  route: AgentProfileRoute | null
}

interface DraftChoice extends NewChatOwner {
  agent: ChosenAgent
  /** Stops waiting for the unsent chat it was made for to end. */
  release: () => void
  usual: NewChatOwner
}

let choice: DraftChoice | null = null

/** None once the new chat was pinned to someone else: that is a later word than this one. */
function choiceInForce(): DraftChoice | null {
  if (!choice) {
    return null
  }

  const route = $newChatRoute.get()

  return route === choice.route && (route || $newChatProfile.get() === choice.profile) ? choice : null
}

/** By name, even where new chats went by the gateway the window is on: that is the chosen agent's by now. */
function endChoice(): void {
  const usual = usualNewChatOwner()

  choice?.release()
  choice = null

  if (usual?.route) {
    pinNewChatRoute(usual.route)
  } else if (usual) {
    pinLegacyNewChatProfile(usual.profile)
  }
}

/** Ends the choice as another new chat takes the draft's place, or as it was sent and is a chat of its own. */
function waitForDraftToEnd(): () => void {
  const draft = freshDraftScope()

  const stops = [
    $freshDraftKey.listen(next => {
      if (next !== draft) {
        endChoice()
      }
    }),
    $selectedStoredSessionId.listen(chat => {
      if (newSessionDraftAnnouncedFor(chat)) {
        endChoice()
      }
    })
  ]

  return () => stops.forEach(stop => stop())
}

/** The saved default agent with its machine. One that was saved without is on the app's own gateway, as New session has it
 *  (new-session-route.ts), and never where the open chat is. It stays without while that gateway has no name, as with
 *  HERMES_DESKTOP_REMOTE_URL. */
export const $defaultAgent = computed(
  [$defaultProfileRoute, $primaryGatewayRoute, $connectionsRegistry],
  (saved, { connectionId }, registry) => {
    // A window that was opened on another machine has that one's gateway for its own, and not the app's. The Webapp's is
    // always the machine that serves it, whatever the list has.
    const app = hostHas('servingOriginConnection') ? LOCAL_CONNECTION_ID : (registry?.primary ?? LOCAL_CONNECTION_ID)
    const own = windowConnectionOverride() ? app : connectionId

    return saved && { ...saved, connectionId: saved.connectionId ?? own }
  }
)

/** Whether an agent is not there any more: its machine was removed, or lists others and not this one. */
export function isGone({ connectionId, profile, targetProfile }: ChosenAgent): boolean {
  const { agents = [], sources = [] } = $fleetRoster.get() ?? {}
  const isThere = (item: { connectionId: string }) => item.connectionId === machineOrderKey(connectionId)
  const listed = agents.filter(isThere).map(agent => agent.targetProfile || agent.profile)
  // With an error it is an older list, or a stand-in for one while the machine sleeps (rememberSshEnumeration).
  const isItsOwn = !sources.some(source => source.error && isThere(source))

  return (
    !isPortalOwnerRegistered({ connectionId, profile }) ||
    (isItsOwn && listed.length > 0 && !listed.includes(targetProfile || profile))
  )
}

/** Who a new chat starts with while the open one has an agent of its own choosing; null while it has none. Once that is
 *  gone it is its machine's default agent, or the one where this window is once the machine went, in whichever window. */
export function usualNewChatOwner(): NewChatOwner | null {
  const usual = choiceInForce()?.usual ?? null

  if (!usual?.route || !isGone(usual.route)) {
    return usual
  }

  const route = { connectionId: usual.route.connectionId, profile: 'default' }

  return {
    profile: 'default',
    route: isPortalOwnerRegistered(route) ? route : resolveActiveSourceOwnerRoute('default')
  }
}

/** Whether an address that names this agent for the open new chat is out of date: it goes on naming the usual one, and
 *  is not to take back a chat that was given another. */
export function isAddressOfUsualAgent(named: { connectionId: string; profile: string }): boolean {
  const usual = choiceInForce()?.usual.route

  return (
    usual?.connectionId === named.connectionId &&
    (usual.targetProfile ?? usual.profile) === normalizeProfileKey(named.profile)
  )
}

/** The owner of a new chat that is not the open one (`resolveNewChatOwnerRoute`, but for the open one's choice). */
export function nextNewChatRoute(): AgentProfileRoute | null {
  const usual = usualNewChatOwner()

  return usual ? usual.route : resolveNewChatOwnerRoute()
}

/** An agent as the lists of them have it: with no machine where the app knows of none. */
export interface ChosenAgent {
  connectionId: null | string
  gateway?: string
  label?: string
  profile: string
  targetProfile?: string
}

/** The unsent chats in tabs that were given an agent in their message box, with that agent. Such a one is not what a new
 *  chat opens, with nothing typed in it either. */
export const tabsGivenAgent = new Map<string, ChosenAgent>()

/** Those on their way to one, by chat. Nothing is sent from them meanwhile, to the old agent or the new one. */
export const $tabsChangingAgent = map<Record<string, ChosenAgent>>({})

/** The agent that was chosen for an unsent chat, in main (null) or in a tab: not one it is with for no other reason than
 *  that new chats are. */
export const agentChosenFor = (chat: null | string): ChosenAgent | undefined =>
  chat === null ? choiceInForce()?.agent : tabsGivenAgent.get(chat)

/** The unsent chats whose chosen agent is not there any more, by chat ('' is main's), and what to say of it. Nothing is
 *  sent from them until another is chosen. */
export const $chatsWithoutAgent = map<Record<string, string>>({})

/** The window's agent was deleted, or its machine removed. `startOver` takes the window to that machine's default agent
 *  and main to a new chat. One that was given an agent stays as it is: only the window goes, and the chat that is in
 *  front of it, which went with the agent. Any other page can stay. */
export function leaveGoneAgent(connectionId: null | string, startOver: () => Promise<void> | void) {
  if (!choiceInForce()) {
    return startOver()
  }

  if ($selectedStoredSessionId.get()) {
    requestFreshSession({
      preserveRoute: !routeSessionId(window.location.hash.slice(1)),
      rotateFreshDraftKey: false
    })
  }

  return ensureGatewayAgent(connectionId, 'default', { rejectIfNotActivated: true }).catch(error =>
    notifyError(error, 'Failed to switch to profile "default"')
  )
}

let broughtBy: null | string = null

/** The machine that the window left for nothing but the agent chosen for main's new chat. */
export const $machineLeft = atom<null | string>(null)

/** Where the other new chats go on starting, then. Null while the window is where the person went, and once that machine
 *  was removed. */
export const $usualMachine = computed([$machineLeft, $connectionsRegistry], connectionId =>
  isPortalOwnerRegistered({ connectionId, profile: 'default' }) ? connectionId : null
)

/** Whether the panes beside main stay as the window goes to an agent (`scope`), which has a set of its own. They do
 *  where only the agent chosen for the new chat in main brings it there, and then for as long as it is with that one. */
export function keepsPanes(scope: string): boolean {
  if (choiceInForce() && !$selectedStoredSessionId.get()) {
    broughtBy = scope
  } else if (broughtBy !== scope) {
    broughtBy = null
    $machineLeft.set(null)
  }

  return broughtBy !== null
}

/** Whether a tab with an agent on another machine than the window's is there on purpose: that agent was chosen in its
 *  box, or the window left the tab's machine for the one chosen in main's. */
export const isMeantElsewhere = (chat: string): boolean => broughtBy !== null || tabsGivenAgent.has(chat)

/** The unsent chat in main is for this agent, on this gateway. */
export function chooseDraftAgent(agent: ChosenAgent): void {
  const { connectionId, profile, targetProfile } = agent
  const usual = usualNewChatOwner() ?? {
    profile: $newChatProfile.get() || $activeGatewayProfile.get(),
    route: resolveNewChatOwnerRoute()
  }

  const route = connectionId ? pinNewChatRoute({ connectionId, profile, targetProfile }) : null

  noteUserSessionOpen()
  choice?.release()
  choice = {
    agent,
    profile: route?.profile ?? pinNewChatProfile(profile),
    release: waitForDraftToEnd(),
    route,
    usual
  }
}
