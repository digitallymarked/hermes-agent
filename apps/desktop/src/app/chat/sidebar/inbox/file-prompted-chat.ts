import { getRuntimeI18nLocale } from '@/i18n/runtime'
import { requestedProject } from '@/lib/project-request'
import type { AgentSidebarOwner } from '@/store/agent-sidebar-preferences'
import { $inboxSidebar } from '@/store/chat-inbox'
import { $activeConnectionId } from '@/store/connections'
import { notify } from '@/store/notifications'
import {
  $portalAgentProjects,
  $portalOptimisticSessionProject,
  agentPortalProjectsFor,
  ownerSupportsProjectMembership,
  portalOptimisticKey,
  resolvePortalProjectForSession
} from '@/store/portal-projects'
import { persistPortalSessionMembership, restorePortalSessionMembershipSynced } from '@/store/portal-projects-sync'
import { $sessions } from '@/store/session'
import { $sessionStates, knownOwnerForSession } from '@/store/session-states'

import { portalSettleCopy } from '../portal/portal-settle-copy'

import { resolveInboxCopy } from './inbox-copy'

const UNDO_MS = 8_000

/** File a chat in the project its own prompt asks for ("this is for the Hitmark project"). Membership
 *  alone changes, never the folder the agent works in; an agent too old to tell the two apart is left be. */
export async function filePromptedChat(sessionId: string, owner: AgentSidebarOwner, text: string): Promise<void> {
  if (!$inboxSidebar.get()) {
    return
  }

  const entry = agentPortalProjectsFor($portalAgentProjects.get(), owner)
  const asked = requestedProject(
    text,
    entry.projects.filter(project => project.backend && !project.archived)
  )

  if (!asked || !ownerSupportsProjectMembership(owner)) {
    return
  }

  const row = $sessions.get().find(item => item.id === sessionId)
  const current = resolvePortalProjectForSession(entry, row ?? { id: sessionId }, undefined, {
    backendSupportsProjectId: true,
    optimistic: $portalOptimisticSessionProject.get()[portalOptimisticKey(owner, sessionId)]
  })

  if (current === asked.id) {
    return
  }

  const prior = {
    backendSupported: true,
    fallbackProject: entry.projects.find(project => project.id === current) ?? null,
    movedTo: { storedProjectId: asked.id },
    storedProjectId: row?.project_id ?? null
  }

  if (!(await persistPortalSessionMembership(owner, sessionId, { project_id: asked.id, state: 'assigned' }))) {
    return
  }

  const locale = getRuntimeI18nLocale()

  notify({
    action: {
      label: portalSettleCopy(locale).undo,
      onClick: () => void restorePortalSessionMembershipSynced(owner, sessionId, prior)
    },
    durationMs: UNDO_MS,
    kind: 'success',
    message: resolveInboxCopy(locale).movedTo(asked.name)
  })
}

/** The same, for the chat a prompt was just accepted into. Its owner must be known: nothing is guessed. */
export function filePromptedRuntime(runtimeId: string, text: string): void {
  const sessionId = $sessionStates.get()[runtimeId]?.storedSessionId
  const owner = knownOwnerForSession(runtimeId)

  if (!sessionId || !owner) {
    return
  }

  void filePromptedChat(
    sessionId,
    typeof owner === 'string'
      ? { connectionId: $activeConnectionId.get(), profile: owner }
      : { connectionId: owner.connectionId, profile: owner.targetProfile || owner.profile },
    text
  )
}
