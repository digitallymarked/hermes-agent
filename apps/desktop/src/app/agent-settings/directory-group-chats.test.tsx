/**
 * Group chats on the Agents page. The one list of chats has none, so while it is the sidebar this page is where
 * they are seen, opened and created; with the sidebar by agent, which has its own, the page is as it was.
 *
 * Real room read, rows and menus; only the gateway transport, the create dialog and the room's own tab are stubbed.
 */
import { host } from '@hermes/plugin-sdk'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { RootTooltipProvider } from '@/components/ui/tooltip'
import { en } from '@/i18n/en'
import { queryClient } from '@/lib/query-client'
import {
  $canonicalGroupBindings,
  $disbandedGatewayRooms,
  $roomMenuAction,
  refreshGatewayGroupRooms
} from '@/plugins/hermes-bots/canonical-group-registry'
import { $groupChats } from '@/plugins/hermes-bots/group-chat'
import { openGroupChat } from '@/plugins/hermes-bots/group-chat-view'
import { botsText } from '@/plugins/hermes-bots/i18n'
import { $inboxSidebarChoice, setInboxSidebar } from '@/store/chat-inbox'
import { $seenGroupRooms } from '@/store/seen-group-rooms'
import { $connection, $gatewayState, $selectedStoredSessionId } from '@/store/session'
import { stubMenuDomApis } from '@/test/jsdom'

import type * as SimplifiedAgents from '../chat/sidebar/use-simplified-agents'
import type { SimplifiedAgent } from '../chat/sidebar/use-simplified-agents'
import { RouteTileContext } from '../overlays/overlay-view'
import { NEW_CHAT_ROUTE, PROFILES_ROUTE, sessionRoute } from '../routes'

import { AgentDirectory } from './directory'
import { agentDirectoryCopy } from './directory-copy'

const mode = vi.hoisted(() => ({ bots: true }))
const roster = vi.hoisted(() => ({ agents: [] as SimplifiedAgent[] }))

const dialog = vi.hoisted(() => ({
  props: null as null | { onClose: () => void; onCreated: (key: string, origin: 'key') => void }
}))

vi.mock('@/hooks/use-media-query', () => ({ matchesQuery: () => false, useMediaQuery: () => false }))
vi.mock('../chat/sidebar/use-fleet-roster', () => ({ useFleetRoster: () => {} }))
vi.mock('../chat/sidebar/simplified-bot-chat-row', () => ({ useBotModeLoaded: () => mode.bots }))
vi.mock('../chat/sidebar/use-simplified-agents', async original => ({
  ...(await original<typeof SimplifiedAgents>()),
  useSimplifiedAgents: () => ({ agents: roster.agents, owner: 'local' })
}))
vi.mock('@/plugins/hermes-bots/i18n', async original =>
  (await import('@/test/bots-screen-mocks')).botsI18nMock(original)
)
vi.mock('@/plugins/hermes-bots/group-chat-view', () => ({ disbandGroupChat: vi.fn(), openGroupChat: vi.fn() }))
vi.mock('@/plugins/hermes-bots/create-dialog', () => ({
  CreateGroupChatDialog: (props: NonNullable<typeof dialog.props>) => {
    dialog.props = props

    return <div role="dialog" />
  }
}))

const b = botsText()
const copy = agentDirectoryCopy('en')

const agent = (name: string): SimplifiedAgent => ({
  connectionId: 'local',
  gateway: 'This device',
  id: name,
  label: name,
  profile: name.toLowerCase()
})

const room = (name: string, id = name.toLowerCase().replaceAll(' ', '-')) => ({
  members: [],
  name,
  profile: 'default',
  room_id: id,
  updated_at: 1
})

const requestProfile = vi.spyOn(host, 'requestProfile')

/** The gateway's list of the group chats it holds. */
const answerWith = (...rooms: ReturnType<typeof room>[]) =>
  requestProfile.mockResolvedValue({ next_offset: null, rooms, unread_profiles: [] })

/** A group chat an older Desktop saved here, which no gateway lists. */
const keepClassicRoom = (name: string) =>
  $groupChats.set({
    [name]: {
      engine: 'desktop',
      log: [],
      members: ['research', 'writing'].map(member => ({ connectionId: 'local', name: member, sourceScoped: true })),
      roomId: 'classic',
      watermarks: {}
    }
  })

