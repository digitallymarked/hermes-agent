/** Close pane on a split canvas, with the Inbox: a chat without a pane would have no tab there to say that it is open. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { HashRouter, type NavigateFunction, useLocation, useNavigate } from 'react-router'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import { paneMirror } from '@/app/chat/pane-mirror'
import { openSession } from '@/app/open-session'
import { routeSessionId } from '@/app/routes'
import { StableNavigateProvider } from '@/app/stable-navigate'
import { collectGroups, group } from '@/components/pane-shell/tree/model'
import { registerUntabbedPanes } from '@/components/pane-shell/tree/pane-handlers'
import { LayoutTreeRoot } from '@/components/pane-shell/tree/renderer'
import { provideZoneHeader } from '@/components/pane-shell/tree/renderer/zone-header-provider'
import * as tree from '@/components/pane-shell/tree/store'
import { registry } from '@/contrib/registry'
import { createClientSessionState } from '@/lib/chat-runtime'
import { $inboxSidebarChoice, setInboxSidebar } from '@/store/chat-inbox'
import { $selectedStoredSessionId, setSelectedStoredSessionId } from '@/store/session'
import { $focusedStoredSessionId } from '@/store/session-focus'
import {
  $sessionTiles,
  $workingSessionIds,
  clearAllSessionStates,
  closeSessionTile,
  openSessionTile,
  patchSessionTile,
  publishSessionState,
  saveTiles
} from '@/store/session-states'
import { setPortalPreferred } from '@/store/shell-variant'
import { stubMenuDomApis, stubResizeObserver } from '@/test/jsdom'

import { usePortalZoneHeader } from './portal-conversation-header'
import { chatsWithoutTab } from './portal-zone-stripless'

const CREW = 'plugin-workspace:hermes-bots:group:crew'
let router: NavigateFunction

/** The window's router, and main, which has the chat that the route names. */
function Main() {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  useEffect(() => void (router = navigate), [navigate])
  useEffect(() => setSelectedStoredSessionId(routeSessionId(pathname)), [pathname])

  return null
}

const tabs = () => $sessionTiles.get().map(tile => tile.storedSessionId)
const panes = () => collectGroups(tree.$layoutTree.get()!).map(zone => zone.panes)
const buttons = () => screen.queryAllByRole('button', { name: /^Close pane/ })
const closePane = (at: number) => fireEvent.click(buttons()[at])
const beside = (id: string) => act(() => openSessionTile(id, 'right', 'workspace'))

let closeCrew = () => {}

/** Opens a group chat to the right of main. */
function crewBeside() {
  const data = { dock: { pane: 'workspace', pos: 'right' }, placement: 'main' }
  const dispose = registry.register({ area: 'panes', data, id: CREW, render: () => null, title: 'Crew' })

  closeCrew = () => {
    dispose()
    tree.removeTreePane(CREW)
    tree.registerPaneCloser(CREW)
  }
  tree.registerPaneCloser(CREW, closeCrew)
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
  // As the app root does (contrib/controller.tsx).
  registerUntabbedPanes(chatsWithoutTab)
  provideZoneHeader(usePortalZoneHeader)
  paneMirror({
    anchor: tile => tile.anchor,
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

afterAll(() => registerUntabbedPanes())

beforeEach(async () => {
  stubMenuDomApis()
  stubResizeObserver()
  setPortalPreferred(true)
  setInboxSidebar(true)
  tree.declareDefaultTree(group(['workspace'], { active: 'workspace', id: 'main' }))
  window.history.replaceState(null, '', '/#/')
  render(
    <HashRouter>
      <StableNavigateProvider>
        <Main />
        <LayoutTreeRoot titlebar />
      </StableNavigateProvider>
    </HashRouter>
  )
  act(() => openSession('open', router, 'sidebar'))
  await waitFor(() => expect($focusedStoredSessionId.get()).toBe('open'))
})

afterEach(() => {
  cleanup()
  act(() => {
    closeCrew()
    saveTiles([])
  })
  clearAllSessionStates()
  tree.$layoutTree.set(null)
  tree.$activeTreeGroup.set(null)
  $inboxSidebarChoice.set(null)
  setPortalPreferred(false)
  vi.restoreAllMocks()
})

it('closes the chat of a pane beside main, whose turn goes on, and leaves main’s on screen', () => {
  beside('next')
  act(() => {
    patchSessionTile('next', { runtimeId: 'rt-next' })
    publishSessionState('rt-next', { ...createClientSessionState('next'), busy: true })
  })
  expect(buttons().map(button => button.getAttribute('aria-label'))).toEqual(['Close pane', 'Close pane'])

  closePane(1)
  expect([tabs(), panes(), $focusedStoredSessionId.get()]).toEqual([[], [['workspace']], 'open'])
  expect($workingSessionIds.get()).toEqual(['next'])
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(buttons()).toEqual([])
})

it('on main’s own pane leaves main’s chat, and the one beside it takes that place', async () => {
  beside('next')
  closePane(0)
  await waitFor(() => expect($selectedStoredSessionId.get()).toBe('next'))
  expect([tabs(), panes(), $focusedStoredSessionId.get()]).toEqual([[], [['workspace']], 'next'])
})

it('closes every chat that a pane has a tab for, and no other pane', () => {
  beside('next')
  act(() => openSessionTile('stacked', 'center', 'session-tile:next'))
  act(() => openSessionTile('below', 'bottom', 'session-tile:next'))
  expect(panes()).toEqual([['workspace'], ['session-tile:next', 'session-tile:stacked'], ['session-tile:below']])

  closePane(1)
  expect(tabs()).toEqual(['below'])
  expect(buttons()).toHaveLength(2)
})

it('leaves the tabs from before the Inbox in main’s column, where they have none again', () => {
  setInboxSidebar(false)
  act(() => openSessionTile('old', 'center', 'workspace'))
  act(() => setInboxSidebar(true))
  act(() => tree.revealTreePane('workspace'))
  beside('next')
  closePane(1)
  expect([tabs(), panes()]).toEqual([['old'], [['workspace', 'session-tile:old']]])
  expect($focusedStoredSessionId.get()).toBe('open')
})

it('closes a group chat’s pane, and puts main’s chat behind a group chat, as it is when that is opened', () => {
  act(crewBeside)
  closePane(1)
  expect([panes(), $focusedStoredSessionId.get()]).toEqual([[['workspace']], 'open'])

  act(crewBeside)
  closePane(0)
  expect(panes()).toEqual([['workspace', CREW]])
  expect(tree.displayedPaneInGroup(collectGroups(tree.$layoutTree.get()!)[0])).toBe(CREW)
})

it('with the Inbox off keeps the chat as a tab', () => {
  act(() => setInboxSidebar(false))
  beside('next')
  expect(buttons()[1].getAttribute('aria-label')).toBe('Close pane and keep tabs')
  closePane(1)
  expect([tabs(), panes()]).toEqual([['next'], [['workspace', 'session-tile:next']]])
})
