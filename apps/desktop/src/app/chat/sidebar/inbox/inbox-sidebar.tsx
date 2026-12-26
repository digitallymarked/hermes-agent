import '../portal/portal-sidebar.css'
import '../portal/portal-sidebar-indicators.css'
import './inbox-sidebar.css'

import { useStore } from '@nanostores/react'
import { computed } from 'nanostores'
import { type ComponentProps, type RefObject, useCallback, useEffect, useMemo, useRef } from 'react'

import { RowButton } from '@/components/ui/row-button'
import { Sidebar, SidebarContent } from '@/components/ui/sidebar'
import type { SessionInfo } from '@/hermes'
import { $hiddenSidebarAgents, $portalPinnedSectionOpen } from '@/store/agent-sidebar-preferences'
import { $inboxCanSettle, $inboxProject, type InboxProject } from '@/store/chat-inbox'
import { $activeConnectionId } from '@/store/connections'
import { $shownOutcomes } from '@/store/inbox-outcomes'
import { $inboxTurns, watchInboxTurns } from '@/store/inbox-turns'
import { $portalAgentProjects } from '@/store/portal-projects'
import { $activeGatewayProfile } from '@/store/profile'
import { refreshProjectTree, scanAndRecordRepos } from '@/store/projects'
import { $gatewayState } from '@/store/session'
import { $sessionDotStateById } from '@/store/session-dot-state'
import { $runtimeSessionOwnersVersion } from '@/store/session-runtime-owners'
import { $settledShelfOpen, $settlingPossible } from '@/store/session-settled'

import { FocusedSessionList } from '../focused-session-list'
import type { ChatSidebar } from '../index'
import { CreateAccountCard } from '../portal/create-account-card'
import { PortalCreateProjectDialog } from '../portal/portal-create-project-dialog'
import { PortalActiveFilterBar } from '../portal/portal-filter-menu'
import { PortalSectionHeader } from '../portal/portal-section-header'
import { sortPortalSessions } from '../portal/portal-session-filter'
import { PortalSidebarHead, PortalSidebarSearchField, usePortalSidebarSearch } from '../portal/portal-sidebar-head'
import { PortalSidebarLiveRegion } from '../portal/portal-sidebar-live-region'
import { PortalSubagentPopoverHost } from '../portal/portal-subagent-popover'
import { UsageStatsCard } from '../portal/usage-stats-card'
import { useSyncPortalBackendProjects } from '../portal/use-sync-portal-backend-projects'
import { ProjectDialog } from '../project-dialog'
import { WorktreeDialog } from '../projects/worktree-dialog'
import { moveRowFocus } from '../row-focus'
import { SidebarStorageCorruptNotice } from '../section-states'
import { SimplifiedNewSession } from '../simplified-new-session'
import { sessionRowKey } from '../simplified-session-identity'
import { useFleetRoster } from '../use-fleet-roster'
import { useSidebarMessagingViewMetric } from '../use-sidebar-messaging'
import { agentKey, sessionAgentKey } from '../use-simplified-agents'

import { InboxAgents } from './inbox-agents'
import { useInboxCopy } from './inbox-copy'
import { InboxList, type InboxPager } from './inbox-list'
import { arrangeInbox } from './inbox-model'
import { startOver } from './inbox-new-chat'
import { useProjectFilter } from './inbox-project-filter'
import { InboxScopeHeader } from './inbox-project-header'
import { $heldChat, InboxRenameDialog } from './inbox-row-questions'
import { clearInboxSelection } from './inbox-selection'
import { InboxSelectionBar, useStripClicks } from './inbox-selection-bar'
import { InboxSettledShelf } from './inbox-settled-shelf'
import { hostProjectKey, projectCopies } from './project-choices'
import { useProjectColor, useShownProjects } from './use-inbox-projects'
import { useInboxScope } from './use-inbox-scope'
import { useInboxSelection } from './use-inbox-selection'
import { type InboxSidebarLists, useInboxSidebar } from './use-inbox-sidebar'
import { useOrchestrator } from './use-orchestrator'
import { useRowFocus } from './use-row-focus'
import { useSearchPages } from './use-search-pages'

const REPO_SCAN_DELAY_MS = 1_200

