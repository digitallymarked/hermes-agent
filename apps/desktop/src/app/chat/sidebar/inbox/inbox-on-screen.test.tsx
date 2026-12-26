/** The chat on screen is the one the list highlights, and the only one that is being read. Something else can be in
 *  front of the chat that was opened last: a group chat, another tab. */
import { useStore } from '@nanostores/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { HashRouter, type NavigateFunction, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import { paneMirror } from '@/app/chat/pane-mirror'
import { openSession } from '@/app/open-session'
import { appViewForPath, PROFILES_ROUTE, routeSessionId, sessionRoute, syncWorkspaceRoute } from '@/app/routes'
import { useSessionHistoryReplay } from '@/app/shell/session-history'
import { StableNavigateProvider } from '@/app/stable-navigate'
import { findGroupOfPane, group } from '@/components/pane-shell/tree/model'
import * as tree from '@/components/pane-shell/tree/store'
import { SidebarProvider } from '@/components/ui/sidebar'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import { registry } from '@/contrib/registry'
import { createClientSessionState } from '@/lib/chat-runtime'
import { host } from '@/sdk'
import { $inboxProject, $inboxShowing, $inboxSidebarChoice, setInboxSidebar } from '@/store/chat-inbox'
import { $inboxOutcomes, noteTurnEnded, watchInboxOutcomes } from '@/store/inbox-outcomes'
import { $pinnedSessionIds } from '@/store/layout'
import { $portalAgentProjects } from '@/store/portal-projects'
import { $profiles } from '@/store/profile'
import {
  $gatewayState,
  $sessions,
  $sessionsLoading,
  $unreadFinishedSessionIds,
  setFreshDraftReady,
  setSelectedStoredSessionId
} from '@/store/session'
import { $settledSessions } from '@/store/session-settled'
import {
  $sessionTiles,
  clearAllSessionStates,
  closeSessionTile,
  openSessionTile,
  publishSessionState,
  saveTiles
} from '@/store/session-states'
import { setPortalPreferred } from '@/store/shell-variant'
import { makeSessionInfo } from '@/test/session-info'

import { PortalSidebar } from '../portal/portal-sidebar'

import { InboxSidebar } from './inbox-sidebar'

vi.mock('@/plugins/hermes-bots/i18n', async original =>
  (await import('@/test/bots-screen-mocks')).botsI18nMock(original)
)

const { document } = window
const noop = () => {}
const CREW = 'hermes-bots:group:crew'
const bot = {
  ownerRoute: { connectionId: 'studio', profile: 'default' },
  workspaceMode: 'bots',
  workspaceOwnerKey: 'studio::default'
} as const

const chat = (id: string, title: string, last_active: number) =>
  makeSessionInfo({ id, last_active, message_count: 1, profile: 'default', settled_at: null, started_at: 50, title })
const chats = [
  chat('o-trip', 'Plan the trip', 300),
  chat('o-header', 'Fix the header', 200),
  chat('o-notes', 'Write the notes', 100)
]

let router: NavigateFunction

/** The window's router, and main, which has the chat that the route names (contrib/wiring.tsx). */
function Router() {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  useEffect(() => void (router = navigate), [navigate])
  useEffect(() => syncWorkspaceRoute(pathname), [pathname])
  useSessionHistoryReplay(navigate)
  useEffect(() => {
    if (appViewForPath(pathname) === 'chat') {
      setSelectedStoredSessionId(routeSessionId(pathname))
      setFreshDraftReady(!routeSessionId(pathname))
    }
  }, [pathname])

  return null
}

/** The redesigned window's sidebar (contrib/surfaces.tsx). */
function WindowSidebar() {
  const Sidebar = useStore($inboxShowing) ? InboxSidebar : PortalSidebar

  return (
    <Sidebar
      currentView="chat"
      onArchiveSession={noop}
      onBranchSession={noop}
      onDeleteSession={noop}
      onLoadMoreSessions={noop}
      onManageCronJob={noop}
      onNavigate={noop}
      onNewSessionInWorkspace={noop}
      onNewSessionSplit={noop}
      onResumeSession={id => openSession(id, router, 'sidebar')}
      onRetrySessions={noop}
      onTriggerCronJob={async () => {}}
    />
  )
}

const titleIn = (root: ParentNode) => root.querySelector('[data-slot="session-title"]')?.textContent

/** The chats whose row is highlighted, each on the row and on the button in it. */
function highlighted() {
  const [rows, buttons] = ['.portal-session-row', '.portal-session-open'].map(part =>
    [...document.querySelectorAll(`${part}[aria-current="page"]`)].map(titleIn)
  )
  expect(buttons).toEqual(rows)

  return rows
}

const rowOf = (title: string) => screen.getByText(title).closest<HTMLElement>('.portal-session-item')!
const click = (title: string) => fireEvent.click(rowOf(title).querySelector('.portal-session-open')!)
const labelOf = (title: string) => rowOf(title).querySelector('[data-outcome]')?.textContent
const finishedTitles = () =>
  [...(screen.queryByRole('region', { name: 'Finished' })?.querySelectorAll('.portal-session-item') ?? [])].map(titleIn)

