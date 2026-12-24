import { type ReactNode, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { Tip } from '@/components/ui/tooltip'
import type { SessionInfo } from '@/hermes'
import { useI18n } from '@/i18n'
import { Check } from '@/lib/icons'
import type { AgentSidebarOwner } from '@/store/agent-sidebar-preferences'
import { notifyError } from '@/store/notifications'
import type { PortalProject } from '@/store/portal-projects'
import { chatsSettledWithProject } from '@/store/project-settled'
import { listEverySettledSession } from '@/store/session-settled'

import { usePortalSettleCopy } from '../portal/portal-settle-copy'
import { reopenProject, settleProject } from '../portal/settle-actions'
import { drawableProjectIcon } from '../projects/project-appearance'
import { sessionRowKey } from '../simplified-session-identity'
import type { useAgentSidebar } from '../use-agent-sidebar'

import { useInboxCopy } from './inbox-copy'
import { resolveRowProjects, type RowProject, rowProjectKey, type useShownProjects } from './use-inbox-projects'

interface InboxProjectHeaderProps {
  count: string
  /** The project's chats on screen; the rest are read when it is settled. */
  loaded: readonly SessionInfo[]
  onClear: () => void
  /** Bring a settled project back with its batch; given instead of the settle action while it is settled. */
  onReopen?: () => Promise<void>
  owner: AgentSidebarOwner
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
function InboxProjectHeader({ count, loaded, onClear, onReopen, owner, project }: InboxProjectHeaderProps) {
  const { t } = useI18n()
  const settleCopy = usePortalSettleCopy()
  const [busy, setBusy] = useState(false)
  const onError = (error: unknown) => notifyError(error, t.errors.genericFailure)

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true)

    try {
      await action()
    } catch (error) {
      onError(error)
    } finally {
      setBusy(false)
    }
  }

  // Settled, the project has nothing left in the list: go back to all chats, as it would by itself.
  const settle = async () => (await settleProject(owner, project, loaded, settleCopy, onError)) && onClear()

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
      {onReopen
        ? action(settleCopy.reopen, () => void run(onReopen), <Codicon aria-hidden name="discard" size="0.875rem" />)
        : action(settleCopy.settleProject, () => void run(settle), <Check aria-hidden />)}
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

interface InboxScopeHeaderProps {
  agents: ReturnType<typeof useAgentSidebar>['agents']
  /** The scope's chats on screen. */
  loaded: readonly SessionInfo[]
  onClear: () => void
  /** The one project shown, when it is one: it names itself and carries its actions. */
  only: RowProject | null
  onlySettled: boolean
  /** The scope's settled chats on the shelf: all a settled project has to count. */
  settledCount: number
  shown: NonNullable<ReturnType<typeof useShownProjects>>
}

/** Says which projects the list is narrowed to. */
export function InboxScopeHeader(props: InboxScopeHeaderProps) {
  const { agents, loaded, onClear, only, onlySettled, shown } = props
  const settleCopy = usePortalSettleCopy()
  const listed = loaded.filter(row => !row.provisional).length || (onlySettled ? props.settledCount : 0)
  const count = `${shown.total ? Math.max(shown.total, listed) : listed}`

  if (!only) {
    return <InboxProjectsHeader count={count} names={shown.items.map(item => item.project.name)} onClear={onClear} />
  }

  // The shelf may not have read every chat of the batch, so the backend names them.
  const reopen = async () => {
    const everySettled = await listEverySettledSession()
    const theirs = resolveRowProjects(everySettled, agents.agents, agents.owner)

    const sessions = everySettled.filter(row => {
      const found = theirs.get(sessionRowKey(row))

      return found && rowProjectKey(found) === rowProjectKey(only)
    })

    await reopenProject(only.owner, only.project, chatsSettledWithProject({ ...only, sessions }), settleCopy)
  }

  return (
    <InboxProjectHeader
      count={count}
      loaded={loaded}
      onClear={onClear}
      onReopen={onlySettled ? reopen : undefined}
      owner={only.owner}
      project={only.project}
    />
  )
}
