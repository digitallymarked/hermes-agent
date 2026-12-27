/** The Inbox has one chat open at a time, and no tabs to say that there are more. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { HashRouter, type NavigateFunction, useLocation, useNavigate } from 'react-router'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { paneMirror } from '@/app/chat/pane-mirror'
import { BranchForkMarker } from '@/components/assistant-ui/thread/fork-marker'
import * as model from '@/components/pane-shell/tree/model'
import { registerUntabbedPanes } from '@/components/pane-shell/tree/pane-handlers'
import * as tree from '@/components/pane-shell/tree/store'
import { resetTabOpenersForTests } from '@/components/pane-shell/tree/tab-opener'
import { setWorkspaceScope } from '@/components/pane-shell/workspace-scope'
import { registry } from '@/contrib/registry'
import { createClientSessionState } from '@/lib/chat-runtime'
import { isMacPlatform } from '@/lib/platform'
import { host } from '@/sdk'
import { $inboxProject, $inboxSidebarChoice, setInboxSidebar } from '@/store/chat-inbox'
import { $defaultProfileRoute } from '@/store/default-profile'
import { $freshSessionRequest, $newChatRoute } from '@/store/profile'
import { $selectedStoredSessionId, $sessionResumeRequest, setSelectedStoredSessionId } from '@/store/session'
import { $focusedStoredSessionId } from '@/store/session-focus'
import {
  $sessionTiles,
  $workingSessionIds,
  clearAllSessionStates,
  closeSessionTile,
  openSessionTile,
  publishSessionState,
  saveTiles
} from '@/store/session-states'
import { setPortalPreferred } from '@/store/shell-variant'
import { claimSimplifiedNewSession } from '@/store/simplified-new-session'
import { makeSessionInfo } from '@/test/session-info'

import { closeActiveTab } from './chat/close-tab'
import { openNewSessionTab, openNewSessionTabFor, stackNewChat } from './chat/new-session-tab'
import { stackSessionTilesIntoMain } from './chat/session-tile'
import { InboxNewChatCommand } from './chat/sidebar/inbox/inbox-new-chat'
import { $inboxSelection, clearInboxSelection, startInboxPicking } from './chat/sidebar/inbox/inbox-selection'
import { useKeybinds } from './hooks/use-keybinds'
import { openSession, openSessionFromPicker, openSessionIntentFromModifiers } from './open-session'
import { chatsWithoutTab } from './redesign/portal-zone-stripless'
import { routeSessionId } from './routes'
import { useSessionHistoryReplay } from './shell/session-history'
import { StableNavigateProvider } from './stable-navigate'

const studio = { connectionId: 'studio', profile: 'default' }
const bot = { ownerRoute: studio, workspaceMode: 'bots', workspaceOwnerKey: 'studio::default' } as const

const fork = {
  forkAfterRowId: 1,
  forkMessageCount: null,
  ownerRoute: studio,
  parentId: 'next',
  parentTitle: 'Parent',
  startedAt: 1
}

const commands = {
  archiveSelectedSession: vi.fn(),
  openNewSessionTab: vi.fn(),
  requestGateway: vi.fn(),
  startFreshSession: vi.fn(),
  toggleCommandCenter: vi.fn(),
  toggleSelectedPin: vi.fn()
}

let router: NavigateFunction

/** The window's router and keys, and main, which has the chat that the route names. */
function Router() {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  useSessionHistoryReplay(navigate)
  useKeybinds(commands)
  useEffect(() => void (router = navigate), [navigate])
  useEffect(() => setSelectedStoredSessionId(routeSessionId(pathname)), [pathname])

  return null
}

const press = (init: KeyboardEventInit) =>
  act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })))

const pressMod = (code: string, key: string, init?: KeyboardEventInit) =>
  press({ code, ctrlKey: !isMacPlatform(), key, metaKey: isMacPlatform(), ...init })

const pressTab = (slot: number) => pressMod(`Digit${slot}`, String(slot))
const reopenTab = () => pressMod('KeyT', 'T', { shiftKey: true })

const onScreen = () => $focusedStoredSessionId.get()
/** The pane that the chats' column shows. */
const inFront = () => tree.displayedPaneInGroup(model.findGroupOfPane(tree.$layoutTree.get()!, 'workspace')!)
const tabs = () => $sessionTiles.get().map(tile => tile.storedSessionId)

const standIns: (() => void)[] = []