const zoneOf = (paneId: string) => findGroupOfPane(tree.$layoutTree.get()!, paneId)!
const inFront = () => tree.displayedPaneInGroup(zoneOf('workspace'))
/** The user works in the zone that has this pane. */
const focusZone = (paneId: string) => act(() => tree.noteActiveTreeGroup(zoneOf(paneId).id))

/** Opens a chat as a click in the list does, and waits for it to come on screen. */
async function open(title: string) {
  click(title)
  await waitFor(() => expect(highlighted()).toEqual([title]))
}

const closers: (() => void)[] = []

/** A plugin's tab over main's chat. A group chat is one (`openGroupChat`). Answers what closes it. */
function openWorkspace(id: string) {
  let close = noop
  act(() => void (close = host.openWorkspace(id, { render: () => null, title: id })))
  closers.push(close)

  return () => act(close)
}

const finish = (id: string) => {
  act(() => publishSessionState(`rt-${id}`, { ...createClientSessionState(id), busy: true }))
  act(() => publishSessionState(`rt-${id}`, createClientSessionState(id)))
  act(() => noteTurnEnded({ kind: 'finished', runtimeId: `rt-${id}`, storedSessionId: id }))
}

beforeAll(() => {
  registry.register({
    area: 'panes',
    data: { placement: 'main', uncloseable: true },
    id: 'workspace',
    render: () => null,
    title: 'Chat'
  })
  tree.watchContributedPanes()
  paneMirror({
    close: closeSessionTile,
    dir: tile => tile.dir ?? 'center',
    key: tile => tile.storedSessionId,
    minWidth: '20rem',
    prefix: 'session-tile',
    render: () => null,
    source: $sessionTiles,
    title: id => id
  })()
})

let stop: () => void

beforeEach(async () => {
  setPortalPreferred(true)
  setInboxSidebar(true)
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  $profiles.set([{ name: 'default', is_default: true }] as typeof $profiles.value)
  $gatewayState.set('idle')
  $sessions.set(chats)
  $sessionsLoading.set(false)
  $settledSessions.set([])
  $inboxProject.set(null)
  $portalAgentProjects.set({})
  $pinnedSessionIds.set([])
  $inboxOutcomes.set({})
  $unreadFinishedSessionIds.set([])
  tree.declareDefaultTree(group(['workspace'], { active: 'workspace', id: 'main' }))
  window.history.replaceState(null, '', '/#/')
  stop = watchInboxOutcomes()
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <HashRouter>
        <StableNavigateProvider>
          <Router />
          <RootTooltipProvider>
            <SidebarProvider>
              <WindowSidebar />
            </SidebarProvider>
          </RootTooltipProvider>
        </StableNavigateProvider>
      </HashRouter>
    </QueryClientProvider>
  )
  await open('Plan the trip')
})

afterEach(() => {
  cleanup()
  stop()
  act(() => {
    closers.splice(0).forEach(close => close())
    saveTiles([])
  })
  clearAllSessionStates()
  setSelectedStoredSessionId(null)
  setFreshDraftReady(false)
  tree.$hiddenTreePanes.set(new Set())
  tree.$layoutTree.set(null)
  tree.$activeTreeGroup.set(null)
  $sessions.set([])
  $inboxSidebarChoice.set(null)
  setPortalPreferred(false)
  vi.restoreAllMocks()
})

it.each([
  { open: () => openWorkspace(CREW), what: 'a group chat' },
  { open: () => openWorkspace('kanban:board'), what: 'a plugin’s page' },
  {
    open: () => {
      act(() => openSession('bot-chat', router, 'tab', bot))

      return () => act(() => closeSessionTile('bot-chat'))
    },
    what: 'an agent’s own chat'
  },
  {
    open: () => {
      openWorkspace('files')

      // Its toggle hides it and leaves it the zone's active pane.
      return () => act(() => tree.setTreePaneHidden('plugin-workspace:files', true))
    },
    what: 'a tool in the same column'
  }
])('$what in front of the open chat takes its highlight, until it is closed', ({ open: openOver }) => {
  const close = openOver()
  expect(inFront()).not.toBe('workspace')
  expect(highlighted()).toEqual([])
  // Its composer takes the focus.
  focusZone('workspace')
  expect(highlighted()).toEqual([])

  close()
  expect(inFront()).toBe('workspace')
  expect(highlighted()).toEqual(['Plan the trip'])
})

it('the chat under a group chat comes back in front by a click, and another one takes the place of both', async () => {
  openWorkspace(CREW)
  await open('Plan the trip')
  expect(inFront()).toBe('workspace')

  openWorkspace(CREW)
  expect(highlighted()).toEqual([])
  await open('Fix the header')
  expect(inFront()).toBe('workspace')
})