/** Where the window is, and its Back. */
function Window() {
  const { pathname } = useLocation()
  const navigate = useNavigate()

  return (
    <>
      <output aria-label="route">{pathname}</output>
      <button onClick={() => navigate(-1)} type="button">
        Back
      </button>
    </>
  )
}

function mount({ docked = false } = {}) {
  return render(
    <QueryClientProvider client={queryClient}>
      <RootTooltipProvider>
        <MemoryRouter initialEntries={['/earlier', PROFILES_ROUTE]}>
          <RouteTileContext value={docked}>
            <Routes>
              <Route element={<AgentDirectory onClose={vi.fn()} />} path={PROFILES_ROUTE} />
              <Route element={null} path="*" />
            </Routes>
          </RouteTileContext>
          <Window />
        </MemoryRouter>
      </RootTooltipProvider>
    </QueryClientProvider>
  )
}

const section = () => screen.findByRole('region', { name: b.roster.groupChats })
const route = () => screen.getByLabelText('route').textContent
const newGroupChat = () => screen.getByRole('button', { name: b.group.newTitle })
const settle = () => act(async () => {})

beforeEach(() => {
  stubMenuDomApis()
  mode.bots = true
  roster.agents = [agent('Research'), agent('Writing')]
  setInboxSidebar(true)
  $connection.set({ connectionId: 'local' } as never)
  $gatewayState.set('open')
  answerWith()
})

afterEach(() => {
  cleanup()
  queryClient.clear()
  dialog.props = null
  $inboxSidebarChoice.set(null)
  $connection.set(null)
  $gatewayState.set('idle')
  $selectedStoredSessionId.set(null)
  $groupChats.set({})
  $seenGroupRooms.set([])
  $canonicalGroupBindings.set({})
  $disbandedGatewayRooms.set(new Set())
  $roomMenuAction.set(null)
  vi.clearAllMocks()
})

it.each([
  ['the sidebar is the one by agent', () => setInboxSidebar(false)],
  ['Bot Mode is not loaded', () => void (mode.bots = false)]
])('has no group chats, and reads none, while %s', async (_case, turnOff) => {
  turnOff()
  answerWith(room('Launch crew'))
  mount()
  await settle()

  expect(screen.getByRole('button', { name: 'Research · This device' })).toBeTruthy()
  expect(screen.queryByText(b.roster.groupChats)).toBeNull()
  expect(screen.queryByRole('button', { name: b.group.newTitle })).toBeNull()
  expect(requestProfile).not.toHaveBeenCalled()
})

it('never says there are none while the first read is still out', async () => {
  let answer: (page: unknown) => void = () => undefined
  requestProfile.mockImplementation(() => new Promise(resolve => (answer = resolve)))
  mount()
  const groups = await section()

  expect(within(groups).getByRole('status').textContent).toBe(b.canonical.loadingGroups)
  expect(within(groups).queryByText(b.canonical.emptyGroups)).toBeNull()

  await act(async () => answer({ next_offset: null, rooms: [], unread_profiles: [] }))
  expect(await within(groups).findByText(b.canonical.emptyGroups)).toBeTruthy()
  expect(within(groups).queryByRole('status')).toBeNull()
})

it('has the first group chat one labelled button away, and hands focus back when it is not made', async () => {
  mount()
  await within(await section()).findByText(b.canonical.emptyGroups)
  expect(newGroupChat().textContent).toBe(b.group.newTitle)

  fireEvent.click(newGroupChat())
  expect(screen.getByRole('dialog')).toBeTruthy()

  act(() => dialog.props?.onClose())
  expect(screen.queryByRole('dialog')).toBeNull()
  await waitFor(() => expect(window.document.activeElement).toBe(newGroupChat()))
  expect(route()).toBe(PROFILES_ROUTE)
})

it('opens the group chat that was just made, over the chat this window has', async () => {
  $selectedStoredSessionId.set('chat-1')
  mount()
  await section()
  fireEvent.click(newGroupChat())

  act(() => {
    dialog.props?.onClose()
    dialog.props?.onCreated('canonical:local:default:new', 'key')
  })
  expect(route()).toBe(sessionRoute('chat-1'))
  expect(openGroupChat).toHaveBeenCalledExactlyOnceWith('canonical:local:default:new', 'key')
})