function useProjectWarmup() {
  const gatewayState = useStore($gatewayState)
  const connection = useStore($activeConnectionId)
  const profile = useStore($activeGatewayProfile)

  useEffect(() => {
    if (gatewayState !== 'open') {
      return
    }

    const timer = window.setTimeout(
      () => void refreshProjectTree().finally(() => void scanAndRecordRepos()),
      REPO_SCAN_DELAY_MS
    )

    return () => window.clearTimeout(timer)
  }, [connection, gatewayState, profile])
}

/** The project the list is narrowed to, while an agent has it. */
const $shownProject = computed([$inboxProject, $portalAgentProjects], (chosen, all) => {
  const [copy] = chosen ? projectCopies(all, chosen) : []

  return copy ? hostProjectKey(copy) : null
})

/** Another project, or none, is another list, from its top. What it was chosen with can go with the project before:
 *  the × over the chats, or the Filters button, which slim and rows keep in the search field. The focus then goes on
 *  from the list, not from the page's top. */
function useProjectSwitch(listRef: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    let frame = 0

    const stop = $shownProject.listen(() => {
      listRef.current?.scrollTo({ top: 0 })
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (document.activeElement === document.body) {
          listRef.current?.focus({ preventScroll: true })
        }
      })
    })

    return () => {
      stop()
      cancelAnimationFrame(frame)
    }
  }, [listRef])
}

const clearProject = () => $inboxProject.set(null)

/** Longer than a gateway takes to refuse a change and to list its projects again. */
const REFUSAL_MS = 30_000

/** A deleted project is still chosen until its gateway can no longer have refused: back by then, it is shown again.
 *  Later than that the list does not go to it by itself. */
function useGoneProject(chosen: InboxProject | null, shown: ReturnType<typeof useShownProjects>) {
  const gone = chosen && !shown ? chosen : null

  useEffect(() => {
    if (!gone) {
      return
    }

    const timer = window.setTimeout(clearProject, REFUSAL_MS)

    return () => window.clearTimeout(timer)
  }, [gone])
}

const settledDay = (row: SessionInfo) => Number(row.settled_at) * 1000

/** The paging of whatever the list shows: a search's hits, the shown project's chats, or every agent's. */
function inboxPager(
  sidebar: InboxSidebarLists,
  shown: ReturnType<typeof useShownProjects>,
  searchPages: ReturnType<typeof useSearchPages>,
  searching: boolean
): InboxPager {
  if (searching) {
    return { hasMore: sidebar.search.hasMore, load: searchPages.loadMore, loading: searchPages.loading }
  }

  // Its pages are of open chats.
  if (shown && !sidebar.showArchived) {
    return { hasMore: shown.hasMore, load: shown.loadMore, loading: shown.loading }
  }

  return {
    hasMore: sidebar.agents.agents.some(sidebar.agentHasMore),
    load: sidebar.loadMore,
    loading: sidebar.loading || sidebar.loadingMore
  }
}

/** One list of chats across every project and agent: pins, then what needs the user, then what has ended and is
 *  unread, then the rest by activity; running chats dock at the bottom, over the folded Settled and Agents drawers. */
