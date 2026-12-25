import { useStore } from '@nanostores/react'
import { type ReactNode, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { Tip } from '@/components/ui/tooltip'
import type { SessionInfo } from '@/hermes'
import { useI18n } from '@/i18n'
import { Check } from '@/lib/icons'
import { $inboxProject } from '@/store/chat-inbox'
import { notifyError } from '@/store/notifications'
import type { PortalProject } from '@/store/portal-projects'
import { chatsSettledWithProject } from '@/store/project-settled'
import { $settlingOwners, listEverySettledSession, settlesFor } from '@/store/session-settled'

import { drawableProjectIcon } from '../projects/project-appearance'

import { useInboxCopy } from './inbox-copy'
import { listedProjectKey } from './project-choices'
import { reopenProject, settleProject } from './settle-actions'
import { useSettleCopy } from './settle-copy'
import {
  filedIn,
  resolveRowProjects,
  type RowProject,
  rowProjectKey,
  type useShownProjects
} from './use-inbox-projects'
import type { InboxSidebarLists } from './use-inbox-sidebar'

interface InboxProjectHeaderProps {
  /** Absent until there is something to count. */
  count?: number
  onClear: () => void
  /** Bring a settled project back with its batch; given instead of the settle action while it is settled. */
  onReopen?: () => Promise<unknown>
  /** Absent where the project's gateway cannot settle. */
  onSettle?: () => Promise<unknown>
  project: PortalProject
}

/** Says the list is one project's, and carries that project's own actions. */
function InboxProjectHeader({ count, onClear, onReopen, onSettle, project }: InboxProjectHeaderProps) {
  const { t } = useI18n()
  const copy = useInboxCopy()
  const settleCopy = useSettleCopy()
  const [busy, setBusy] = useState(false)

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true)

    try {
      await action()
    } catch (error) {
      notifyError(error, t.errors.genericFailure)
    } finally {
      setBusy(false)
    }
  }

  const action = (label: string, onClick: () => void, icon: ReactNode) => (
    <Tip label={label}>
      <Button
        aria-label={`${label}: ${project.name}`}
        className="portal-project-action-btn"
        disabled={busy}
        onClick={onClick}
        size="icon-xs"
        variant="ghost"
      >
        {icon}
      </Button>
    </Tip>
  )

  return (
    <section aria-label={project.name} className="portal-inbox-project-header" data-slot="inbox-project-header">
      <Codicon
        aria-hidden
        className="portal-project-icon"
        name={drawableProjectIcon(project.icon) ?? 'folder'}
        size="0.875rem"
        style={project.color ? { color: project.color } : undefined}
      />
      <span className="portal-project-name">{project.name}</span>
      {count !== undefined && <span className="portal-project-count">{count}</span>}
      {onReopen &&
        action(settleCopy.reopen, () => void run(onReopen), <Codicon aria-hidden name="discard" size="0.875rem" />)}
      {onSettle && action(settleCopy.settleProject, () => void run(onSettle), <Check aria-hidden />)}
      <Tip label={copy.allChats}>
        <Button
          aria-label={copy.allChats}
          className="portal-project-action-btn"
          onClick={onClear}
          size="icon-xs"
          variant="ghost"
        >
          <Codicon aria-hidden name="close" size="0.875rem" />
        </Button>
      </Tip>
    </section>
  )
}

interface InboxScopeHeaderProps {
  agents: InboxSidebarLists['agents']
  /** The project's chats on screen. */
  loaded: readonly SessionInfo[]
  onClear: () => void
  /** The project each chat on screen is filed in. */
  projects: ReadonlyMap<string, RowProject>
  /** The project's settled chats on the shelf: all a settled one has to count. */
  settledCount: number
  /** The projects that are settled, each agent's copy by itself. */
  settledProjects: ReadonlySet<string>
  shown: NonNullable<ReturnType<typeof useShownProjects>>
  /** No chat of the project is here until its first page is in, and so no count of them either. */
  waiting: boolean
}

/** Says which project the list is narrowed to. Its actions act for every agent that has it. */
export function InboxScopeHeader(props: InboxScopeHeaderProps) {
  const { agents, loaded, onClear, projects, settledProjects, shown } = props
  const { t } = useI18n()
  const settleCopy = useSettleCopy()
  const settlingOwners = useStore($settlingOwners)
  const { copies } = shown
  const isSettled = (copy: RowProject) => settledProjects.has(rowProjectKey(copy))
  const allSettled = copies.every(isSettled)
  const listed = loaded.filter(row => !row.provisional).length || (allSettled ? props.settledCount : 0)

  // A gateway older than settling can settle neither the project nor its chats.
  const canSettle = copies.every(({ owner }) =>
    settlesFor(settlingOwners, { connection_id: owner.connectionId ?? undefined, profile: owner.profile })
  )

  // Settled, the project has nothing left in the list: go back to all chats, as it would by itself. Another one
  // chosen meanwhile stays.
  const settle = async () => {
    const chosen = $inboxProject.get()
    const settled = await settleProject(
      copies.map(copy => ({ ...copy, loaded: filedIn(copy, loaded, projects), settled: isSettled(copy) })),
      settleCopy,
      error => notifyError(error, t.errors.genericFailure)
    )

    if (settled && $inboxProject.get() === chosen) {
      onClear()
    }
  }

  // The shelf may not have read every chat of the batch, so the backend names them.
  const reopen = async () => {
    const everySettled = await listEverySettledSession()
    const theirs = resolveRowProjects(everySettled, agents.agents, agents.owner)
    const batch = copies.flatMap(copy => chatsSettledWithProject(copy.project, filedIn(copy, everySettled, theirs)))

    await reopenProject(copies, batch, settleCopy)
  }

  return (
    <InboxProjectHeader
      count={props.waiting ? undefined : Math.max(shown.total, listed)}
      // One project's action under way does not hold up the next one's.
      key={listedProjectKey(copies[0])}
      onClear={onClear}
      onReopen={allSettled ? reopen : undefined}
      onSettle={allSettled || !canSettle ? undefined : settle}
      project={copies[0].project}
    />
  )
}
