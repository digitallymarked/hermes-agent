import { useStore } from '@nanostores/react'
import { type ComponentProps, type ReactNode, useState } from 'react'

import { RowButton } from '@/components/ui/row-button'
import type { SessionInfo } from '@/hermes'
import { useI18n } from '@/i18n'
import { ChevronDown } from '@/lib/icons'
import { $settledShelfOpen, $workingDockOpen } from '@/store/inbox-view'
import { setPinnedSessionOrder } from '@/store/layout'
import { sessionPinId } from '@/store/session'
import { $settledHasMore, loadMoreSettledSessions } from '@/store/session-settled'

import { FocusedSessionList } from '../focused-session-list'
import type { useAgentSidebar } from '../use-agent-sidebar'

import { useInboxCopy } from './inbox-copy'
import type { InboxView } from './use-inbox-view'

type AgentSidebar = ReturnType<typeof useAgentSidebar>
export type ListProps = Omit<ComponentProps<typeof FocusedSessionList>, 'sessions'>

interface SectionProps {
  list: ListProps
  sessions: SessionInfo[]
}

interface DockHeaderProps {
  count: number
  label: string
  onToggle: () => void
  open: boolean
}

interface DockProps extends DockHeaderProps {
  children: ReactNode
  name: 'settled' | 'working'
}

export const InboxDockHeader = ({ count, label, onToggle, open }: DockHeaderProps) => (
  <RowButton aria-expanded={open} className="portal-inbox-dock-header" onClick={onToggle}>
    <span>{label}</span> <span className="portal-inbox-dock-count">{count}</span>
    <ChevronDown aria-hidden className="portal-inbox-dock-chevron" />
  </RowButton>
)

/** A counted section under the list. Its chevron points into the page while it is closed, and down once it is open. */
function InboxDock({ children, count, label, name, onToggle, open }: DockProps) {
  return (
    <section aria-label={label} className="portal-inbox-dock" data-dock={name}>
      <InboxDockHeader count={count} label={label} onToggle={onToggle} open={open} />
      {open && <div className="portal-inbox-dock-list">{children}</div>}
    </section>
  )
}

/** Pins, in the order the user gave them, whatever they do. */
function PinnedChats({ list, sessions, sidebar }: SectionProps & { sidebar: AgentSidebar }) {
  const { ordering, t } = sidebar
  const reorder = (next: SessionInfo[]) => setPinnedSessionOrder(next.map(row => sessionPinId(row)))

  if (sessions.length === 0) {
    return null
  }

  return (
    <div aria-label={t.sidebar.pinned} className="portal-agent-sessions" data-session-pin-drop="" role="group">
      <FocusedSessionList
        {...list}
        agentDetails={false}
        onReorder={ordering === 'updated' || ordering === 'manual' ? reorder : undefined}
        onResumeSession={sidebar.resumePinned}
        sessions={sessions}
        showAgent
      />
    </div>
  )
}

/** The chats over the docks: a search's hits, or pins and then the rest, with nothing between them. */
export function InboxChats({ list, sidebar, view }: { list: ListProps; sidebar: AgentSidebar; view: InboxView }) {
  const { searching, sections, visible } = view

  return (
    <>
      {!searching && <PinnedChats list={list} sessions={view.pinned} sidebar={sidebar} />}
      <div className="portal-agent-sessions" data-slot="inbox-list">
        <FocusedSessionList {...list} sessions={searching ? visible : sections.chats} />
      </div>
    </>
  )
}

export function WorkingDock({ list, sessions }: SectionProps) {
  const { t } = useI18n()
  const open = useStore($workingDockOpen)

  if (sessions.length === 0) {
    return null
  }

  return (
    <InboxDock
      count={sessions.length}
      label={t.sidebar.filter.working}
      name="working"
      onToggle={() => $workingDockOpen.set(!open)}
      open={open}
    >
      <FocusedSessionList {...list} sessions={sessions} />
    </InboxDock>
  )
}

export function LoadMoreRow({ loading, onLoad }: { loading: boolean; onLoad: () => void }) {
  const { t } = useI18n()

  return (
    <RowButton
      aria-busy={loading || undefined}
      className="portal-session-more"
      data-load-more=""
      disabled={loading}
      onClick={onLoad}
    >
      {loading ? t.sidebar.loading : t.sidebar.loadMore}
    </RowButton>
  )
}

export function SettledDrawer({ list, sessions }: SectionProps) {
  const copy = useInboxCopy()
  const open = useStore($settledShelfOpen)
  const hasMore = useStore($settledHasMore)
  const [loading, setLoading] = useState(false)

  const loadMore = () => {
    setLoading(true)
    void loadMoreSettledSessions().finally(() => setLoading(false))
  }

  if (sessions.length === 0 && !hasMore) {
    return null
  }

  return (
    <InboxDock
      count={sessions.length}
      label={copy.settled}
      name="settled"
      onToggle={() => $settledShelfOpen.set(!open)}
      open={open}
    >
      <FocusedSessionList {...list} sessions={sessions} />
      {hasMore && <LoadMoreRow loading={loading} onLoad={loadMore} />}
    </InboxDock>
  )
}