it('lists both kinds of group chat apart from the agents, and counts them', async () => {
  answerWith(room('Launch crew'), room('Field notes'))
  keepClassicRoom('Old desk')
  mount()
  const groups = await section()
  await within(groups).findByRole('button', { name: 'Launch crew' })

  expect(within(groups).getByRole('heading', { name: b.roster.groupChats }).parentElement?.textContent).toContain('3')
  expect(within(groups).getByRole('button', { name: 'Field notes' })).toBeTruthy()
  expect(within(groups).getByRole('button', { name: /^Old desk/ })).toBeTruthy()
  // Each row's menu is a button of its own, with a name.
  expect(within(groups).getAllByRole('button', { name: en.sidebar.row.sessionActions })).toHaveLength(3)
  expect(within(groups).queryByRole('button', { name: /This device/ })).toBeNull()
})

it('goes to the chat to open a group chat, and Back comes home to this page', async () => {
  $selectedStoredSessionId.set('chat-1')
  answerWith(room('Launch crew'))
  mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Launch crew' }))

  expect(openGroupChat).toHaveBeenCalledExactlyOnceWith('canonical:local:default:launch-crew', 'key')
  expect(route()).toBe(sessionRoute('chat-1'))
  expect(screen.queryByRole('region', { name: b.roster.groupChats })).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  expect(route()).toBe(PROFILES_ROUTE)
  expect(await screen.findByRole('button', { name: 'Launch crew' })).toBeTruthy()
})

it('opens one from its menu the same way, on a new chat when none is open', async () => {
  keepClassicRoom('Old desk')
  mount()
  const groups = await section()
  fireEvent.keyDown(within(groups).getByRole('button', { name: en.sidebar.row.sessionActions }), { key: 'Enter' })
  fireEvent.click(await screen.findByRole('menuitem', { name: b.canonical.openGroup }))

  expect(openGroupChat).toHaveBeenCalledExactlyOnceWith('Old desk', 'name')
  expect(route()).toBe(NEW_CHAT_ROUTE)
})

it('hands Rename on to the group chat it opens, though this page is gone by then', async () => {
  answerWith(room('Launch crew'))
  mount()
  fireEvent.contextMenu(await screen.findByRole('button', { name: 'Launch crew' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: en.fileMenu.renameTitle }))

  expect(openGroupChat).toHaveBeenCalledExactlyOnceWith('canonical:local:default:launch-crew', 'key')
  await waitFor(() =>
    expect($roomMenuAction.get()).toEqual({ action: 'rename', key: 'canonical:local:default:launch-crew' })
  )
  expect(route()).toBe(NEW_CHAT_ROUTE)
})

it('stays where it is when it is docked beside the chat the group chat opens in', async () => {
  $selectedStoredSessionId.set('chat-1')
  answerWith(room('Launch crew'))
  mount({ docked: true })
  fireEvent.click(await screen.findByRole('button', { name: 'Launch crew' }))

  expect(openGroupChat).toHaveBeenCalledExactlyOnceWith('canonical:local:default:launch-crew', 'key')
  expect(route()).toBe(PROFILES_ROUTE)
})

it('says a failed read failed, and lists them once a retry is answered', async () => {
  requestProfile.mockRejectedValue(new Error('offline'))
  mount()
  const groups = await section()
  expect(await within(groups).findByText(copy.groupChatsFailed)).toBeTruthy()
  expect(within(groups).queryByText(b.canonical.emptyGroups)).toBeNull()

  let answer: (page: unknown) => void = () => undefined
  requestProfile.mockImplementation(() => new Promise(resolve => (answer = resolve)))
  fireEvent.click(within(groups).getByRole('button', { name: en.common.retry }))
  await act(() => new Promise(resolve => setTimeout(resolve)))
  expect(within(groups).queryByText(b.canonical.emptyGroups)).toBeNull()
  expect(within(groups).getByText(copy.groupChatsFailed)).toBeTruthy()

  await act(async () => answer({ next_offset: null, rooms: [room('Launch crew')], unread_profiles: [] }))
  expect(await within(groups).findByRole('button', { name: 'Launch crew' })).toBeTruthy()
  expect(within(groups).queryByText(copy.groupChatsFailed)).toBeNull()
})

