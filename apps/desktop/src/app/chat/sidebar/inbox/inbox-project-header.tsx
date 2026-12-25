import { useStore } from '@nanostores/react'
import { type ReactNode, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { Tip } from '@/components/ui/tooltip'
import type { SessionInfo } from '@/hermes'
import { useI18n } from '@/i18n'
import { Check } from '@/lib/icons'
import { notifyError } from '@/store/notifications'
import type { PortalProject } from '@/store/portal-projects'
import { chatsSettledWithProject } from '@/store/project-settled'
import { $settlingOwners, listEverySettledSession, settlesFor } from '@/store/session-settled'

import { usePortalSettleCopy } from '../portal/portal-settle-copy'
import { reopenProject, settleProject } from '../portal/settle-actions'
import { drawableProjectIcon } from '../projects/project-appearance'
import { sessionRowKey } from '../simplified-session-identity'
import type { useAgentSidebar } from '../use-agent-sidebar'

import { useInboxCopy } from './inbox-copy'
import { resolveRowProjects, type RowProject, rowProjectKey, type useShownProjects } from './use-inbox-projects'

interface InboxProjectHeaderProps {
  count: string
  onClear: () => void
  /** Bring a settled project back with its batch; given instead of the settle action while it is settled. */
  onReopen?: () => Promise<unknown>
  /** Absent where the project's gateway cannot settle. */
  onSettle?: () => Promise<unknown>
  project: PortalProject
}

function ClearScope({ onClear }: { onClear: () => void }) {
  const copy = useInboxCopy()

  return (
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
  )
}

/** Says the list is one project's, and carries that project's own actions. */
function InboxProjectHeader({ count, onClear, onReopen, onSettle, project }: InboxProjectHeaderProps) {
  const { t } = useI18n()
  const settleCopy = usePortalSettleCopy()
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
      <span className="portal-project-count">{count}</span>
      {onReopen &&
        action(settleCopy.reopen, () => void run(onReopen), <Codicon aria-hidden name="discard" size="0.875rem" />)}
      {onSettle && action(settleCopy.settleProject, () => void run(onSettle), <Check aria-hidden />)}
      <ClearScope onClear={onClear} />
    </section>
  )
}

/** Says the list is several projects'. It settles none of them: which one would be a guess. */
function InboxProjectsHeader({ count, names, onClear }: { count: string; names: string[]; onClear: () => void }) {
  const label = names.join(', ')

  return (
    <section aria-label={label} className="portal-inbox-project-header" data-slot="inbox-project-header">
      <Codicon aria-hidden className="portal-project-icon" name="folder" size="0.875rem" />
      <Tip label={label}>
        <span className="portal-project-name">{label}</span>
      </Tip>
      <span className="portal-project-count">{count}</span>
      <ClearScope onClear={onClear} />
    </section>
  )
}

/** The chats among `rows` that are filed in this agent's copy of a project. */
const filedIn = (copy: RowProject, rows: readonly SessionInfo[], projects: ReadonlyMap<string, RowProject>) =>
  rows.filter(row => {
    const found = projects.get(sessionRowKey(row))

    return found !== undefined && rowProjectKey(found) === rowProjectKey(copy)
  })

interface InboxScopeHeaderProps {
  agents: ReturnType<typeof useAgentSidebar>['agents']
  /** The scope's chats on screen. */
  loaded: readonly SessionInfo[]
  onClear: () => void
  /** The one project shown, when it is one, as each agent that has it lists it: it names itself and carries
   *  its actions, which act for every one of those agents. */
  only: readonly RowProject[] | null
  /** The project each chat on screen is filed in. */
  projects: ReadonlyMap<string, RowProject>
  /** The scope's settled chats on the shelf: all a settled project has to count. */
  settledCount: number
  /** The projects that are settled, each agent's copy by itself. */
  settledProjects: ReadonlySet<string>
  shown: NonNullable<ReturnType<typeof useShownProjects>>
}

/** Says which projects the list is narrowed to. */
export function InboxScopeHeader(props: InboxScopeHeaderProps) {
  const { agents, loaded, onClear, only, projects, settledProjects, shown } = props
  const { t } = useI18n()
  const settleCopy = usePortalSettleCopy()
  const settlingOwners = useStore($settlingOwners)
  const isSettled = (copy: RowProject) => settledProjects.has(rowProjectKey(copy))
  const onlySettled = Boolean(only?.every(isSettled))
  const listed = loaded.filter(row => !row.provisional).length || (onlySettled ? props.settledCount : 0)
  const count = `${shown.total ? Math.max(shown.total, listed) : listed}`

  if (!only) {
    return (
      <InboxProjectsHeader count={count} names={shown.projects.map(([copy]) => copy.project.name)} onClear={onClear} />
    )
  }

  // A gateway older than settling can settle neither the project nor its chats.
  const canSettle = only.every(({ owner }) =>
    settlesFor(settlingOwners, { connection_id: owner.connectionId ?? undefined, profile: owner.profile })
  )

  // Settled, the project has nothing left in the list: go back to all chats, as it would by itself.
  const settle = async () =>
    (await settleProject(
      only.map(copy => ({ ...copy, loaded: filedIn(copy, loaded, projects), settled: isSettled(copy) })),
      settleCopy,
      error => notifyError(error, t.errors.genericFailure)
    )) && onClear()

  // The shelf may not have read every chat of the batch, so the backend names them.
  const reopen = async () => {
    const everySettled = await listEverySettledSession()
    const theirs = resolveRowProjects(everySettled, agents.agents, agents.owner)
    const batch = only.flatMap(copy =>
      chatsSettledWithProject({ ...copy, sessions: filedIn(copy, everySettled, theirs) })
    )

    await reopenProject(only, batch, settleCopy)
  }

  return (
    <InboxProjectHeader
      count={count}
      onClear={onClear}
      onReopen={onlySettled ? reopen : undefined}
      onSettle={onlySettled || !canSettle ? undefined : settle}
      project={only[0].project}
    />
  )
}
