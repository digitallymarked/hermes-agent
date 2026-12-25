import { useStore } from '@nanostores/react'
import type { ComponentProps, RefObject } from 'react'

import { RowButton } from '@/components/ui/row-button'
import type { SessionInfo } from '@/hermes'
import { $portalPinnedSectionOpen } from '@/store/agent-sidebar-preferences'
import { setPinnedSessionOrder } from '@/store/layout'
import { sessionPinId } from '@/store/session'
import { $sidebarSnapshotRefreshing } from '@/store/sidebar-snapshot'

import { FocusedSessionList } from '../focused-session-list'
import { orderingActivity } from '../portal/agent-chat-order'
import { PortalSectionHeader } from '../portal/portal-section-header'
import { effectivePortalOrdering } from '../portal/portal-session-filter'
import { PortalSidebarListStates } from '../portal/portal-sidebar'

import { useInboxCopy } from './inbox-copy'
import type { InboxSections } from './inbox-model'
import type { InboxSidebarLists } from './use-inbox-sidebar'

type RowListProps = Omit<ComponentProps<typeof FocusedSessionList>, 'sessions'>

export interface InboxPager {
  hasMore: boolean
  load: () => unknown
  loading: boolean
}

interface InboxListProps {
  /** There is nothing to list, which is known. */
  empty: boolean
  /** The chats of the project shown could not all be read. */
  failed: boolean
  inbox: InboxSections
  list: RowListProps
  listRef: RefObject<HTMLDivElement | null>
  more: InboxPager
  onRetry: () => void
  pinsOpen: boolean
  searching: boolean
  /** A further page of search hits is being read. */
  searchLoading: boolean
  sidebar: InboxSidebarLists
  /** Every chat in scope, in order: what a search lists. */
  visible: SessionInfo[]
  /** The project shown has no chat here until its first page is in. */
  waiting: boolean
}

/** The scrolling part of the inbox: a search's hits or the sections, then paging and the list's states. */
export function InboxList(props: InboxListProps) {
  const { empty, list, more, searching, sidebar } = props
  const { all, rows, search, showArchived, t } = sidebar
  const snapshotRefreshing = useStore($sidebarSnapshotRefreshing)

  return (
    // Focusable by script alone: where the focus goes when a bulk action leaves no chat to take it.
    <div aria-busy={snapshotRefreshing || undefined} className="portal-inbox-scroll" ref={props.listRef} tabIndex={-1}>
      {searching ? (
        <>
          {/* Beside the list, not in it: a list without a chat row is hidden (portal-sidebar.css). */}
          {empty && (
            <p className="portal-sidebar-empty" role="status">
              {t.sidebar.noMatch(sidebar.query)}
            </p>
          )}
          <div className="portal-agent-sessions" data-slot="inbox-list">
            <FocusedSessionList {...list} sessions={props.visible} />
          </div>
        </>
      ) : (
        <InboxActiveSections {...props} />
      )}
      {more.hasMore && (
        <RowButton
          aria-busy={more.loading || undefined}
          className="portal-session-more"
          data-load-more=""
          disabled={more.loading}
          onClick={() => void more.load()}
        >
          {more.loading ? t.sidebar.loading : t.sidebar.loadMore}
        </RowButton>
      )}
      <PortalSidebarListStates
        empty={!searching && empty}
        error={Boolean(sidebar.error) || props.failed}
        filtering={sidebar.filtering}
        onRetry={props.onRetry}
        pendingSearch={searching && (search.pending || props.searchLoading)}
        showSkeletons={props.waiting || (sidebar.loading && rows.length === 0 && (showArchived || all.length === 0))}
      />
    </div>
  )
}

function InboxActiveSections({ inbox, list, pinsOpen, sidebar }: InboxListProps) {
  const { ordering, t } = sidebar
  const copy = useInboxCopy()
  // Days head a list in order of recency alone: under another sort key a day would repeat down the list.
  const byRecency = effectivePortalOrdering(ordering) === 'updated'
  // An unsent draft leads the list whenever it was started, so it is today's.
  const activeDay = (row: SessionInfo) => (row.provisional ? Infinity : orderingActivity(row, sidebar.turnActivity))
  const reorderPins =
    ordering === 'updated' || ordering === 'manual'
      ? (next: SessionInfo[]) => setPinnedSessionOrder(next.map(row => sessionPinId(row)))
      : undefined

  return (
    <>
      {inbox.pinned.length > 0 && (
        <section
          aria-label={t.sidebar.pinned}
          className="portal-section portal-agent-sessions"
          data-session-pin-drop=""
        >
          <PortalSectionHeader
            label={t.sidebar.pinned}
            onToggle={() => $portalPinnedSectionOpen.set(!pinsOpen)}
            open={pinsOpen}
          />
          {pinsOpen && (
            <FocusedSessionList
              {...list}
              agentDetails={false}
              onReorder={reorderPins}
              onResumeSession={sidebar.resumePinned}
              sessions={inbox.pinned}
              showAgent
            />
          )}
        </section>
      )}
      {inbox.needsYou.length > 0 && (
        <section aria-label={t.sidebar.filter.needsInput} className="portal-agent-sessions">
          <PortalSectionHeader label={t.sidebar.filter.needsInput} />
          <FocusedSessionList {...list} sessions={inbox.needsYou} />
        </section>
      )}
      {inbox.finished.length > 0 && (
        <section aria-label={copy.finished} className="portal-agent-sessions">
          <PortalSectionHeader label={copy.finished} />
          <FocusedSessionList {...list} sessions={inbox.finished} />
        </section>
      )}
      <div className="portal-agent-sessions" data-slot="inbox-list">
        <FocusedSessionList {...list} dayOf={byRecency ? activeDay : undefined} sessions={inbox.rest} />
      </div>
    </>
  )
}
