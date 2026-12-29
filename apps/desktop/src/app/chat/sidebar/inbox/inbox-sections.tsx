import { useStore } from '@nanostores/react'
import { type ComponentProps, useState } from 'react'

import { RowButton } from '@/components/ui/row-button'
import type { SessionInfo } from '@/hermes'
import { useI18n } from '@/i18n'
import { $portalPinnedSectionOpen } from '@/store/agent-sidebar-preferences'
import { $settledShelfOpen } from '@/store/inbox-view'
import { setPinnedSessionOrder } from '@/store/layout'
import { sessionPinId } from '@/store/session'
import { $settledHasMore, loadMoreSettledSessions } from '@/store/session-settled'

import { FocusedSessionList } from '../focused-session-list'
import { PortalSectionHeader } from '../portal/portal-section-header'
import type { useAgentSidebar } from '../use-agent-sidebar'

import { useInboxCopy } from './inbox-copy'
import type { InboxView } from './use-inbox-view'

type AgentSidebar = ReturnType<typeof useAgentSidebar>
export type ListProps = Omit<ComponentProps<typeof FocusedSessionList>, 'sessions'>

interface SectionProps {
  list: ListProps
  sessions: SessionInfo[]
}

export function InboxSectionList({ label, list, sessions }: SectionProps & { label: string }) {
  return (
    sessions.length > 0 && (
      <section aria-label={label} className="portal-agent-sessions">
        <PortalSectionHeader label={label} />
        <FocusedSessionList {...list} sessions={sessions} />
      </section>
    )
  )
}

function PinnedSection({ list, sessions, sidebar }: SectionProps & { sidebar: AgentSidebar }) {
  const { ordering, t } = sidebar
  const open = useStore($portalPinnedSectionOpen)
  const reorder = (next: SessionInfo[]) => setPinnedSessionOrder(next.map(row => sessionPinId(row)))

  if (sessions.length === 0) {
    return null
  }

  return (
    <section aria-label={t.sidebar.pinned} className="portal-agent-sessions" data-session-pin-drop="">
      <PortalSectionHeader
        label={t.sidebar.pinned}
        onToggle={() => $portalPinnedSectionOpen.set(!open)}
        open={open}
      />
      {open && (
        <FocusedSessionList
          {...list}
          agentDetails={false}
          onReorder={ordering === 'updated' || ordering === 'manual' ? reorder : undefined}
          onResumeSession={sidebar.resumePinned}
          sessions={sessions}
          showAgent
        />
      )}
    </section>
  )
}

/** The chats over the docks: a search's hits, or pins, what waits for the user, what has finished unread and the rest. */
export function InboxChats({ list, sidebar, view }: { list: ListProps; sidebar: AgentSidebar; view: InboxView }) {
  const copy = useInboxCopy()
  const { searching, sections, visible } = view

  return (
    <>
      {!searching && (
        <>
          <PinnedSection list={list} sessions={view.pinned} sidebar={sidebar} />
          <InboxSectionList label={sidebar.t.sidebar.filter.needsInput} list={list} sessions={sections.needsInput} />
          <InboxSectionList label={copy.finished} list={list} sessions={sections.finished} />
        </>
      )}
      <div className="portal-agent-sessions" data-slot="inbox-list">
        <FocusedSessionList {...list} sessions={searching ? visible : sections.rest} />
      </div>
    </>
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
    <section aria-label={copy.settled} className="portal-inbox-dock" data-slot="settled-shelf">
      <PortalSectionHeader
        count={sessions.length}
        label={copy.settled}
        onToggle={() => $settledShelfOpen.set(!open)}
        open={open}
      />
      {open && (
        <div className="portal-agent-sessions">
          <FocusedSessionList {...list} sessions={sessions} />
          {hasMore && <LoadMoreRow loading={loading} onLoad={loadMore} />}
        </div>
      )}
    </section>
  )
}