it('a new chat is highlighted while it is on screen, not under a group chat', async () => {
  act(() => void router('/'))
  await waitFor(() => expect(highlighted()).toEqual(['Untitled session']))
  openWorkspace(CREW)
  expect(highlighted()).toEqual([])
  click('Untitled session')
  expect(highlighted()).toEqual(['Untitled session'])
})

it('Back and Forward highlight the chat they bring on screen, and none where they come to a group chat', async () => {
  await open('Fix the header')
  act(() => void router(PROFILES_ROUTE))
  // As the Agents page opens one: in front of the chat the window has.
  act(() => void router(sessionRoute('o-header')))
  openWorkspace(CREW)
  expect(highlighted()).toEqual([])

  const go = async (delta: number, pathname: string) => {
    act(() => void router(delta))
    await waitFor(() => expect(window.location.hash).toBe(`#${pathname}`))
  }

  await go(-1, PROFILES_ROUTE)
  await go(1, sessionRoute('o-header'))
  expect([inFront(), highlighted()]).toEqual([`plugin-workspace:${CREW}`, []])

  await go(-3, sessionRoute('o-trip'))
  await waitFor(() => expect(highlighted()).toEqual(['Plan the trip']))
  await go(1, sessionRoute('o-header'))
  await waitFor(() => expect(highlighted()).toEqual(['Fix the header']))
  expect(inFront()).toBe('workspace')
})

it('on a split canvas highlights the chat of the pane that is worked in, where that is on screen', () => {
  act(() => openSessionTile('o-header', 'right', 'workspace'))
  focusZone('session-tile:o-header')
  expect(highlighted()).toEqual(['Fix the header'])
  focusZone('workspace')
  expect(highlighted()).toEqual(['Plan the trip'])

  const close = openWorkspace(CREW)
  expect(highlighted()).toEqual([])
  focusZone('session-tile:o-header')
  expect(highlighted()).toEqual(['Fix the header'])
  close()

  // In a pane of its own a group chat is in front of nothing.
  focusZone('workspace')
  openWorkspace(CREW)
  act(() => tree.moveTreePane(`plugin-workspace:${CREW}`, { groupId: 'main', pos: 'bottom' }))
  focusZone(`plugin-workspace:${CREW}`)
  expect(highlighted()).toEqual(['Plan the trip'])
})

it('a group chat that was in front at the last quit takes the highlight only once it is opened again', () => {
  const front = `plugin-workspace:${CREW}`
  // The layout still names it, and nothing draws it.
  act(() => tree.$layoutTree.set(group(['workspace', front], { active: front, id: 'main' })))
  expect([inFront(), highlighted()]).toEqual(['workspace', ['Plan the trip']])

  openWorkspace(CREW)
  expect([inFront(), highlighted()]).toEqual([front, []])
})

it('the sidebar by agent goes on highlighting the chat that a group chat came over', async () => {
  act(() => setInboxSidebar(false))
  await waitFor(() => expect(highlighted()).toEqual(['Plan the trip']))
  openWorkspace(CREW)
  expect(highlighted()).toEqual(['Plan the trip'])
})

// ── Only the chat on screen is being read ───────────────────────────────────────────────────────

it('a chat that finishes under a group chat is unread until it is back on screen, and stays in Finished while it is', async () => {
  const close = openWorkspace(CREW)
  finish('o-trip')
  expect([finishedTitles(), labelOf('Plan the trip')]).toEqual([['Plan the trip'], 'Finished'])

  close()
  expect(Object.values($inboxOutcomes.get()).map(({ read }) => read)).toEqual([true])
  expect([finishedTitles(), highlighted()]).toEqual([['Plan the trip'], ['Plan the trip']])
  await open('Fix the header')
  expect(finishedTitles()).toEqual([])
})

it('opening a group chat leaves the open chat, which then goes to its place among the others', async () => {
  finish('o-header')
  await open('Fix the header')
  expect(finishedTitles()).toEqual(['Fix the header'])

  openWorkspace(CREW)
  expect([finishedTitles(), labelOf('Fix the header')]).toEqual([[], undefined])
})

it('a finished chat opened from under a group chat moves nothing, before and after it comes on screen', async () => {
  finish('o-notes')
  finish('o-header')
  openWorkspace(CREW)
  click('Write the notes')
  expect(finishedTitles()).toEqual(['Fix the header', 'Write the notes'])
  await waitFor(() => expect(highlighted()).toEqual(['Write the notes']))
  expect(finishedTitles()).toEqual(['Fix the header', 'Write the notes'])
})

it('a finished chat with a tab from before the list stays in place too, wherever the focus is when it is opened', () => {
  act(() => openSessionTile('o-notes', 'center'))
  finish('o-notes')
  act(() => tree.noteActiveTreeGroup(null))
  act(() => openSession('o-notes', router, 'stack'))
  expect([inFront(), highlighted()]).toEqual(['session-tile:o-notes', ['Write the notes']])
  expect(finishedTitles()).toEqual(['Write the notes'])
})
