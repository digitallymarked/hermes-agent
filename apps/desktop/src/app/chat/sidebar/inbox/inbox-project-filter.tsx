import { createContext, useContext, useState } from 'react'

import { Codicon } from '@/components/ui/codicon'
import {
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSearch,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger
} from '@/components/ui/dropdown-menu'
import { searchFold } from '@/lib/text'

import { useInboxCopy } from './inbox-copy'
import type { ProjectChoice } from './inbox-projects'

/** From this many projects the menu has a search field. */
const SEARCH_THRESHOLD = 8

interface ProjectFilter {
  choices: readonly ProjectChoice[]
  chosen: ProjectChoice | undefined
  onChoose: (key: null | string) => void
}

/** The project the Inbox shows, for the Filters menu and its bar. The sidebar by agent has none: it lists by project. */
export const InboxProjectFilterContext = createContext<null | ProjectFilter>(null)

export const useInboxProjectFilter = () => useContext(InboxProjectFilterContext)

export function InboxProjectSubmenu({ choices, chosen, onChoose }: ProjectFilter) {
  const copy = useInboxCopy()
  const [query, setQuery] = useState('')
  const typed = searchFold(query.trim())

  return (
    <DropdownMenuSub onOpenChange={() => setQuery('')}>
      <DropdownMenuSubTrigger>
        <Codicon aria-hidden className="text-muted-foreground" name="folder" size="0.8125rem" />
        <span className="max-w-44 min-w-0 truncate">{chosen?.label ?? copy.allProjects}</span>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-w-72 min-w-52">
        {choices.length >= SEARCH_THRESHOLD && (
          <DropdownMenuSearch
            aria-label={copy.findProject}
            onValueChange={setQuery}
            placeholder={copy.findProject}
            value={query}
          />
        )}
        <DropdownMenuRadioGroup onValueChange={key => onChoose(key || null)} value={chosen?.key ?? ''}>
          {!typed && <DropdownMenuRadioItem value="">{copy.allProjects}</DropdownMenuRadioItem>}
          {choices
            .filter(choice => searchFold(choice.label).includes(typed))
            .map(choice => (
              <DropdownMenuRadioItem key={choice.key} value={choice.key}>
                <span className="min-w-0 wrap-anywhere">{choice.label}</span>
              </DropdownMenuRadioItem>
            ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}
