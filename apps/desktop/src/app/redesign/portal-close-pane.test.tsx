/** Close pane on a split canvas, with the Inbox: a chat without a pane would have no tab there to say that it is open. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { HashRouter, type NavigateFunction, useLocation, useNavigate } from 'react-router'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { paneMirror } from '@/app/chat/pane-mirror'
import { collectCurrentProvisionalChats, NEW_SESSION_DRAFT_ID } from '@/app/chat/sidebar/provisional-chats'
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
import { stashSessionDraft, takeSessionDraft } from '@/store/composer'
import {
  $freshDraftReady,
  $selectedStoredSessionId,
  $unlistedSessionOwnerRows,
  setSelectedStoredSessionId
} from '@/store/session'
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
import { makeSessionInfo } from '@/test/session-info'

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
const pages: (() => void)[] = []

/** Opens a page as a tab beside `pane`, for the length of the test. */
function page(id: string, pane: string) {
  const data = { dock: { pane, pos: 'center' }, placement: 'main' }
  pages.push(registry.register({ area: 'panes', data, id, render: () => null, title: id }))
}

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
    pages.splice(0).forEach(close => close())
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

it('leaves one pane fewer, whatever else the pane beside main’s has open', async () => {
  beside('next')
  act(() => openSessionTile('stacked', 'center', 'session-tile:next'))
  closePane(0)
  await waitFor(() => expect($selectedStoredSessionId.get()).toBe('next'))
  // With no tab to show it, the other one would be open unseen.
  expect([tabs(), panes(), $focusedStoredSessionId.get()]).toEqual([[], [['workspace']], 'next'])

  // Where the canvas stays split it has its tab, in the pane that is left.
  beside('more')
  act(() => openSessionTile('stacked', 'center', 'session-tile:more'))
  act(() => openSessionTile('below', 'bottom', 'session-tile:more'))
  closePane(0)
  await waitFor(() => expect($selectedStoredSessionId.get()).toBe('more'))
  expect(panes()).toEqual([['workspace', 'session-tile:stacked'], ['session-tile:below']])
  expect($focusedStoredSessionId.get()).toBe('more')
})

it('takes a page that was open in the pane to the other one', () => {
  beside('next')
  act(() => page('route-tile:/skills', 'session-tile:next'))
  act(() => tree.revealTreePane('session-tile:next'))
  closePane(1)
  expect([tabs(), panes()]).toEqual([[], [['workspace', 'route-tile:/skills']]])
  expect($focusedStoredSessionId.get()).toBe('open')
})

describe('a chat that was never sent, whose only row in the list is its tab’s,', () => {
  const listed = () => collectCurrentProvisionalChats('Untitled').map(row => row.id)
  const type = (id: null | string, text: string) => act(() => stashSessionDraft(id, text, []))

  beforeEach(() => $unlistedSessionOwnerRows.set([makeSessionInfo({ id: 'unsent', message_count: 0, title: null })]))
  afterEach(() => {
    type('unsent', '')
    type(null, '')
    $freshDraftReady.set(false)
    $unlistedSessionOwnerRows.set([])
  })

  it('goes on being listed with what was typed in it, and closes with nothing in it', () => {
    beside('unsent')
    act(() => openSessionTile('next', 'center', 'session-tile:unsent'))
    type('unsent', 'Half a thought')
    closePane(1)
    expect([tabs(), panes()]).toEqual([['unsent'], [['workspace', 'session-tile:unsent']]])
    expect([listed(), $focusedStoredSessionId.get()]).toEqual([['unsent'], 'open'])

    beside('unsent')
    type('unsent', '')
    closePane(1)
    expect([tabs(), panes(), listed()]).toEqual([[], [['workspace']], []])
  })

  it('stays open as the pane beside it, main’s, closes', () => {
    beside('unsent')
    type('unsent', 'Half a thought')
    closePane(0)
    expect([tabs(), panes()]).toEqual([['unsent'], [['workspace', 'session-tile:unsent']]])
    expect([listed(), $focusedStoredSessionId.get()]).toEqual([['unsent'], 'unsent'])
  })

  it('stays in main behind the chat beside it, as main’s pane closes', async () => {
    act(() => void router('/'))
    await waitFor(() => expect($selectedStoredSessionId.get()).toBeNull())
    act(() => $freshDraftReady.set(true))
    type(null, 'Half a thought')
    beside('next')
    act(() => openSessionTile('stacked', 'center', 'session-tile:next'))
    closePane(0)
    expect([tabs(), panes()]).toEqual([['next'], [['workspace', 'session-tile:next']]])
    expect([listed(), $focusedStoredSessionId.get()]).toEqual([[NEW_SESSION_DRAFT_ID], 'next'])
    expect(takeSessionDraft(null).text).toBe('Half a thought')
  })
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