/** Docks a pane that is no session's at main, for the length of the test. */
function standIn(id: string, pos: 'center' | 'right') {
  const data = { dock: { pane: 'workspace', pos }, placement: 'main' }
  standIns.push(registry.register({ area: 'panes', data, id, render: () => null, title: id }))
}

/** Opens a chat as a click in the list does. */
async function openFromList(id: string) {
  act(() => openSession(id, router, 'sidebar'))
  await waitFor(() => expect(onScreen()).toBe(id))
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

afterAll(() => registerUntabbedPanes())

beforeEach(async () => {
  setPortalPreferred(true)
  setInboxSidebar(true)
  tree.declareDefaultTree(model.group(['workspace'], { active: 'workspace', id: 'main' }))
  window.history.replaceState(null, '', '/#/')
  render(
    <HashRouter>
      <StableNavigateProvider>
        <Router />
        <InboxNewChatCommand />
        <BranchForkMarker fork={fork} />
      </StableNavigateProvider>
    </HashRouter>
  )
  await openFromList('open')
})

afterEach(() => {
  cleanup()
  act(() => {
    saveTiles([])
    standIns.splice(0).forEach(dispose => dispose())
  })
  clearAllSessionStates()
  tree.$layoutTree.set(null)
  tree.$activeTreeGroup.set(null)
  $sessionResumeRequest.set(null)
  $inboxSidebarChoice.set(null)
  setPortalPreferred(false)
})

const picked = (event?: { metaKey: boolean }) =>
  openSessionFromPicker('next', router, openSessionIntentFromModifiers(event, 'stack'))

const doors = [
  { door: 'the command palette', open: () => picked() },
  { door: 'the command palette with ⌘', open: () => picked({ metaKey: true }) },
  {
    door: 'a notification',
    open: () => openSession('next', router, 'stack', { ownerRoute: studio, workspaceMode: 'sessions' }),
    owner: studio
  },
  // From outside the router (directive-text.tsx).
  { door: 'a link in a chat', open: () => openSession('next', () => undefined, 'tab') },
  {
    door: 'a branch’s link to its parent, with ⌘',
    open: () =>
      void fireEvent.click(screen.getByRole('button', { name: 'Open parent chat: Parent' }), { metaKey: true }),
    owner: studio
  }
]

describe.each(doors)('a chat opened from $door', ({ open, owner }) => {
  it('takes the place of the open one, whose turn goes on, and Back returns to that', async () => {
    publishSessionState('rt-open', { ...createClientSessionState('open'), busy: true })
    act(open)
    await waitFor(() => expect(onScreen()).toBe('next'))
    expect(tabs()).toEqual([])
    expect($workingSessionIds.get()).toEqual(['open'])
    // The route names the chat alone, and another gateway can have one by the same id.
    expect($sessionResumeRequest.get()?.ownerRoute).toEqual(owner)

    act(() => void router(-1))
    await waitFor(() => expect(onScreen()).toBe('open'))
  })

  it('is a tab beside it with the Inbox off', async () => {
    setInboxSidebar(false)
    act(open)
    await waitFor(() => expect(onScreen()).toBe('next'))
    expect(tabs()).toEqual(['next'])
    expect($selectedStoredSessionId.get()).toBe('open')
  })
})

it('a bot’s chat opens over the open one as it did, and a chat picked from there takes the place of both', async () => {
  act(() => openSession('bot-chat', router, 'tab', bot))
  await waitFor(() => expect(onScreen()).toBe('bot-chat'))
  expect(tabs()).toEqual(['bot-chat'])

  act(() => picked())
  await waitFor(() => expect(onScreen()).toBe('next'))
  expect(tabs()).toEqual(['bot-chat'])
  expect($selectedStoredSessionId.get()).toBe('next')

  act(() => void router(-1))
  await waitFor(() => expect(onScreen()).toBe('bot-chat'))
})

describe('tabs from before the Inbox', () => {
  const load = vi.fn()
  const closeTab = () => {
    const asked = $freshSessionRequest.get()
    let done = false
    act(() => void (done = closeActiveTab(load)))

    return { blank: $freshSessionRequest.get() - asked, done }
  }

  beforeEach(() => {
    load.mockClear()
    act(() => {
      setInboxSidebar(false)
      openSessionTile('old-1', 'center')
      openSessionTile('old-2', 'center')
      setInboxSidebar(true)
    })
    expect(tabs()).toEqual(['old-1', 'old-2'])
    // They are from an earlier start, and a window that starts knows no openers.
    resetTabOpenersForTests()
  })

  it('⌘W leaves a blank chat and brings none of them up; with the Inbox off they are there again', () => {
    expect(closeTab()).toEqual({ blank: 1, done: true })
    expect([load.mock.calls, tabs(), inFront()]).toEqual([[], ['old-1', 'old-2'], 'workspace'])

    setInboxSidebar(false)
    closeTab()
    expect(load.mock.calls.map(([id]) => id)).toEqual(['old-1'])
  })

  it('one opened from the list is left by ⌘W like any other chat, and stays', async () => {
    await openFromList('old-1')
    expect(inFront()).toBe('session-tile:old-1')
    expect(closeTab()).toEqual({ blank: 1, done: true })
    expect([load.mock.calls, tabs(), inFront()]).toEqual([[], ['old-1', 'old-2'], 'workspace'])
  })

  it('one opened over a blank chat uncovers that, with what was typed there', async () => {
    act(() => void router('/'))
    await waitFor(() => expect($selectedStoredSessionId.get()).toBeNull())
    await openFromList('old-1')
    expect(closeTab()).toEqual({ blank: 0, done: true })
    expect([tabs(), inFront()]).toEqual([['old-1', 'old-2'], 'workspace'])
    expect(closeTab().done).toBe(false)
  })

  it('⌘W closes a bot’s chat, and the one under it comes up, not one of them', async () => {
    act(() => openSession('bot-chat', router, 'tab', bot))
    await waitFor(() => expect(onScreen()).toBe('bot-chat'))
    expect(closeTab()).toEqual({ blank: 0, done: true })
    expect([tabs(), onScreen()]).toEqual([['old-1', 'old-2'], 'open'])
  })

  it('⌘W closes a bot’s chat that was in front at the last quit, and main’s comes up, not one of them', async () => {
    act(() => openSession('bot-chat', router, 'tab', bot))
    await waitFor(() => expect(onScreen()).toBe('bot-chat'))
    resetTabOpenersForTests()
    expect(closeTab()).toEqual({ blank: 0, done: true })
    expect([tabs(), onScreen()]).toEqual([['old-1', 'old-2'], 'open'])
  })

  it('one that goes while it is open, archived or deleted, leaves main’s chat, not another of them', async () => {
    await openFromList('old-2')
    act(() => closeSessionTile('old-2'))
    expect([tabs(), onScreen()]).toEqual([['old-1'], 'open'])
  })

  it('beside another chat each column shows its tabs again, and ⌘W closes the one in front', () => {
    act(() => openSessionTile('beside', 'right'))
    act(() => tree.revealTreePane('session-tile:old-2'))
    expect(closeTab()).toEqual({ blank: 0, done: true })
    expect(tabs()).toEqual(['old-1', 'beside'])
  })

  it('beside a group chat they are there again too, for ⌘W and for the number keys', () => {
    standIn('plugin-workspace:hermes-bots:group:crew', 'right')
    pressTab(2)
    expect(inFront()).toBe('session-tile:old-1')
    expect(closeTab()).toEqual({ blank: 0, done: true })
    expect(tabs()).toEqual(['old-2'])
  })

  it('⌘1 to ⌘9 and ⌃Tab bring none of them up, and a page in the same column keeps its number', () => {
    for (const key of [() => pressTab(2), () => pressTab(3), () => press({ code: 'Tab', ctrlKey: true, key: 'Tab' })]) {
      key()
      expect(inFront()).toBe('workspace')
    }

    standIn('route-tile:/skills', 'center')
    pressTab(2)
    expect(inFront()).toBe('route-tile:/skills')
  })

  it('a layout reset gathers them under main’s chat', () => {
    const release = tree.registerLayoutResetHandler(stackSessionTilesIntoMain)
    act(tree.resetLayoutTree)
    expect([tabs(), inFront()]).toEqual([['old-1', 'old-2'], 'workspace'])
    release()
  })

  it('⌘⇧T opens a closed one in the place of the open chat, and Back returns to that', async () => {
    act(() => closeSessionTile('old-1'))
    reopenTab()
    await waitFor(() => expect(onScreen()).toBe('old-1'))
    expect([tabs(), $selectedStoredSessionId.get()]).toEqual([['old-2'], 'old-1'])

    act(() => void router(-1))
    await waitFor(() => expect(onScreen()).toBe('open'))
  })
})

it('⌘⇧T brings a bot’s chat back over the open one, where ⌘W closed it', async () => {
  act(() => openSession('bot-chat', router, 'tab', bot))
  await waitFor(() => expect(onScreen()).toBe('bot-chat'))
  act(() => void closeActiveTab())
  expect([tabs(), onScreen()]).toEqual([[], 'open'])

  reopenTab()
  expect([tabs(), onScreen(), $selectedStoredSessionId.get()]).toEqual([['bot-chat'], 'bot-chat', 'open'])
})

describe('a new chat', () => {
  const startNewChat = vi.fn(() => true)
  const openTile = vi.fn(async () => undefined)
  const calls = () => [startNewChat.mock.calls.length, openTile.mock.calls.length]
  let release: () => void

  beforeEach(() => {
    vi.clearAllMocks()
    release = claimSimplifiedNewSession(startNewChat)
  })

  afterEach(() => {
    release()
    clearInboxSelection()
    $inboxProject.set(null)
    $defaultProfileRoute.set(null)
    $newChatRoute.set(null)
  })

  it.each([
    { how: '⌘T', ask: () => openNewSessionTab(openTile) },
    { how: 'New chat dropped onto the open one', ask: () => openNewSessionTabFor(openTile, { anchor: 'workspace' }) }
  ])('by $how is the New chat of the sidebar, in the place of the open chat', ({ ask }) => {
    act(ask)
    expect(calls()).toEqual([1, 0])

    setInboxSidebar(false)
    act(ask)
    expect(calls()).toEqual([1, 1])
  })

  it.each([
    { how: '⌘T', ask: () => openNewSessionTab(openTile) },
    { how: '⌘N', ask: () => void pressMod('KeyN', 'n') }
  ])('by $how is that too while the sidebar is put away, as in a narrow window', ({ ask }) => {
    release()
    const asked = $freshSessionRequest.get()
    act(() => $defaultProfileRoute.set(studio))
    $inboxProject.set({ owner: studio, projectId: 'p1' })
    startInboxPicking({ key: 'picked', kind: 'open', row: makeSessionInfo({ id: 'picked' }) })

    act(ask)
    expect(openTile).not.toHaveBeenCalled()
    expect(commands.startFreshSession).not.toHaveBeenCalled()
    expect([$freshSessionRequest.get() - asked, $newChatRoute.get()]).toEqual([1, studio])
    expect([$inboxProject.get(), $inboxSelection.get().chats.size]).toEqual([null, 0])
  })

  describe('that names its agent', () => {
    const writer = { connectionId: 'studio', mode: 'remote' as const, profile: 'writer', targetProfile: 'writer' }
    const ask = () =>
      act(() => void host.newChat(writer, { workspaceMode: 'bots', workspaceOwnerKey: 'studio::writer' }))

    beforeEach(() => {
      $newChatRoute.set(null)
      tree.$newSessionTabAction.set(() => openNewSessionTab(openTile))
    })

    afterEach(() => {
      tree.$newSessionTabAction.set(null)
      setWorkspaceScope('sessions')
    })

    it('starts with that agent in the place of the open chat', () => {
      ask()
      expect([calls(), $newChatRoute.get()]).toEqual([[0, 0], writer])
    })

    it.each([
      { where: 'beside another chat', when: () => openSessionTile('beside', 'right') },
      { where: 'with the Inbox off', when: () => setInboxSidebar(false) }
    ])('starts with that agent as a tab $where', ({ when }) => {
      act(when)
      ask()
      expect(calls()).toEqual([0, 1])
      expect(openTile).toHaveBeenCalledWith('center', expect.objectContaining({ route: writer }))
    })
  })

  it('dropped onto a page beside the chat opens there, where it has a tab', () => {
    standIn('route-tile:/skills', 'right')
    act(() => openNewSessionTabFor(openTile, { anchor: 'route-tile:/skills' }))
    expect(calls()).toEqual([0, 1])
  })

  it('in a folder, from ⌘K, ⌘O or the folder menu, starts in main, in the place of the open chat', () => {
    const askInFolder = () => stackNewChat(openTile, 'rt-open', { cwd: '/work' })
    expect([askInFolder(), calls()]).toEqual([false, [0, 0]])

    setInboxSidebar(false)
    expect(askInFolder()).toBe(true)
    expect(openTile).toHaveBeenCalledWith('center', { cwd: '/work', listed: false })
  })
})
