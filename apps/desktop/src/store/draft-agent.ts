/**
 * The agent chosen in a new chat's message box, which is that chat's alone.
 *
 * It is held where the owner of the unsent chat always is (`$newChatRoute` and its kin), so that Send, the chat's row and
 * the box itself all read the one thing. Here is only who new chats start with otherwise, for every one but that.
 */
import { atom, map } from 'nanostores'

import { $freshDraftKey, freshDraftScope, newSessionDraftAnnouncedFor } from './composer'
import { notifyError } from './notifications'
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
  resolveNewChatOwnerRoute
} from './profile'
import { $selectedStoredSessionId } from './session'
import { noteUserSessionOpen } from './session-open-intent'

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

/** Who a new chat starts with while the open one has an agent of its own choosing; null while it has none. */
export const usualNewChatOwner = (): NewChatOwner | null => choiceInForce()?.usual ?? null

/** Whether an address that names this agent for the open new chat is out of date: it goes on naming the usual one, and
 *  is not to take back a chat that was given another. */
export function isAddressOfUsualAgent(named: { connectionId: string; profile: string }): boolean {
  const usual = usualNewChatOwner()?.route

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

/** Whether main shows a new chat with an agent of its own choosing. */
export const showsChosenAgent = (): boolean => choiceInForce() !== null && !$selectedStoredSessionId.get()

/** The window's agent was deleted, or its machine removed. `startOver` takes the window to that machine's default agent
 *  and main to a new chat; where main shows one with an agent of its own choosing, only the window goes. */
export function leaveGoneAgent(connectionId: null | string, startOver: () => Promise<void> | void) {
  return showsChosenAgent()
    ? ensureGatewayAgent(connectionId, 'default').catch(error =>
        notifyError(error, 'Failed to switch to profile "default"')
      )
    : startOver()
}

let broughtBy: null | string = null

/** The machine that the window left for nothing but the agent chosen for main's new chat: the others go on starting
 *  there. Null while it is where the person went. */
export const $usualMachine = atom<null | string>(null)

/** Whether the panes beside main stay as the window goes to an agent (`scope`), which has a set of its own. They do
 *  where only the agent chosen for the new chat in main brings it there, and then for as long as it is with that one. */
export function keepsPanes(scope: string): boolean {
  if (showsChosenAgent()) {
    broughtBy = scope
  } else if (broughtBy !== scope) {
    broughtBy = null
    $usualMachine.set(null)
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
