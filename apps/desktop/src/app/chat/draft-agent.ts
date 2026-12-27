import { useEffect } from 'react'

import type { useSessionActions } from '@/app/session/hooks/use-session-actions'
import { applyFreshDraftWorkspace } from '@/app/session/hooks/use-session-actions/fresh-draft-workspace'
import { $inboxProject } from '@/store/chat-inbox'
import {
  clearSessionDraft,
  type ComposerAttachment,
  requestComposerDraftSync,
  stashSessionDraft,
  takeSessionDraft
} from '@/store/composer'
import { $activeConnectionId } from '@/store/connections'
import {
  $machineLeft,
  $tabsChangingAgent,
  $usualMachine,
  agentChosenFor,
  chooseDraftAgent,
  type ChosenAgent,
  tabsGivenAgent
} from '@/store/draft-agent'
import { $fleetRoster } from '@/store/fleet-roster'
import { activeGatewayConnectionId } from '@/store/gateway'
import { notifyError } from '@/store/notifications'
import { machineOrderKey } from '@/store/portal-agent-order'
import {
  $pendingPortalProjectForNewChat,
  $portalAgentProjects,
  agentPortalProjectsFor,
  armPortalProjectNewChat,
  clearPendingPortalProjectNewChat,
  isPortalOwnerRegistered
} from '@/store/portal-projects'
import {
  $activeGatewayProfile,
  $newChatProfile,
  $newChatRoute,
  createPickActivationGuard,
  currentNewChatIntent,
  ensureGatewayAgent
} from '@/store/profile'
import { exitProjectScope } from '@/store/project-scope'
import {
  $currentCwd,
  $currentCwdExplicit,
  $sessions,
  $workspaceCwdOwner,
  setCurrentBranch,
  setCurrentCwdExplicit,
  setCurrentCwdTransient,
  setCurrentFastMode,
  setCurrentReasoningEffort,
  setCurrentServiceTier,
  setWorkspaceCwdOwner
} from '@/store/session'
import { $focusedStoredSessionId, TILE_PANE_PREFIX } from '@/store/session-focus'
import { $draftSessionIds, $sessionTiles, discardSessionTile } from '@/store/session-states'
import { replaceSessionSlot } from '@/store/session-states/chat-splits'

import { requestComposerFocus } from './composer/focus'
import { tileHasUnsentText } from './reuse-draft-tab'
import { newSessionSplitTarget } from './sidebar/simplified-new-session-model'
import { agentKey, agentOwner } from './sidebar/use-simplified-agents'

/** What main's box offers (models, effort, commands, folders) is from the gateway the window is on, so that goes to the
 *  chosen agent's. */
function goToDraftAgent(): void {
  const connectionId = $newChatRoute.get()?.connectionId ?? null
  const profile = $newChatProfile.get() ?? ''

  if (activeGatewayConnectionId() === connectionId && $activeGatewayProfile.get() === profile) {
    return
  }

  $machineLeft.set($usualMachine.get() ?? activeGatewayConnectionId() ?? $activeConnectionId.get())

  const guard = createPickActivationGuard(currentNewChatIntent())

  void ensureGatewayAgent(connectionId, profile, {
    beforeActivate: guard.beforeActivate,
    rejectIfNotActivated: true,
    signal: guard.signal
  })
    .then(() => {
      if (!guard.signal.aborted) {
        // The last agent's still, until this one's are read (useGatewayScopeRefresh).
        setCurrentReasoningEffort('')
        setCurrentServiceTier('')
        setCurrentFastMode(false)
      }
    })
    .catch((error: unknown) => {
      if (!guard.signal.aborted) {
        notifyError(error, `Failed to open profile "${profile}"`)
      }
    })
    .finally(guard.dispose)
}

/** Main's new chat goes on with another agent. What is typed and attached stays. Its folder is that agent's own, unless
 *  the chat was started in a project that both share. */
export function giveDraftTo(agent: ChosenAgent): void {
  const owner = agentOwner(agent)
  const started = $pendingPortalProjectForNewChat.get()
  const shared =
    started &&
    machineOrderKey(started.owner.connectionId) === machineOrderKey(owner.connectionId) &&
    agentPortalProjectsFor($portalAgentProjects.get(), owner).projects.some(({ id }) => id === started.projectId)

  chooseDraftAgent(agent)

  if (shared) {
    const before = $sessions.get().map(({ id }) => id)

    armPortalProjectNewChat(owner, started.projectId, before, null, { backend: started.backend })
  } else {
    if (started) {
      clearPendingPortalProjectNewChat()
      // The list is narrowed to that project, and would not have this chat's row.
      $inboxProject.set(null)
    }

    exitProjectScope()
    applyFreshDraftWorkspace({})
    setCurrentBranch('')
  }

  goToDraftAgent()
}

