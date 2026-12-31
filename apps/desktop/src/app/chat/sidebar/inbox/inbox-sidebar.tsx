import '../portal/portal-sidebar.css'
import '../portal/portal-sidebar-indicators.css'
import './inbox-sidebar.css'

import { useStore } from '@nanostores/react'
import { type ComponentProps, type KeyboardEvent, useEffect, useRef } from 'react'

import { Sidebar, SidebarContent } from '@/components/ui/sidebar'
import { $activeConnectionId } from '@/store/connections'
import { $activeGatewayProfile, $newChatProfile } from '@/store/profile'
import { refreshProjectTree } from '@/store/projects'
import { $gatewayState } from '@/store/session'
import { loadSettledSessions } from '@/store/session-settled'

import type { ChatSidebar } from '../index'
import { CreateAccountCard } from '../portal/create-account-card'
import { PortalBotAgentDialogs } from '../portal/portal-bot-agent-items'
import { PortalCreateProjectDialog } from '../portal/portal-create-project-dialog'
import { PortalActiveFilterBar } from '../portal/portal-filter-menu'
import { PortalGroupChats } from '../portal/portal-group-chats'
import { BotModeGroupChats, PortalSidebarListStates } from '../portal/portal-sidebar'
import { PortalSidebarHead, PortalSidebarSearchField, usePortalSidebarSearch } from '../portal/portal-sidebar-head'
import { PortalSidebarLiveRegion } from '../portal/portal-sidebar-live-region'
import { PortalSubagentPopoverHost } from '../portal/portal-subagent-popover'
import { UsageStatsCard } from '../portal/usage-stats-card'
import { usePendingProjectNewChat } from '../portal/use-pending-project-new-chat'
import { useSyncPortalBackendProjects } from '../portal/use-sync-portal-backend-projects'
import { ProjectDialog } from '../project-dialog'
import { WorktreeDialog } from '../projects/worktree-dialog'
import { moveRowFocus } from '../row-focus'
import { SidebarStorageCorruptNotice } from '../section-states'
import { SessionRowExtrasContext } from '../session-row-extras'
import { useBotModeLoaded } from '../simplified-bot-chat-row'
import { SimplifiedNewSession } from '../simplified-new-session'
import { useAgentSidebar } from '../use-agent-sidebar'
import { useSidebarMessagingViewMetric } from '../use-sidebar-messaging'

import { InboxProjectFilterContext } from './inbox-project-filter'
import { InboxChats, InboxSectionList, type ListProps, LoadMoreRow, SettledDrawer } from './inbox-sections'
import { InboxToolbar } from './inbox-toolbar'
import { RunningDock } from './running-dock'
import { useInboxActions } from './use-inbox-actions'
import { type InboxView, useInboxView } from './use-inbox-view'
import { useSettledShelf } from './use-settled-shelf'

const PROJECT_READ_DELAY_MS = 1_200

type SidebarProps = ComponentProps<typeof ChatSidebar>
type AgentSidebar = ReturnType<typeof useAgentSidebar>

/** The reads the sidebar by agent makes for its projects. */
function useProjectReads({ agents }: AgentSidebar): void {
  const gatewayState = useStore($gatewayState)
  const connection = useStore($activeConnectionId)
  const profile = useStore($activeGatewayProfile)

  useSyncPortalBackendProjects(gatewayState, agents.agents, agents.sessionsByAgent, connection, profile)

  useEffect(() => {
    if (gatewayState === 'open') {
      const timer = window.setTimeout(() => void refreshProjectTree(), PROJECT_READ_DELAY_MS)

      return () => window.clearTimeout(timer)
    }
  }, [connection, gatewayState, profile])
}

interface ListEndProps {
  onRefresh: () => void
  sidebar: AgentSidebar
  view: InboxView
}

/** What ends the list: group chats, the way to more, and what it says while it loads, is empty or failed. */
function InboxListEnd({ onRefresh, sidebar, view }: ListEndProps) {
  const { agents, query, search } = sidebar
  const { chosen, pages, searching, sections } = view
  const botModeLoaded = useBotModeLoaded()
  const loading = sidebar.loading || Boolean(pages?.loading)
  const settledOnly = [view.visible, view.pinned, sections.working, sections.needsInput].every(chats => chats.length === 0)
  const empty = settledOnly && !loading && !search.pending && !search.failed
  const hasMore = !searching && (pages?.hasMore ?? agents.agents.some(sidebar.agentHasMore))

  return (
    <>
      {searching && empty && (
        <p className="portal-sidebar-empty" role="status">
          {sidebar.t.sidebar.noMatch(query)}
        </p>
      )}
      {botModeLoaded && !chosen && (
        <BotModeGroupChats query={query}>
          {groups => (groups.rooms.length + groups.names.length > 0 ? <PortalGroupChats matches={groups} /> : null)}
        </BotModeGroupChats>
      )}
      {hasMore && (
        <LoadMoreRow
          loading={loading || sidebar.loadingMore}
          onLoad={() => void (pages ? pages.loadMore() : sidebar.loadMore())}
        />
      )}
      <PortalSidebarListStates
        empty={!searching && empty && !hasMore}
        error={Boolean(sidebar.error) || Boolean(pages?.failed)}
        filtering={sidebar.filtering}
        onRetry={() => {
          pages?.retry()
          onRefresh()
        }}
        pendingSearch={searching && search.pending}
        showSkeletons={loading && view.rows.length === 0}
      />
    </>
  )
}

