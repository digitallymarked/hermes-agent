/** The chat on screen is the one the list highlights, and the only one that is being read. Something else can be in
 *  front of the chat that was opened last: a page, a group chat, another tab. */
import { useStore } from '@nanostores/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { atom } from 'nanostores'
import { useEffect, useState } from 'react'
import { HashRouter, type NavigateFunction, Route, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import { ChatOnScreen } from '@/app/chat/chat-on-screen'
import { paneMirror } from '@/app/chat/pane-mirror'
import { PRIMARY_SESSION_VIEW } from '@/app/chat/session-view'
import { KeptChatRoutes, LayoutTreeCover } from '@/app/contrib/route-cover'
import { openSession } from '@/app/open-session'
import { $widthClass } from '@/app/redesign/breakpoints'
import {
  APP_ROUTES,
  appViewForPath,
  ARTIFACTS_ROUTE,
  PROFILES_ROUTE,
  ROUTES_AREA,
  routeSessionId,
  sessionRoute,
  SETTINGS_ROUTE,
  syncWorkspaceRoute
} from '@/app/routes'
import { useSessionHistoryReplay } from '@/app/shell/session-history'
import { StableNavigateProvider } from '@/app/stable-navigate'
import { $narrowOverlayPaneIds } from '@/components/pane-shell/narrow-overlay-state'
import { findGroupOfPane, group } from '@/components/pane-shell/tree/model'
import { LayoutTreeRoot } from '@/components/pane-shell/tree/renderer'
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
  markAllSessionsRead,
  setFreshDraftReady,
  setMessages,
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
import { $unreadFinishedMarkers } from '@/store/session-unread'
import { setPortalPreferred } from '@/store/shell-variant'
import { stubMenuDomApis, stubResizeObserver } from '@/test/jsdom'
import { makeSessionInfo } from '@/test/session-info'

import { PortalSidebar } from '../portal/portal-sidebar'
import { SessionContextMenu } from '../session-actions-menu'

import { InboxSidebar } from './inbox-sidebar'

vi.mock('@/plugins/hermes-bots/i18n', async original =>
  (await import('@/test/bots-screen-mocks')).botsI18nMock(original)
)

const { document } = window
const noop = () => {}
const CREW = 'hermes-bots:group:crew'
const PLUGIN_ROUTE = '/kanban'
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
const TRANSCRIPT = [{ id: 'm1', parts: [{ text: 'Hello', type: 'text' as const }], role: 'user' as const }]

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

/** Of a chat's view nothing but what it says to have on screen matters here (chat/index.tsx). */
function MainChat() {
  return <ChatOnScreen pathname={useLocation().pathname} view={PRIMARY_SESSION_VIEW} />
}

function TileChat({ id }: { id: string }) {
  const [view] = useState(() => ({
    ...PRIMARY_SESSION_VIEW,
    $messagesEmpty: atom(false),
    $storedId: atom(id),
    kind: 'tile' as const
  }))

  return <ChatOnScreen view={view} />
}

const $splash = atom(false)

/** Main's pane, which keeps its chat under a page or a splash (contrib/surfaces.tsx). */
function MainPane() {
  return (
    <KeptChatRoutes
      chat={
        <>
          <Route element={<MainChat />} index />
          <Route element={<MainChat />} path=":sessionId" />
        </>
      }
      cover={useStore($splash) && <p>Welcome</p>}
      pages={<Route element={<p>A page</p>} path="*" />}
    />
  )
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
    render: () => <MainPane />,
    title: 'Chat'
  })
  tree.watchContributedPanes()
  paneMirror({
    close: closeSessionTile,
    dir: tile => tile.dir ?? 'center',
    key: tile => tile.storedSessionId,
    minWidth: '20rem',
    prefix: 'session-tile',
    render: id => <TileChat id={id} />,
    source: $sessionTiles,
    title: id => id
  })()
})

let stop: () => void