export function InboxSidebar(props: ComponentProps<typeof ChatSidebar>) {
  const project = useStore($inboxProject)
  const orchestrator = useOrchestrator()
  const orchestratorKey = agentKey(orchestrator)
  const shown = useShownProjects(project, orchestratorKey)
  const sidebar = useInboxSidebar(props, shown)
  const { agents, all, ordering, pinned, query, rows, search, setQuery, settled, showArchived, t } = sidebar
  const copy = useInboxCopy()
  const gatewayState = useStore($gatewayState)
  const activeConnection = useStore($activeConnectionId)
  const activeProfile = useStore($activeGatewayProfile)
  const searchBox = usePortalSidebarSearch(setQuery, clearInboxSelection)
  const hiddenAgents = useStore($hiddenSidebarAgents)
  const pinsOpen = useStore($portalPinnedSectionOpen)
  const shelfOpen = useStore($settledShelfOpen)
  const dots = useStore($sessionDotStateById)
  const outcomes = useStore($shownOutcomes)
  const turns = useStore($inboxTurns)
  const held = useStore($heldChat)
  // Whose a turn is can come out after the turn itself, and moves its chat between the sections.
  useStore($runtimeSessionOwnersVersion)
  const settlingPossible = useStore($settlingPossible)
  const listRef = useRef<HTMLDivElement>(null)

  useFleetRoster(true)
  useProjectWarmup()
  useSidebarMessagingViewMetric()
  useSyncPortalBackendProjects(gatewayState, agents.agents, agents.sessionsByAgent, activeConnection, activeProfile)

  useEffect(() => watchInboxTurns(), [])
  // The settle shortcuts are offered by a store that cannot read the chats (store/keybinds.ts).
  useEffect(() => $inboxCanSettle.set(settlingPossible), [settlingPossible])
  useProjectSwitch(listRef)
  useGoneProject(project, shown)
  const rowFocus = useRowFocus()

  const scope = useInboxScope(sidebar, shown)
  const { allSettled, inScope, keys, projects, searching } = scope
  const shared = { ...sidebar.shared, ambiguousIds: scope.ambiguousIds }
  const projectFilter = useProjectFilter(agents, scope.settledProjects, shown)
  const narrowed = Boolean(shown)

  const visible = sortPortalSessions(rows.filter(inScope), ordering, dots, undefined, sidebar.turnActivity)
  const inbox = arrangeInbox({
    archived: showArchived,
    dots,
    held,
    listed: row => Boolean(row.provisional || keys) || !hiddenAgents.includes(sessionAgentKey(row, agents.owner)),
    outcomes,
    pinned: pinned.filter(inScope),
    rows: visible,
    turns
  })
  const scopedSettled = settled.filter(inScope)

  const { labels } = useAgentLabels(agents.agents)

  const renderDetail = useCallback(
    (row: SessionInfo) => {
      // The strip over the list names the project it is narrowed to.
      const found = narrowed ? undefined : projects.get(sessionRowKey(row))
      const key = sessionAgentKey(row, agents.owner)
      const agent = key === orchestratorKey ? undefined : labels.get(key)

      if (!found && !agent) {
        return null
      }

      return (
        <div className="portal-inbox-detail" data-slot="inbox-detail">
          {found && (
            <RowButton
              aria-label={`${copy.showProject}: ${found.project.name}`}
              className="portal-inbox-project"
              onClick={() => $inboxProject.set({ owner: found.owner, projectId: found.project.id })}
            >
              {found.project.name}
            </RowButton>
          )}
          {found && agent && <span aria-hidden>·</span>}
          {agent && <span className="portal-inbox-agent-name">{agent}</span>}
        </div>
      )
    },
    [agents.owner, copy, labels, narrowed, orchestratorKey, projects]
  )

  // From the same place as the name, so a row has both at once and for every agent.
  const projectColor = useProjectColor(projects, shown)

  const scopeKey = [query.trim(), ...(keys ?? [])].join('\n')
  const searchPages = useSearchPages({
    found: visible.length,
    key: scopeKey,
    narrowed: Boolean(keys) || sidebar.filtering,
    search
  })
  const shelfShown = !searching && !showArchived && (shelfOpen || allSettled)
  // As the screen has them: a Shift-click takes its range from this order.
  const screenRows = searching
    ? visible
    : [
        ...(pinsOpen ? inbox.pinned : []),
        ...inbox.needsYou,
        ...inbox.finished,
        ...inbox.rest,
        ...inbox.working,
        ...(shelfShown ? scopedSettled : [])
      ]
  const selection = useInboxSelection({
    ...shared,
    listRef,
    onReopened: row => search.saveHit(row, { settled_at: null }),
    rows: screenRows,
    scope: `${showArchived}\n${scopeKey}`
  })
  const quiet = !scope.unsure && !search.pending && !search.failed && !search.hasMore
  const empty = quiet && visible.length + inbox.pinned.length === 0
  const list = { ...shared, flat: true, projectColor, renderDetail, searching, selectable: true }

  return (
    <Sidebar
      className="portal-sidebar portal-inbox"
      collapsible="none"
      data-selecting={selection.count > 0 ? '' : undefined}
      data-tour="sessions-sidebar"
    >
      <SidebarContent className="portal-sidebar-content" onKeyDown={moveRowFocus} {...rowFocus}>
        {/* While the strip is in the field's place there is none for the button to name. */}
        <PortalSidebarHead
          project={projectFilter}
          search={{ ...searchBox, id: selection.count > 0 ? undefined : searchBox.id }}
        />
        <InboxTopSlot
          onSplit={props.onNewSessionSplit}
          orchestrator={orchestrator}
          project={projectFilter}
          searchBox={searchBox}
          selection={selection}
          sidebar={sidebar}
        />
        <SidebarStorageCorruptNotice />
        <PortalActiveFilterBar />
        {search.failed && (
          <p className="text-[length:var(--portal-type-meta-size)] text-destructive" role="alert">
            {t.errors.genericFailure}
          </p>
        )}
        {shown && (
          <InboxScopeHeader
            listRef={listRef}
            loaded={visible}
            onClear={clearProject}
            projects={projects}
            settledCount={scopedSettled.length}
            settledProjects={scope.settledProjects}
            shown={shown}
            sidebar={sidebar}
            unsure={scope.unsure}
            waiting={scope.waiting}
          />
        )}
        <InboxList
          empty={empty}
          failed={scope.failed}
          inbox={inbox}
          list={list}
          listRef={listRef}
          more={inboxPager(sidebar, shown, searchPages, searching)}
          onRetry={() => {
            shown?.retry()
            void props.onRetrySessions()
          }}
          pinsOpen={pinsOpen}
          searching={searching}
          searchLoading={searchPages.loading}
          sidebar={sidebar}
          visible={visible}
          waiting={scope.waiting}
        />
        {!searching && inbox.working.length > 0 && (
          <section
            aria-label={t.sidebar.filter.working}
            className="portal-inbox-working portal-agent-sessions"
            data-slot="inbox-working"
          >
            <PortalSectionHeader count={inbox.working.length} label={t.sidebar.filter.working} />
            <div className="portal-inbox-working-rows">
              <FocusedSessionList {...list} sessions={inbox.working} />
            </div>
          </section>
        )}
        <div className="portal-inbox-drawers">
          <InboxSettledShelf
            {...shared}
            dayOf={settledDay}
            flat
            hidden={searching || showArchived}
            projectColor={projectColor}
            renderDetail={renderDetail}
            selectable
            sessions={scopedSettled}
            unfolded={allSettled}
          />
          <InboxAgents agents={agents.agents} />
        </div>
      </SidebarContent>
      <InboxRenameDialog />
      <ProjectDialog />
      <PortalCreateProjectDialog />
      <WorktreeDialog />
      <CreateAccountCard />
      <UsageStatsCard />
      <PortalSidebarLiveRegion sessions={all} />
      <PortalSubagentPopoverHost />
    </Sidebar>
  )
}

