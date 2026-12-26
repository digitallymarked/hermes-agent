import { useStore } from '@nanostores/react'
import { type RefObject, useRef } from 'react'

import { useI18n } from '@/i18n'
import { agentSidebarKey, type AgentSidebarOwner } from '@/store/agent-sidebar-preferences'
import { $inboxProject } from '@/store/chat-inbox'
import { $activeConnectionId } from '@/store/connections'
import { notifyError } from '@/store/notifications'
import { agentsToName } from '@/store/portal-project-removal'
import type { PortalProject } from '@/store/portal-projects'
import { $activeGatewayProfile } from '@/store/profile'
import { setActiveProject } from '@/store/projects'

import {
  PortalProjectDialogs,
  PortalProjectMenu,
  PortalProjectRenameInput,
  usePortalProjectActions
} from '../portal/portal-agent-projects'
import { usePortalProjectsCopy } from '../portal/portal-projects-copy'
import { agentKey, type SimplifiedAgent } from '../use-simplified-agents'

import { clearInboxSelection } from './inbox-selection'
import { hasProject, repeats } from './project-choices'
import type { RowProject } from './use-inbox-projects'
import type { InboxSidebarLists } from './use-inbox-sidebar'

export interface ProjectMenuOptions {
  /** The project as each agent has it, in the order of `projectCopies`. */
  copies: readonly RowProject[]
  /** The scroller of the list. */
  listRef: RefObject<HTMLElement | null>
  sidebar: InboxSidebarLists
}

/** The project's own menu, as its row has it in the sidebar by agent, for all the agents that have the project: their
 *  gateway keeps one record of it. So a change is asked for once, by the first copy, and the others are read again
 *  after. What concerns one agent alone names that one, and goes by its copy. */
export function useProjectMenu({ copies, listRef, sidebar }: ProjectMenuOptions) {
  const { t } = useI18n()
  const words = usePortalProjectsCopy()
  const activeConnection = useStore($activeConnectionId)
  const activeProfile = useStore($activeGatewayProfile)
  /** The strip that the menu is on. */
  const stripRef = useRef<HTMLElement>(null)
  const { agents, all, settled } = sidebar
  const [{ owner, project }] = copies

  const agentOf = (one: AgentSidebarOwner): SimplifiedAgent =>
    agents.agents.find(agent => agentKey(agent) === agentSidebarKey(one)) ?? {
      ...one,
      gateway: '',
      id: one.profile,
      label: one.profile
    }

  // To the menu's button, or to the list where the strip has gone with its project. Where the focus has been put
  // meanwhile it stays, unless that is a dialog on its way out.
  const focusBack = () => {
    requestAnimationFrame(() => {
      const held = document.activeElement
      const dialog = held?.closest('[role="dialog"]')

      if (!held || held === document.body || (dialog && !dialog.contains(listRef.current))) {
        const button = stripRef.current?.querySelector<HTMLElement>('.portal-project-menu-trigger')

        ;(button ?? listRef.current)?.focus({ preventScroll: true })
      }
    })
  }

  const { dialogs, menuProps, renaming, requestDelete, ...field } = usePortalProjectActions({
    agent: agentOf(owner),
    allAgentSessionIds: [...all, ...settled].map(row => row.id),
    onClosed: focusBack,
    owner,
    project,
    roster: agents.agents
  })

  // The project is chosen by one agent's copy: once that is gone, the list shows all chats. So a change first makes it
  // the copy that is to go, or one that is to stay. If the gateway refuses, the copy comes back and the project with it.
  const goBy = (one: AgentSidebarOwner, from?: AgentSidebarOwner) =>
    $inboxProject.set({ from, owner: one, projectId: project.id })

  /** What asks about the agents that have the project names them by their gateway's word: a copy here can be from before
   *  one came or went. */
  const withAgents = async (ask: (present: PortalProject['agents']) => void) => {
    const present = await agentsToName(owner, project)

    if (stripRef.current) {
      ask(present)
    }
  }

  const askToDelete = (present: PortalProject['agents']) => {
    goBy(owner)
    requestDelete(present)
  }

  const active = agentSidebarKey({ connectionId: activeConnection, profile: activeProfile })
  const theirs = copies.filter(copy => hasProject(copy.owner, project))
  const labels = theirs.map(copy => agentOf(copy.owner).label)

  return {
    dialogs: (
      <PortalProjectDialogs
        {...dialogs}
        // Of several, the text names all of them, where "this agent" would name none.
        deleteSharedBody={dialogs.sharedLabel ?? dialogs.deleteSharedBody}
        onRemove={from => {
          goBy(from.owner)
          dialogs.onRemove(from)
        }}
        onShare={names => {
          // The first of them is this copy's own agent, where that stays.
          goBy({ ...owner, profile: names[0] }, owner)
          dialogs.onShare(names)
        }}
        removable={theirs.map((copy, at) => ({
          label: repeats(labels, labels[at]) ? copy.owner.profile : labels[at],
          owner: copy.owner,
          project
        }))}
      />
    ),
    menu: (
      <PortalProjectMenu
        {...menuProps}
        onRequestDelete={() => void withAgents(askToDelete)}
        // The active project is the window's own agent's, whoever else has it.
        onSetActive={
          copies.some(copy => agentSidebarKey(copy.owner) === active)
            ? id => void setActiveProject(id).catch(error => notifyError(error, t.errors.genericFailure))
            : undefined
        }
        onShare={() => void withAgents(menuProps.onShare)}
        onStartChat={() => {
          clearInboxSelection()
          menuProps.onStartChat()
        }}
      />
    ),
    nameField: renaming && (
      <PortalProjectRenameInput
        draft={field.draft}
        label={words.renameLabel(project.name)}
        onCancel={field.cancelRename}
        onCommit={field.commitRename}
        onDraftChange={field.setDraft}
      />
    ),
    stripRef
  }
}
