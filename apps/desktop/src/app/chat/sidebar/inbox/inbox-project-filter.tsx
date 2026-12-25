import { useStore } from '@nanostores/react'

import {
  DropdownMenuCheckboxItem,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSeparator
} from '@/components/ui/dropdown-menu'
import { $inboxProjects, $inboxSettledProjects, $inboxSidebar, type InboxProject } from '@/store/chat-inbox'
import { $portalAgentProjects } from '@/store/portal-projects'

import { usePortalSettleCopy } from '../portal/portal-settle-copy'
import { useSimplifiedAgents } from '../use-simplified-agents'

import { useInboxCopy } from './inbox-copy'
import { listedProjectKey, projectChoices, projectCopies } from './project-choices'

const NO_ROWS: never[] = []

/** The filter menu's projects: any number of them narrow the list, and it is the way to one whose chats
 *  are too old, or too settled, to be on screen. */
export function InboxProjectFilter() {
  const copy = useInboxCopy()
  const settleCopy = usePortalSettleCopy()
  const enabled = useStore($inboxSidebar)
  const shown = useStore($inboxProjects)
  const settled = useStore($inboxSettledProjects)
  const all = useStore($portalAgentProjects)
  const { agents } = useSimplifiedAgents(NO_ROWS)
  const choices = enabled ? projectChoices(agents, all, settled) : []

  if (choices.length === 0) {
    return null
  }

  // By the project each pick stands for, so a shared one is picked whichever agent's copy was.
  const keyOf = (pick: InboxProject) => projectCopies(all, pick).map(listedProjectKey).at(0)
  const picked = new Set(shown.flatMap(pick => keyOf(pick) ?? []))

  return (
    <>
      <DropdownMenuGroup>
        <DropdownMenuLabel>{copy.project}</DropdownMenuLabel>
        <div className="max-h-48 overflow-y-auto">
          <DropdownMenuCheckboxItem
            checked={picked.size === 0}
            onSelect={event => {
              event.preventDefault()
              $inboxProjects.set([])
            }}
          >
            {copy.allChats}
          </DropdownMenuCheckboxItem>
          {choices.map(choice => (
            <DropdownMenuCheckboxItem
              checked={picked.has(choice.key)}
              key={choice.key}
              onSelect={event => {
                event.preventDefault()
                $inboxProjects.set(
                  picked.has(choice.key) ? shown.filter(pick => keyOf(pick) !== choice.key) : [...shown, choice.target]
                )
              }}
            >
              <span className="min-w-0 flex-1 truncate">{choice.label}</span>
              {choice.settled && <span className="text-muted-foreground">{settleCopy.settled}</span>}
            </DropdownMenuCheckboxItem>
          ))}
        </div>
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
    </>
  )
}