interface InboxTopSlotProps {
  onSplit: ComponentProps<typeof SimplifiedNewSession>['onSplit']
  orchestrator: ReturnType<typeof useOrchestrator>
  project: ReturnType<typeof useProjectFilter>
  searchBox: ReturnType<typeof usePortalSidebarSearch>
  selection: ReturnType<typeof useInboxSelection>
  sidebar: InboxSidebarLists
}

/** The one place under the header: the strip while chats are picked, else the search field while it is out,
 *  else New chat's row. The other two wait behind the strip as they were. */
function InboxTopSlot({ onSplit, orchestrator, project, searchBox, selection, sidebar }: InboxTopSlotProps) {
  const { all, query, search, setQuery } = sidebar
  const selecting = selection.count > 0
  const stripClicks = useStripClicks(selecting)

  return (
    <div className="contents" {...stripClicks}>
      <InboxSelectionBar {...selection} />
      {searchBox.open && !selecting && (
        <PortalSidebarSearchField
          onChange={setQuery}
          pending={search.pending}
          project={project}
          query={query}
          search={searchBox}
        />
      )}
      <SimplifiedNewSession
        hidden={searchBox.open || selecting}
        onSplit={onSplit}
        orchestrator={{ ...orchestrator, onStart: startOver }}
        sessions={all}
      />
    </div>
  )
}

function useAgentLabels(agents: InboxSidebarLists['agents']['agents']) {
  return useMemo(() => {
    const machines = new Set(agents.map(agent => agent.gateway)).size

    return {
      labels: new Map(
        agents.map(agent => [agentKey(agent), machines > 1 ? `${agent.label} · ${agent.gateway}` : agent.label])
      )
    }
  }, [agents])
}
