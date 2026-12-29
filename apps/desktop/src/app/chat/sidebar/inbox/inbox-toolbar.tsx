import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSearch,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Tip } from '@/components/ui/tooltip'
import { searchFold } from '@/lib/text'

import { useInboxCopy } from './inbox-copy'
import type { ProjectChoice } from './inbox-projects'
import type { PickKind } from './use-inbox-selection'

/** From this many projects the menu has a search field. */
const SEARCH_THRESHOLD = 8

interface ProjectFilterProps {
  choices: readonly ProjectChoice[]
  chosen: ProjectChoice | undefined
  onChoose: (key: null | string) => void
}

function ProjectFilter({ choices, chosen, onChoose }: ProjectFilterProps) {
  const copy = useInboxCopy()
  const [query, setQuery] = useState('')
  const typed = searchFold(query.trim())

  return (
    <DropdownMenu onOpenChange={() => setQuery('')}>
      <DropdownMenuTrigger asChild>
        <Button className="portal-inbox-project-filter" data-active={chosen ? 'true' : undefined} size="xs" variant="ghost">
          <Codicon aria-hidden name="folder" size="0.875rem" />
          <span className="min-w-0 truncate">{chosen?.label ?? copy.allProjects}</span>
          <Codicon aria-hidden name="chevron-down" size="0.75rem" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-80 max-w-72 min-w-52 overflow-y-auto">
        {choices.length >= SEARCH_THRESHOLD && (
          <DropdownMenuSearch aria-label={copy.findProject} onValueChange={setQuery} placeholder={copy.findProject} value={query} />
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
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

interface InboxToolbarProps extends ProjectFilterProps {
  busy: boolean
  count: number
  kind: null | PickKind
  onAct: () => void
  onClear: () => void
  onSelect: () => void
  picking: boolean
}

/** One row over the list: the project it shows and the way into picking chats, or while some are picked how many they
 *  are and the one thing to do with them. */
export function InboxToolbar({ busy, count, kind, onAct, onClear, onSelect, picking, ...filter }: InboxToolbarProps) {
  const copy = useInboxCopy()
  const label = copy.selected(count)

  return (
    <>
      <span aria-live="polite" className="sr-only" role="status">
        {picking ? label : ''}
      </span>
      {picking ? (
        <div aria-busy={busy || undefined} aria-label={label} className="portal-inbox-toolbar" role="toolbar">
          <span aria-hidden className="min-w-0 flex-1 truncate ps-2">
            {label}
          </span>
          <Button disabled={busy || !kind} onClick={event => event.detail < 2 && onAct()} size="xs" variant="ghost">
            {kind === 'settled' ? copy.reopen : copy.settle}
          </Button>
          <Tip label={copy.done}>
            <Button aria-label={copy.done} autoFocus={count === 0} onClick={onClear} size="icon-xs" variant="ghost">
              <Codicon aria-hidden name="close" size="0.875rem" />
            </Button>
          </Tip>
        </div>
      ) : (
        <div className="portal-inbox-toolbar">
          <ProjectFilter {...filter} />
          <span className="flex-1" />
          <Tip label={copy.select}>
            <Button aria-label={copy.select} onClick={onSelect} size="icon-xs" variant="ghost">
              <Codicon aria-hidden name="checklist" size="0.875rem" />
            </Button>
          </Tip>
        </div>
      )}
    </>
  )
}