beforeEach(async () => {
  stubResizeObserver()
  stubMenuDomApis()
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
  $unreadFinishedMarkers.set({})
  setMessages(TRANSCRIPT)
  closers.push(registry.register({ area: ROUTES_AREA, data: { path: PLUGIN_ROUTE }, id: 'kanban', render: () => null }))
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
            <LayoutTreeCover>
              <LayoutTreeRoot titlebar />
            </LayoutTreeCover>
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
  setMessages([])
  $splash.set(false)
  $widthClass.set('wide')
  $narrowOverlayPaneIds.set(new Set())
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

/** The chats with a turn that ended and was not read since, as every window has them. */
const unread = () =>
  Object.entries($inboxOutcomes.get()).flatMap(([key, { kind, read }]) =>
    kind && !read ? [(JSON.parse(key) as string[])[2]] : []
  )
const visit = (path: string) => act(() => void router(path))
const PAGES = [...APP_ROUTES.filter(({ view }) => view !== 'chat').map(({ path }) => path), PLUGIN_ROUTE]

/** Somebody comes to the window, or goes to another app. */
const look = (here: boolean) => {
  vi.mocked(document.hasFocus).mockReturnValue(here)
  act(() => void window.dispatchEvent(new Event(here ? 'focus' : 'blur')))
}

it.each([
  ...PAGES.map(path => ({ cover: () => visit(path), uncover: () => visit(sessionRoute('o-trip')), what: path })),
  {
    cover: () => act(() => $splash.set(true)),
    uncover: () => act(() => $splash.set(false)),
    what: 'a splash'
  }
])('a chat that finishes under $what is unread until it is back on screen, and is read then', async step => {
  step.cover()
  expect(highlighted()).toEqual([])
  finish('o-trip')
  expect([finishedTitles(), unread()]).toEqual([['Plan the trip'], ['o-trip']])

  step.uncover()
  expect([highlighted(), unread()]).toEqual([['Plan the trip'], []])
  // It keeps its place until the reader goes on, as one that was opened by a click does.
  expect(finishedTitles()).toEqual(['Plan the trip'])
  await open('Fix the header')
  expect(finishedTitles()).toEqual([])
})

it.each([
  { shown: ['Fix the header'], to: sessionRoute('o-header'), where: 'another chat' },
  { shown: ['Untitled session'], to: '/', where: 'a new chat' }
])('a chat that finished under a page is still unread where the page gives way to $where', async ({ shown, to }) => {
  visit(SETTINGS_ROUTE)
  finish('o-trip')
  visit(to)
  await waitFor(() => expect(highlighted()).toEqual(shown))
  expect([finishedTitles(), unread()]).toEqual([['Plan the trip'], ['o-trip']])
})

it('coming back to the window reads a chat only where that is what one comes back to', () => {
  look(false)
  finish('o-trip')
  visit(SETTINGS_ROUTE)
  look(true)
  expect(unread()).toEqual(['o-trip'])

  visit(sessionRoute('o-trip'))
  expect(unread()).toEqual([])
})

it('a chat that finishes behind the list of a narrow window is the open one still, and is read as the list closes', () => {
  act(() => $widthClass.set('medium'))
  act(() => $narrowOverlayPaneIds.set(new Set(['sessions'])))
  finish('o-trip')
  expect([highlighted(), unread()]).toEqual([['Plan the trip'], ['o-trip']])

  act(() => $narrowOverlayPaneIds.set(new Set()))
  expect([highlighted(), unread()]).toEqual([['Plan the trip'], []])

  // It is where it was as the list comes up again.
  act(() => $narrowOverlayPaneIds.set(new Set(['sessions'])))
  expect(finishedTitles()).toEqual(['Plan the trip'])
})

it('a page over main leaves the chat of the other pane to read, and that one alone', () => {
  act(() => openSessionTile('o-header', 'right', 'workspace'))
  visit(ARTIFACTS_ROUTE)
  finish('o-trip')
  finish('o-header')
  expect([highlighted(), unread()]).toEqual([[], ['o-trip', 'o-header']])

  focusZone('session-tile:o-header')
  expect([highlighted(), unread()]).toEqual([['Fix the header'], ['o-trip']])
})

it('a chat that finishes in a folded pane is unread until that is open again', () => {
  act(() => openSessionTile('o-header', 'right', 'workspace'))
  focusZone('session-tile:o-header')
  const { id } = zoneOf('session-tile:o-header')
  act(() => tree.setTreeGroupMinimized(id, true))
  finish('o-header')
  expect([highlighted(), unread()]).toEqual([[], ['o-header']])

  act(() => tree.setTreeGroupMinimized(id, false))
  expect([highlighted(), unread()]).toEqual([['Fix the header'], []])
})

it('a finished chat is highlighted as it is opened, and read once its transcript has come', async () => {
  finish('o-header')
  act(() => setMessages([]))
  await open('Fix the header')
  expect([finishedTitles(), unread()]).toEqual([['Fix the header'], ['o-header']])

  act(() => setMessages(TRANSCRIPT))
  expect([finishedTitles(), unread()]).toEqual([['Fix the header'], []])
})

it('only Mark all as read reads chats that were not on screen, and it leaves the open one in its place', () => {
  look(false)
  finish('o-trip')
  finish('o-notes')
  // As the choice of another gateway in Settings does, for one.
  act(() => $unreadFinishedSessionIds.set([]))
  expect(unread()).toEqual(['o-trip', 'o-notes'])

  act(markAllSessionsRead)
  expect([finishedTitles(), unread()]).toEqual([['Plan the trip'], []])
})

it('Mark as read in the menu of a tab, which knows no more of its chat than the id, reads it here too', async () => {
  finish('o-notes')
  expect([finishedTitles(), unread()]).toEqual([['Write the notes'], ['o-notes']])

  render(
    <SessionContextMenu sessionId="o-notes" surface="tab" title="Write the notes">
      <button type="button">Its tab</button>
    </SessionContextMenu>
  )
  fireEvent.contextMenu(screen.getByRole('button', { name: 'Its tab' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Mark as read' }))
  await waitFor(() => expect([finishedTitles(), unread()]).toEqual([[], []]))
})

it('Mark all as read is there for a chat that finished under a page, until it is read, and by agent for none', () => {
  const markAll = () => screen.queryByRole('button', { name: 'Mark all as read' })
  expect(markAll()).toBeNull()

  visit(PROFILES_ROUTE)
  finish('o-trip')
  expect($unreadFinishedSessionIds.get()).toEqual([])
  expect(markAll()).toBeTruthy()

  // That sidebar has no labels.
  act(() => setInboxSidebar(false))
  expect(markAll()).toBeNull()
  act(() => setInboxSidebar(true))

  fireEvent.click(markAll()!)
  expect([unread(), markAll()]).toEqual([[], null])
})
