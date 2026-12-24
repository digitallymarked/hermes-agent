import { useStore } from '@nanostores/react'

import {
  DropdownMenuCheckboxItem,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSeparator
} from '@/components/ui/dropdown-menu'
import { $inboxProjects, $inboxSettledProjects, $inboxSidebar } from '@/store/chat-inbox'
import { $portalAgentProjects, portalProjectCacheKey } from '@/store/portal-projects'

import { usePortalSettleCopy } from '../portal/portal-settle-copy'
import { useSimplifiedAgents } from '../use-simplified-agents'

import { useInboxCopy } from './inbox-copy'
import { projectChoices } from './project-choices'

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

  const picked = new Set(shown.map(({ owner, projectId }) => portalProjectCacheKey(owner, projectId)))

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
                  picked.has(choice.key)
                    ? shown.filter(({ owner, projectId }) => portalProjectCacheKey(owner, projectId) !== choice.key)
                    : [...shown, choice.target]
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