/** Under the list, always in reach: the chats at work, what runs in the background, and the folded drawer of settled
 *  chats. */
function InboxDocks({ list, sidebar, view }: { list: ListProps; sidebar: AgentSidebar; view: InboxView }) {
  const { settled, working } = view.sections

  if (view.searching) {
    return null
  }

  return (
    <>
      {working.length > 0 && (
        <div className="portal-inbox-dock">
          <InboxSectionList label={sidebar.t.sidebar.filter.working} list={list} sessions={working} />
        </div>
      )}
      <RunningDock onOpenChat={list.onResumeSession} rows={view.rows} />
      {!sidebar.showArchived && <SettledDrawer list={list} sessions={settled} />}
    </>
  )
}

/** One list of chats across every project and agent: pins, what waits for the user, what has finished unread, then the
 *  rest; running chats and the folded Settled drawer dock under it. Everything else is the sidebar by agent's. */
export function InboxSidebar(props: SidebarProps) {
  const sidebar = useAgentSidebar(props)
  const { all, query, search, setQuery, t } = sidebar
  const botModeLoaded = useBotModeLoaded()
  const searchBox = usePortalSidebarSearch(setQuery)
  const listRef = useRef<HTMLDivElement>(null)

  useSettledShelf()
  useSidebarMessagingViewMetric()
  useProjectReads(sidebar)
  usePendingProjectNewChat(sidebar)

  const refresh = () => {
    void loadSettledSessions()
    void props.onRetrySessions()
  }

  const view = useInboxView(sidebar)
  const { actOnPicks, busy, extrasOf, selection } = useInboxActions(sidebar, view, listRef, refresh)
  const projectFilter = { choices: view.choices, chosen: view.chosen, onChoose: view.setProjectKey }
  const list = { ...sidebar.shared, ambiguousIds: view.ambiguousIds, searching: view.searching }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && selection.picking && !event.defaultPrevented) {
      event.preventDefault()
      event.stopPropagation()
      selection.clear()
    } else {
      moveRowFocus(event)
    }
  }

  const onFallback = () => {
    $newChatProfile.set(null)
    props.onNavigate({
      action: 'new-session',
      icon: () => null,
      id: 'new-session',
      keybindActionId: 'session.new',
      label: t.sidebar.nav['new-session']
    })
  }

  return (
    <Sidebar
      className="portal-sidebar portal-inbox"
      collapsible="none"
      data-picking={selection.picking ? '' : undefined}
      data-tour="sessions-sidebar"
    >
      <SessionRowExtrasContext value={extrasOf}>
        <InboxProjectFilterContext value={projectFilter}>
          <SidebarContent className="portal-sidebar-content" onKeyDown={onKeyDown}>
            <PortalSidebarHead search={searchBox} />
            {searchBox.open && (
              <PortalSidebarSearchField onChange={setQuery} pending={search.pending} query={query} search={searchBox} />
            )}
            <SimplifiedNewSession
              hidden={searchBox.open}
              onFallback={onFallback}
              onSplit={props.onNewSessionSplit}
              sessions={all}
            />
            <SidebarStorageCorruptNotice />
            <PortalActiveFilterBar />
            {search.failed && (
              <p className="text-[length:var(--portal-type-meta-size)] text-destructive" role="alert">
                {t.errors.genericFailure}
              </p>
            )}
            <div className="portal-inbox-scroll" ref={listRef} tabIndex={-1}>
              <InboxChats list={list} sidebar={sidebar} view={view} />
              <InboxListEnd onRefresh={refresh} sidebar={sidebar} view={view} />
            </div>
            <InboxToolbar
              busy={busy}
              count={selection.chats.length}
              kind={selection.kind}
              onAct={() => void actOnPicks()}
              onClear={selection.clear}
            />
            <InboxDocks list={list} sidebar={sidebar} view={view} />
          </SidebarContent>
        </InboxProjectFilterContext>
      </SessionRowExtrasContext>
      <ProjectDialog />
      <PortalCreateProjectDialog />
      {botModeLoaded && <PortalBotAgentDialogs />}
      <WorktreeDialog />
      <CreateAccountCard />
      <UsageStatsCard />
      <PortalSidebarLiveRegion sessions={all} />
      <PortalSubagentPopoverHost />
    </Sidebar>
  )
}
