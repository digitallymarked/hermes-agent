import { useStore } from '@nanostores/react'
import { type FocusEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react'

import { Codicon } from '@/components/ui/codicon'
import {
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSearch,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger
} from '@/components/ui/dropdown-menu'
import { useI18n } from '@/i18n'
import { displayPath } from '@/lib/display-path'
import { isImeComposing } from '@/lib/ime'
import { formatDateTime } from '@/lib/time'
import { $touchPointer } from '@/lib/touch-interaction'
import { $inboxProject } from '@/store/chat-inbox'
import { $portalAgentProjects } from '@/store/portal-projects'
import { $sessions } from '@/store/session'

import type { ProjectFilter } from '../portal/portal-filter-menu'
import { sessionRowKey } from '../simplified-session-identity'

import { useInboxCopy } from './inbox-copy'
import { listedProjectKey, matchProjects, orderProjects, type ProjectChoice, projectChoices } from './project-choices'
import { useSettleCopy } from './settle-copy'
import { resolveRowProjects, type RowProject, type useShownProjects } from './use-inbox-projects'
import type { InboxSidebarLists } from './use-inbox-sidebar'

/** From this many projects the list has a search field. */
const SEARCH_THRESHOLD = 8

interface ProjectLineProps {
  agents: InboxSidebarLists['agents']
  chosen: RowProject | undefined
  /** The projects that are settled, each agent's copy by itself. */
  settled: ReadonlySet<string>
}

/** The Filters menu's Project line, and what its button says while the list is narrowed to a project. */
export function useProjectFilter(
  agents: InboxSidebarLists['agents'],
  settled: ReadonlySet<string>,
  shown: ReturnType<typeof useShownProjects>
): ProjectFilter {
  const copy = useInboxCopy()
  const chosen = shown?.copies[0]

  return {
    label: chosen && `${copy.project}: ${chosen.project.name}`,
    line: <ProjectLine agents={agents} chosen={chosen} settled={settled} />
  }
}

/** When each project was last active, by `listedProjectKey`, as far as the chats already loaded tell. */
function loadedActivity({ agents, owner }: InboxSidebarLists['agents']): ReadonlyMap<string, number> {
  const rows = $sessions.get()
  const projects = resolveRowProjects(rows, agents, owner)
  const activity = new Map<string, number>()

  for (const row of rows) {
    const found = projects.get(sessionRowKey(row))

    if (found) {
      const key = listedProjectKey(found)

      activity.set(key, Math.max(activity.get(key) ?? 0, row.last_active || row.started_at))
    }
  }

  return activity
}

function ProjectLine({ agents, chosen, settled }: ProjectLineProps) {
  const copy = useInboxCopy()
  const all = useStore($portalAgentProjects)
  const choices = projectChoices(agents.agents, all, settled)
  const listOpen = useRef(false)
  const listRef = useRef<HTMLDivElement>(null)

  if (choices.length === 0) {
    return null
  }

  // Radix gives the line the focus with each move and click of the pointer on it. What came from the list it has
  // open goes back there, or the caret would leave the search field under the hand that opened it.
  const onLineFocus = (event: FocusEvent) => {
    const { relatedTarget: from } = event

    if (listOpen.current && from instanceof HTMLElement && listRef.current?.contains(from)) {
      event.preventDefault()
      from.focus()
    }
  }

  return (
    <>
      <DropdownMenuSub onOpenChange={open => void (listOpen.current = open)}>
        <DropdownMenuSubTrigger hideChevron onFocus={onLineFocus}>
          <Codicon aria-hidden className="text-muted-foreground" name="folder" size="0.8125rem" />
          {copy.project}
          <span className="flex flex-1 items-center gap-1 ps-4 text-(--ui-text-tertiary)">
            {/* No width of its own, so that a long name does not widen the menu. */}
            <span className="w-0 flex-1 truncate text-end">{chosen?.project.name ?? copy.all}</span>
            <Codicon aria-hidden name="chevron-right" size="1rem" />
          </span>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="portal-inbox-projects" ref={listRef}>
          <ProjectList
            activity={() => loadedActivity(agents)}
            choices={choices}
            chosen={chosen && listedProjectKey(chosen)}
          />
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuSeparator />
    </>
  )
}

interface ProjectListProps {
  /** By `listedProjectKey`, as `chosen` is. */
  activity: () => ReadonlyMap<string, number>
  choices: readonly ProjectChoice[]
  chosen?: string
}

/** What a project has to itself beside one of the same name and agents. A gateway notes when it was made in seconds,
 *  this window in milliseconds. */
const ownMark = ({ createdAt, path }: NonNullable<ProjectChoice['twin']>, locale: string): string =>
  displayPath(path) || formatDateTime(new Date(createdAt < 1e11 ? createdAt * 1000 : createdAt), locale)

/** Mounted while the list is open, so each opening has an order of its own and an empty search. */
function ProjectList({ activity, choices, chosen }: ProjectListProps) {
  const { locale } = useI18n()
  const copy = useInboxCopy()
  const settleCopy = useSettleCopy()
  const [query, setQuery] = useState('')
  const [typing, setTyping] = useState(false)
  const fieldRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  // Taken once: whatever happens meanwhile moves no row from under the pointer.
  const [places] = useState(
    () => new Map(orderProjects(choices, activity(), chosen).map(({ key }, place) => [key, place]))
  )

  const placeOf = ({ key }: ProjectChoice) => places.get(key) ?? places.size
  const ordered = choices.toSorted((a, b) => placeOf(a) - placeOf(b))
  const typed = query.trim()
  const found = matchProjects(ordered, typed)

  // Until the list has mounted Radix holds the focus in the menu, and then gives it to the first row if a key
  // opened it. A tap leaves it where it is: the on-screen keyboard would cover the list.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (!$touchPointer.get() || listRef.current?.contains(document.activeElement)) {
        fieldRef.current?.focus({ preventScroll: true })
      }
    })

    return () => cancelAnimationFrame(frame)
  }, [])

  useEffect(() => void listRef.current?.scrollTo({ top: 0 }), [query])

  const onFieldKeyDown = (event: KeyboardEvent) => {
    const rows = listRef.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]')

    if (!rows?.length || isImeComposing(event)) {
      return
    }

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      rows[event.key === 'ArrowDown' ? 0 : rows.length - 1].focus()
    } else if (event.key === 'Enter' && typed) {
      event.preventDefault()
      rows[0].click()
    }
  }

  return (
    <>
      {places.size >= SEARCH_THRESHOLD && (
        <>
          <DropdownMenuSearch
            aria-label={copy.findProject}
            className="h-5 text-[length:var(--portal-type-ui-size)]"
            onBlur={() => setTyping(false)}
            onFocus={() => setTyping(true)}
            onKeyDown={onFieldKeyDown}
            onValueChange={setQuery}
            placeholder={copy.findProject}
            ref={fieldRef}
            value={query}
          />
          <DropdownMenuSeparator />
        </>
      )}
      <DropdownMenuRadioGroup
        className="dt-portal-scrollbar overflow-y-auto p-1"
        onValueChange={key => $inboxProject.set(choices.find(choice => choice.key === key)?.target ?? null)}
        ref={listRef}
        value={chosen ?? ''}
      >
        {!typed && <DropdownMenuRadioItem value="">{copy.allProjects}</DropdownMenuRadioItem>}
        {found.map((choice, place) => (
          <DropdownMenuRadioItem
            key={choice.key}
            value={choice.key}
            // What Enter takes, while it is the field's Enter. Left out, not undefined: a focused row has its own.
            {...(typed && typing && place === 0 ? { 'data-highlighted': '' } : {})}
          >
            <span className="min-w-0 flex-1 wrap-anywhere">
              {choice.name}
              {choice.agents && (
                <span
                  className="block text-[length:var(--portal-type-meta-size)] text-(--ui-text-tertiary)"
                  data-slot="project-agents"
                >
                  {[choice.agents, choice.twin && ownMark(choice.twin, locale)].filter(Boolean).join(' · ')}
                </span>
              )}
            </span>
            {choice.settled && <span className="text-(--ui-text-tertiary)">{settleCopy.settled}</span>}
          </DropdownMenuRadioItem>
        ))}
        {found.length === 0 && (
          <p
            className="wrap-anywhere p-2.5 text-[length:var(--portal-type-meta-size)] text-(--ui-text-tertiary)"
            role="status"
          >
            {copy.noProjectMatches(typed)}
          </p>
        )}
      </DropdownMenuRadioGroup>
    </>
  )
}