it('says so when one agent’s group chats could not be read, and lists the rest', async () => {
  requestProfile.mockResolvedValue({ next_offset: null, rooms: [], unread_profiles: ['ops'] })
  mount()
  const groups = await section()
  expect(await within(groups).findByText(copy.groupChatsFailed)).toBeTruthy()
  expect(within(groups).queryByText(b.canonical.emptyGroups)).toBeNull()

  requestProfile.mockResolvedValue({ next_offset: null, rooms: [room('Launch crew')], unread_profiles: ['ops'] })
  fireEvent.click(within(groups).getByRole('button', { name: en.common.retry }))
  expect(await within(groups).findByRole('button', { name: 'Launch crew' })).toBeTruthy()
  expect(within(groups).getByText(copy.groupChatsFailed)).toBeTruthy()
})

/** The gateway gives no list of every agent's group chats, but answers with the active agent's own. */
const failHostWide = (error: Error, ...rooms: ReturnType<typeof room>[]) =>
  requestProfile.mockImplementation(async (_route, method) => {
    if (method === 'groups.list_all') {
      throw error
    }

    return { next_offset: null, rooms }
  })

it('takes the active agent’s list for no more than that while everyone’s fails, and keeps those it knows', async () => {
  failHostWide(new Error('timed out'))
  mount()
  const groups = await section()
  expect(await within(groups).findByText(copy.groupChatsFailed)).toBeTruthy()
  expect(within(groups).queryByText(b.canonical.emptyGroups)).toBeNull()

  answerWith(room('Launch crew'), { ...room('Field notes'), profile: 'ops' })
  fireEvent.click(within(groups).getByRole('button', { name: en.common.retry }))
  const known = () => ['Launch crew', 'Field notes'].map(name => within(groups).queryByRole('button', { name }))
  await waitFor(() => expect(known()).not.toContain(null))
  expect(within(groups).queryByRole('alert')).toBeNull()

  // Later both reads fail, or this one alone.
  for (const fail of [
    () => requestProfile.mockRejectedValue(new Error('offline')),
    () => failHostWide(new Error('timed out'), room('Launch crew'))
  ]) {
    answerWith(room('Launch crew'), { ...room('Field notes'), profile: 'ops' })
    await act(async () => refreshGatewayGroupRooms())
    await waitFor(() => expect(within(groups).queryByRole('alert')).toBeNull())
    fail()
    await act(async () => refreshGatewayGroupRooms())
    expect(await within(groups).findByText(copy.groupChatsFailed)).toBeTruthy()
    expect(known()).not.toContain(null)
  }
})

it.each([
  ['predates the list of everyone’s', Object.assign(new Error('unknown method: groups.list_all'), { code: -32601 })],
  ['has that for no connection to one agent', Object.assign(new Error('permission_denied'), { code: 4001 })]
])('goes by the active agent’s list, and says no more of it, at a gateway that %s', async (_case, error) => {
  failHostWide(error)
  mount()
  const groups = await section()
  expect(await within(groups).findByText(b.canonical.emptyGroups)).toBeTruthy()
  expect(within(groups).queryByRole('alert')).toBeNull()
})

it('searches agents and group chats together once either list outgrows a glance', async () => {
  answerWith(...Array.from({ length: 12 }, (_, index) => room(`Crew ${index + 1}`)), room('Research desk'))
  mount()
  await screen.findByRole('button', { name: 'Crew 12' })
  const search = screen.getByRole('textbox', { name: b.roster.search })

  fireEvent.change(search, { target: { value: 'research' } })
  expect(screen.getByRole('button', { name: 'Research · This device' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Writing · This device' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Research desk' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Crew 1' })).toBeNull()

  // Nothing here has that name: the section goes, as an agents' section would, and never claims there are none.
  fireEvent.change(search, { target: { value: 'writing' } })
  expect(screen.queryByRole('region', { name: b.roster.groupChats })).toBeNull()
  expect(screen.queryByText(b.canonical.emptyGroups)).toBeNull()

  // A search that left either list short keeps its field.
  expect(screen.getByRole('textbox', { name: b.roster.search })).toBe(search)
})