/** Whether an agent is not there any more: its machine was removed, or lists others and not this one. */
function isGone(agent: ChosenAgent): boolean {
  const onItsMachine = ($fleetRoster.get()?.agents ?? []).filter(
    ({ connectionId }) => machineOrderKey(connectionId) === machineOrderKey(agent.connectionId)
  )

  return (
    !isPortalOwnerRegistered(agent) ||
    (onItsMachine.length > 0 && !onItsMachine.some(listed => agentKey(listed) === agentKey(agent)))
  )
}

type OpenNewSessionTile = ReturnType<typeof useSessionActions>['openNewSessionTile']

let openTile: OpenNewSessionTile | null = null

/** What the message boxes need of the app around them. */
export function useDraftAgents(openNewSessionTile: OpenNewSessionTile): void {
  // For the chat of another agent in a tab's place (`moveDraftTab`).
  useEffect(() => {
    openTile = openNewSessionTile

    return () => {
      openTile = null
    }
  }, [openNewSessionTile])

  // Back at main's new chat from another, which had the window go to its own agent. The box says it when that is gone.
  useEffect(
    () =>
      $focusedStoredSessionId.listen(chat => {
        const agent = chat ? undefined : agentChosenFor(null)

        if (agent && !isGone(agent)) {
          goToDraftAgent()
        }
      }),
    []
  )
}

/** As it was before the chat it was attached to took it: that one's gateway has the copy, and another needs its own. */
export function unattached(attachment: ComposerAttachment): ComposerAttachment {
  const { attachedSessionId, detail, kind, path } = attachment

  return attachedSessionId
    ? {
        ...attachment,
        attachedSessionId: undefined,
        path: kind === 'image' ? (detail ?? path) : path,
        refText: path ? undefined : attachment.refText,
        uploadState: undefined
      }
    : attachment
}

/** An unsent chat in a tab is one at its agent's gateway already, so another agent is another chat there. That takes the
 *  tab's place, with what is typed and attached by then. This one stays where no such chat could be made (which is
 *  said), where something was sent in it meanwhile, and where the other has words of its own. */
export async function moveDraftTab(storedSessionId: string, agent: ChosenAgent): Promise<void> {
  $tabsChangingAgent.setKey(storedSessionId, agent)

  try {
    await replaceDraftTab(storedSessionId, agent)
  } finally {
    $tabsChangingAgent.setKey(storedSessionId, undefined)
  }
}

async function replaceDraftTab(storedSessionId: string, agent: ChosenAgent): Promise<void> {
  const pane = `${TILE_PANE_PREFIX}${storedSessionId}`
  const folder = $currentCwd.get()
  const folderOwner = $workspaceCwdOwner.get()
  const folderPicked = $currentCwdExplicit.get()

  const opened = await openTile?.('center', {
    anchor: pane,
    before: pane,
    listed: false,
    ...newSessionSplitTarget(agent)
  })

  const tiles = $sessionTiles.get()
  const previous = tiles.find(tile => tile.storedSessionId === storedSessionId)
  const next = tiles.find(tile => tile.storedSessionId === opened)

  // A new tab gives the window its folder, which is main's new chat's too.
  if (folderPicked) {
    setCurrentCwdExplicit(true)
  }

  if (!next) {
    return
  }

  if ($workspaceCwdOwner.get() === next.storedSessionId) {
    setCurrentCwdTransient(folder)
    setWorkspaceCwdOwner(folderOwner)
  }

  if (tileHasUnsentText(next)) {
    return
  }

  if (!previous || !$draftSessionIds.get().includes(storedSessionId)) {
    discardSessionTile(next.storedSessionId)

    return
  }

  tabsGivenAgent.set(next.storedSessionId, agent)
  requestComposerDraftSync('flush', `tile:${storedSessionId}`)

  const { attachments, text } = takeSessionDraft(storedSessionId)

  stashSessionDraft(next.storedSessionId, text, attachments.map(unattached))
  requestComposerDraftSync('reload', `tile:${next.storedSessionId}`)
  clearSessionDraft(storedSessionId)
  // Or this box would leave its words there again as it goes.
  requestComposerDraftSync('reload', `tile:${storedSessionId}`)
  replaceSessionSlot(
    tiles.filter(tile => tile !== next),
    previous,
    next
  )
  requestComposerFocus(`tile:${next.storedSessionId}`)
}
