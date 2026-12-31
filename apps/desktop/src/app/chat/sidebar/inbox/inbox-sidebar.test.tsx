import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { StableNavigateProvider } from '@/app/stable-navigate'
import { NotificationStack } from '@/components/notifications'
import { SidebarProvider } from '@/components/ui/sidebar'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import { createClientSessionState } from '@/lib/chat-runtime'
import { agentSidebarKey } from '@/store/agent-sidebar-preferences'
import { resetArchiveUndoHistory, undoLastArchive } from '@/store/archive-undo'
import { clearSessionDraft, stashSessionDraft, takeSessionDraft } from '@/store/composer'
import { $connectionsRegistry } from '@/store/connection-registry-state'
import { DRAFT_CHOICES_STORAGE_KEY } from '@/store/inbox-drafts'
import { $inboxSidebar, $settledShelfOpen, $workingDockOpen } from '@/store/inbox-view'
import {
  $pinnedSessionIds,
  $sidebarStatusFilter,
  SESSION_SEARCH_FOCUS_EVENT,
  setSidebarShowArchived
} from '@/store/layout'
import { $notifications, clearNotifications } from '@/store/notifications'
import {
  $pendingPortalProjectForNewChat,
  $portalAgentProjects,
  armPortalProjectNewChat,
  clearPendingPortalProjectNewChat
} from '@/store/portal-projects'
import { $freshSessionRequest, $freshSessionRequestOptions, $profiles } from '@/store/profile'
import {
  $gatewayState,
  $selectedStoredSessionId,
  $sessions,
  $sessionsLoading,
  $unreadFinishedSessionIds
} from '@/store/session'
import { SETTLED_STORAGE_KEY, settledKey, UNPINNED_STORAGE_KEY } from '@/store/session-settled'
import { $sessionTiles, clearAllSessionStates, publishSessionState } from '@/store/session-states'
import { $unreadFinishedMarkers } from '@/store/session-unread'
import { setPortalPreferred } from '@/store/shell-variant'
import { $archivedSessions } from '@/store/sidebar-archive'
import { $subagentsBySession } from '@/store/subagents'
import { stubMenuDomApis, stubResizeObserver } from '@/test/jsdom'
import { makeSessionInfo } from '@/test/session-info'
import type { SessionInfo } from '@/types/hermes'

import { resetPortalSidebarFilters } from '../portal/portal-filter-menu'

import { InboxSidebar } from './inbox-sidebar'

vi.mock('@/plugins/hermes-bots/i18n', async original =>
  (await import('@/test/bots-screen-mocks')).botsI18nMock(original)
)

const { document, hermesDesktop } = window
const noop = () => {}
const onResumeSession = vi.fn()
const wrote = vi.fn<(path: string) => void>()
/** Settled chats that no list here has loaded: the gateway lists them among its open ones. */
let elsewhere: SessionInfo[] = []
let archive: SessionInfo[] = []
let hits: object[] = []

const chat = (id: string, title: string, last_active: number, extra: Partial<SessionInfo> = {}) =>
  makeSessionInfo({
    id,
    last_active,
    message_count: 1,
    profile: 'default',
    project_id: null,
    started_at: 50,
    title,
    ...extra
  })

/** Settle a chat `at` a time, as an earlier launch left it. */
function settled(row: SessionInfo, at: number) {
  const book = JSON.parse(localStorage.getItem(SETTLED_STORAGE_KEY) ?? '{}')
  book[settledKey(row)] = { active: row.last_active, at, count: row.message_count, n: at, row }
  storeBook(JSON.stringify(book))
  elsewhere.push(row)
}

function storeBook(text: string) {
  localStorage.setItem(SETTLED_STORAGE_KEY, text)
  window.dispatchEvent(new StorageEvent('storage', { key: SETTLED_STORAGE_KEY }))
}

const settledIds = () =>
  Object.values(JSON.parse(localStorage.getItem(SETTLED_STORAGE_KEY) ?? '{}') as Record<string, { row: SessionInfo }>)
    .map(({ row }) => row.id)
    .sort()

async function api({ method = 'GET', path }: { method?: string; path: string }) {
  const url = new URL(path, 'http://gateway')
  const id = url.pathname.split('/')[3] ?? ''

  if (method !== 'GET') {
    wrote(path)
  }

  if (url.pathname === '/api/sessions/search') {
    return { results: hits }
  }

  if (url.searchParams.get('archived') === 'only') {
    return { sessions: archive, total: archive.length }
  }

  if (url.pathname === '/api/profiles/sessions') {
    const sessions = [...$sessions.get(), ...elsewhere].toSorted((a, b) => b.last_active - a.last_active)

    return { sessions, total: sessions.length }
  }

  return {
    exists: true,
    results: [],
    runtime_generation: 0,
    runtime_revision: 0,
    session_id: id,
    sessions: [],
    total: 0
  }
}

const owner = { connectionId: null, profile: 'default' }

const mount = () =>
  render(
    <MemoryRouter>
      <StableNavigateProvider>
        <RootTooltipProvider>
          <SidebarProvider>
            <InboxSidebar
              currentView="chat"
              onArchiveSession={noop}
              onBranchSession={noop}
              onDeleteSession={noop}
              onLoadMoreSessions={noop}
              onManageCronJob={noop}
              onNavigate={noop}
              onNewSessionInWorkspace={noop}
              onNewSessionSplit={noop}
              onResumeSession={onResumeSession}
              onRetrySessions={noop}
              onTriggerCronJob={async () => {}}
            />
            <NotificationStack />
          </SidebarProvider>
        </RootTooltipProvider>
      </StableNavigateProvider>
    </MemoryRouter>
  )

const row = (title: string) => screen.getByText(title, { selector: '.portal-session-title' })
const drawer = () => screen.queryByRole('region', { name: 'Settled' })
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
const pick = (title: string) => fireEvent.click(row(title), { metaKey: true })
const pickTo = (title: string) => fireEvent.click(row(title), { shiftKey: true })
const picked = () =>
  [...document.querySelectorAll('[data-picked] .portal-session-title')].map(title => title.textContent)
const openMenu = async (title: string) => {
  fireEvent.contextMenu(row(title))

  return screen.findByRole('menu')
}
const itemsOf = (menu: HTMLElement) =>
  within(menu)
    .getAllByRole('menuitem')
    .map(item => item.textContent)
/** Right-click a chat and choose an item. */
const chooseIn = async (title: string, name: string) => {
  fireEvent.click(within(await openMenu(title)).getByRole('menuitem', { name }))
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
}
/** What a screen reader is told of the selection. */
const saidOfPicks = () => document.querySelector('.portal-inbox-content > [role=status]')?.textContent
const titles = () => [...document.querySelectorAll('.portal-session-title')].map(title => title.textContent)
const filters = () => screen.getByRole('button', { name: 'Filters' })

/** The funnel's menu. */
async function openFilters() {
  fireEvent.pointerDown(filters(), { button: 0, ctrlKey: false })

  return screen.findByRole('menu', { name: 'Filters' })
}

/** The projects, under the funnel's menu; `shown` is what its row says now. */
async function openProjects(shown = 'All projects') {
  fireEvent.click(within(await openFilters()).getByRole('menuitem', { name: shown }))

  return screen.findByRole('menu', { name: shown })
}

const choose = (menu: HTMLElement, name: string) => fireEvent.click(within(menu).getByRole('menuitemradio', { name }))

beforeEach(() => {
  stubMenuDomApis()
  stubResizeObserver()
  window.hermesDesktop = { ...hermesDesktop, api: vi.fn(api) } as never
  setPortalPreferred(true)
  $inboxSidebar.set(true)
  $settledShelfOpen.set(true)
  $workingDockOpen.set(true)
  $gatewayState.set('open')
  $sessionsLoading.set(false)
  $profiles.set([{ name: 'default' }] as never)
  $portalAgentProjects.set({
    [agentSidebarKey(owner)]: {
      projects: [
        { createdAt: 1, id: 'web', name: 'Website' },
        { createdAt: 2, id: 'app', name: 'Mobile app' }
      ],
      sessionProject: { header: 'web', notes: 'web', icon: 'app' }
    }
  } as never)
  $sessions.set([
    chat('trip', 'Plan the trip', 400),
    chat('header', 'Fix the header', 300),
    chat('notes', 'Write the notes', 200),
    chat('icon', 'Draw the icon', 100)
  ])
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  clearNotifications()
  clearAllSessionStates()
  $subagentsBySession.set({})
  $sessionTiles.set([])
  $unreadFinishedSessionIds.set([])
  $unreadFinishedMarkers.set({})
  resetArchiveUndoHistory()
  localStorage.removeItem(DRAFT_CHOICES_STORAGE_KEY)
  ;['__new__:a', '__new__:b', 'tab'].forEach(clearSessionDraft)
  $sessions.set([])
  localStorage.removeItem(UNPINNED_STORAGE_KEY)
  $pinnedSessionIds.set([])
  $portalAgentProjects.set({})
  $selectedStoredSessionId.set(null)
  clearPendingPortalProjectNewChat()
  setSidebarShowArchived(false)
  resetPortalSidebarFilters()
  $archivedSessions.set([])
  // Another gateway: nothing settled in one test is known in the next.
  $connectionsRegistry.set({ connections: [], primaryId: 'x' } as never)
  $connectionsRegistry.set(null)
  archive = []
  hits = []
  storeBook('{}')
  elsewhere = []
  // Settling is this client's own: nothing in this file may write to the gateway.
  expect(wrote).not.toHaveBeenCalled()
  onResumeSession.mockClear()
  window.hermesDesktop = hermesDesktop
})

const card = (title: string) => row(title).closest<HTMLElement>('.portal-session-item')!
/** The line over a title: its icons and names, then its time or status. */
const line = (title: string) => ({
  icons: [...card(title).querySelectorAll('.portal-inbox-names [data-icon]')].map(icon =>
    icon.getAttribute('data-icon')
  ),
  names: [...card(title).querySelectorAll('.portal-inbox-name')].map(name => name.textContent),
  status: card(title).querySelector('.portal-inbox-status')?.textContent
})
/** The square cells beside a title: `solid` for its agent, `hollow` for each subagent. */
const cells = (title: string) =>
  [...card(title).querySelectorAll('[data-cell]')].map(cell => cell.getAttribute('data-cell'))
const subagents = (id: string, count: number) =>
  act(() =>
    $subagentsBySession.set({
      ...$subagentsBySession.get(),
      [`run-${id}`]: Array.from({ length: count }, (_, i) => ({
        filesRead: [],
        filesWritten: [],
        goal: 'Look it up',
        id: `${id}-${i}`,
        parentId: null,
        startedAt: 1,
        status: 'running' as const,
        stream: [],
        taskCount: count,
        taskIndex: i,
        updatedAt: Date.now()
      }))
    })
  )

it('names the agent of every chat over its title, then its project, and the computer only when it is another one', () => {
  $pinnedSessionIds.set(['icon'])
  $connectionsRegistry.set({
    connections: [
      { id: 'local', kind: 'local', label: 'This device' },
      { id: 'studio', kind: 'ssh', label: 'Studio' }
    ],
    primaryId: 'local'
  } as never)
  $sessions.set([...$sessions.get(), chat('far', 'Far away', 50, { connection_id: 'studio', profile: 'atlas' })])
  mount()

  expect(line('Plan the trip')).toMatchObject({ icons: [], names: ['Hermes'] })
  expect(line('Fix the header')).toMatchObject({ icons: ['folder'], names: ['Hermes', 'Website'] })
  expect(line('Draw the icon')).toMatchObject({ icons: ['pin', 'folder'], names: ['Hermes', 'Mobile app'] })
  expect(line('Far away')).toMatchObject({ icons: ['monitor'], names: ['atlas', 'Studio'] })
  expect(screen.getByRole('button', { name: /^Draw the icon, .*Pinned, Hermes, Mobile app$/ })).toBeTruthy()
  expect(
    card('Plan the trip').compareDocumentPosition(row('Plan the trip')) & Node.DOCUMENT_POSITION_CONTAINED_BY
  ).toBeTruthy()
  expect(screen.queryByRole('button', { name: /^Session actions/ })).toBeNull()
})

it('draws the agent as solid cells and each subagent as a hollow one, up to three', () => {
  $sessions.set([...$sessions.get(), chat('read', 'Finished chat', 50, { unread: true })])
  mount()
  expect(cells('Plan the trip')).toEqual([])
  expect(cells('Finished chat')).toEqual(['solid'])

  run('trip')
  expect(cells('Plan the trip')).toEqual(['solid', 'solid', 'solid'])
  expect(line('Plan the trip').status).toBe('Working')

  subagents('trip', 2)
  expect(cells('Plan the trip')).toEqual(['solid', 'hollow', 'hollow'])
  expect(line('Plan the trip').status).toBe('2')

  // The agent has answered, and its subagents go on.
  act(() => publishSessionState('run-trip', { ...createClientSessionState('trip'), busy: false }))
  subagents('trip', 5)
  expect(cells('Plan the trip')).toEqual(['hollow', 'hollow', 'hollow'])
  expect(line('Plan the trip').status).toBe('5')
  expect(within(working()!).getByText('Plan the trip')).toBeTruthy()

  act(() => publishSessionState('run-header', { ...createClientSessionState('header'), busy: true, needsInput: true }))
  expect(cells('Fix the header')).toEqual(['solid'])
  expect(line('Fix the header').status).toBe('Needs input')
})

it('settles a chat from its row without a notice, and Reopen brings it back', async () => {
  mount()
  press('Settle: Plan the trip')

  await waitFor(() => expect(drawer()).not.toBeNull())
  expect(within(drawer()!).getByText('Plan the trip')).toBeTruthy()
  expect($notifications.get()).toEqual([])

  press('Reopen: Plan the trip')
  await waitFor(() => expect(drawer()).toBeNull())
  expect(row('Plan the trip')).toBeTruthy()
  expect(settledIds()).toEqual([])
})

it('reopens a chat without a notice, and settles it again with Undo', async () => {
  settled(chat('old', 'Settled chat', 900), 10)
  mount()
  await waitFor(() => expect(drawer()).not.toBeNull())
  press('Reopen: Settled chat')
  await waitFor(() => expect(mainTitles()).toContain('Settled chat'))
  expect($notifications.get()).toEqual([])

  undoLastArchive(vi.fn())
  await waitFor(() => expect(settledIds()).toEqual(['old']))
  expect($notifications.get()).toEqual([])
})

it('says so when a chat could not be settled, and offers no Undo', async () => {
  mount()
  vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
    throw new Error('full')
  })
  press('Settle: Plan the trip')

  expect(await screen.findByText('1 could not be settled. Try again.')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
  expect(drawer()).toBeNull()
})

it('settles one chat on a double-click, whose second click can fall on the next one', async () => {
  mount()
  const settle = (title: string) => screen.getByRole('button', { name: `Settle: ${title}` })
  fireEvent.click(settle('Plan the trip'), { detail: 1 })
  fireEvent.click(settle('Fix the header'), { detail: 2 })

  await waitFor(() => expect(drawer()).not.toBeNull())
  expect(settledIds()).toEqual(['trip'])
})

it('lists settled chats by when they were settled, the last one first', async () => {
  settled(chat('old', 'Settled first', 900), 10)
  settled(chat('new', 'Settled last', 1), 20)
  mount()

  await waitFor(() => expect(drawer()).not.toBeNull())
  expect([...drawer()!.querySelectorAll('.portal-session-title')].map(title => title.textContent)).toEqual([
    'Settled last',
    'Settled first'
  ])
})

it('brings a settled chat back to Working as soon as it runs', async () => {
  settled(chat('old', 'Settled chat', 900), 10)
  mount()
  await waitFor(() => expect(drawer()).not.toBeNull())

  act(() => {
    publishSessionState('run-1', { ...createClientSessionState('old'), busy: true })
  })

  expect(drawer()).toBeNull()
  expect(within(screen.getByRole('region', { name: 'Working' })).getByText('Settled chat')).toBeTruthy()
  // Nothing settles a chat that runs.
  expect(screen.queryByRole('button', { name: /^(Settle|Reopen): Settled chat/ })).toBeNull()
})

const main = () => document.querySelector<HTMLElement>('.portal-inbox-scroll')!
const mainTitles = () => [...main().querySelectorAll('.portal-session-title')].map(title => title.textContent)
const working = () => screen.queryByRole('region', { name: 'Working' })
const run = (id: string) => act(() => publishSessionState(`run-${id}`, { ...createClientSessionState(id), busy: true }))

it('lists pins first in their own order, then every other chat by its last activity, with no headings', () => {
  $sessions.set([
    ...$sessions.get().map(row => (row.id === 'notes' ? { ...row, unread: true } : row)),
    chat('one', 'Pinned one', 10, { pinned: true }),
    chat('two', 'Pinned two', 500, { pinned: true })
  ])
  $pinnedSessionIds.set(['one', 'two'])
  mount()

  const order = ['Pinned one', 'Pinned two', 'Plan the trip', 'Fix the header', 'Write the notes', 'Draw the icon']
  expect(mainTitles()).toEqual(order)
  expect(main().querySelector('.portal-section-header, [role=heading]')).toBeNull()
  expect(screen.queryByText('Pinned')).toBeNull()
  expect(screen.queryByText('Finished')).toBeNull()

  // Reading is not activity.
  act(() => $sessions.set($sessions.get().map(row => ({ ...row, unread: false }))))
  expect(mainTitles()).toEqual(order)
})

it('docks what runs under the list with its count, and leaves a pinned chat that runs where it is', () => {
  $pinnedSessionIds.set(['icon'])
  mount()
  expect(working()).toBeNull()

  run('icon')
  expect(working()).toBeNull()
  expect(mainTitles()[0]).toBe('Draw the icon')

  run('trip')
  run('notes')
  const header = within(working()!).getByRole('button', { name: 'Working 2' })
  expect(header.getAttribute('aria-expanded')).toBe('true')
  expect(within(working()!).getAllByText(/Plan the trip|Write the notes/)).toHaveLength(2)

  fireEvent.click(header)
  expect(header.getAttribute('aria-expanded')).toBe('false')
  expect(within(working()!).queryByText('Plan the trip')).toBeNull()
})

it('settles the chats picked in one project together, and lets none of another go along', async () => {
  mount()
  choose(await openProjects(), 'Website')
  expect(screen.queryByText('Plan the trip')).toBeNull()

  pick('Fix the header')
  pick('Write the notes')
  expect(onResumeSession).not.toHaveBeenCalled()

  await chooseIn('Fix the header', 'Settle (2)')
  expect(settledIds()).toEqual(['header', 'notes'])
  expect(picked()).toEqual([])
  expect($notifications.get()).toEqual([])
  expect(within(drawer()!).getAllByRole('button', { name: /^Reopen: / })).toHaveLength(2)
})

it('counts and settles only the picks that can be, a pinned one too, and leaves the rest where they are', async () => {
  $pinnedSessionIds.set(['icon'])
  $sessions.set($sessions.get().map(row => (row.id === 'icon' ? { ...row, pinned: true } : row)))
  mount()
  run('trip')
  act(() => publishSessionState('ask', { ...createClientSessionState('header'), busy: true, needsInput: true }))
  for (const title of ['Draw the icon', 'Fix the header', 'Write the notes', 'Plan the trip']) {
    pick(title)
  }

  const menu = await openMenu('Draw the icon')
  expect(itemsOf(menu)).toEqual(['Settle (2)'])
  expect(within(menu).getByText('2 can’t be settled yet')).toBeTruthy()
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Settle (2)' }))

  await waitFor(() => expect(settledIds()).toEqual(['icon', 'notes']))
  expect(mainTitles()).toEqual(['Fix the header'])
  expect(within(working()!).getByText('Plan the trip')).toBeTruthy()
})

it('brings a pinned chat back from Settled as an ordinary one, whose menu pins it again without a request', async () => {
  $sessions.set([...$sessions.get(), chat('pin', 'Pinned chat', 10, { pinned: true })])
  mount()
  press('Settle: Pinned chat')
  await waitFor(() => expect(within(drawer()!).getByText('Pinned chat')).toBeTruthy())
  press('Reopen: Pinned chat')
  await waitFor(() => expect(mainTitles().at(-1)).toBe('Pinned chat'))

  await chooseIn('Pinned chat', 'Pin')
  expect(mainTitles()[0]).toBe('Pinned chat')
})

it('leads the menu of a chat with Settle, and offers none on one that runs', async () => {
  mount()
  expect(itemsOf(await openMenu('Plan the trip')).slice(0, 2)).toEqual(['Settle', 'Open in new tab'])
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())

  run('trip')
  const items = itemsOf(await openMenu('Plan the trip'))
  expect(items[0]).toBe('Open in new tab')
  expect(items).toContain('Mark as unread')
})

it('acts on a chat outside the selection alone, and keeps the selection with its anchor', async () => {
  mount()
  pick('Fix the header')
  pick('Write the notes')

  await chooseIn('Plan the trip', 'Settle')
  expect(settledIds()).toEqual(['trip'])
  expect(picked()).toEqual(['Fix the header', 'Write the notes'])

  pickTo('Draw the icon')
  expect(picked()).toEqual(['Write the notes', 'Draw the icon'])
})

it('reopens picked settled chats together, which are never picked with open ones', async () => {
  settled(chat('a', 'Settled one', 900), 20)
  settled(chat('b', 'Settled two', 800), 10)
  mount()
  await waitFor(() => expect(drawer()).not.toBeNull())
  pick('Plan the trip')
  pick('Settled one')
  expect(picked()).toEqual(['Settled one'])
  pickTo('Settled two')

  await chooseIn('Settled two', 'Reopen (2)')
  expect(settledIds()).toEqual([])
  expect(mainTitles().slice(0, 2)).toEqual(['Settled one', 'Settled two'])
})

it('takes a range with Shift from the last pick, and lets the picks go with Escape or as a chat is opened', () => {
  mount()
  pick('Plan the trip')
  pickTo('Write the notes')
  expect(picked()).toEqual(['Plan the trip', 'Fix the header', 'Write the notes'])
  expect(saidOfPicks()).toBe('3 selected')
  expect(screen.queryByRole('toolbar')).toBeNull()

  // The range turns about its anchor instead of growing.
  pickTo('Fix the header')
  expect(picked()).toEqual(['Plan the trip', 'Fix the header'])

  fireEvent.keyDown(row('Write the notes'), { key: 'Escape' })
  expect(picked()).toEqual([])
  expect(saidOfPicks()).toBe('')

  pick('Plan the trip')
  fireEvent.click(row('Plan the trip'))
  expect(picked()).toEqual([])
  expect(onResumeSession).toHaveBeenCalledOnce()
})

it('picks with the space bar, and lets go with Escape also when nothing has the focus', () => {
  mount()
  const title = (name: string) => row(name).closest('button')!
  fireEvent.keyDown(title('Plan the trip'), { key: ' ' })
  fireEvent.keyDown(title('Write the notes'), { key: ' ', shiftKey: true })
  expect(picked()).toEqual(['Plan the trip', 'Fix the header', 'Write the notes'])
  expect(onResumeSession).not.toHaveBeenCalled()

  const field = document.body.appendChild(document.createElement('textarea'))
  field.focus()
  fireEvent.keyDown(field, { key: 'Escape' })
  expect(picked()).toHaveLength(3)
  field.remove()

  fireEvent.keyDown(document.body, { key: 'Escape' })
  expect(picked()).toEqual([])
})

it('ranges from the open chat upwards too, and from the first Shift-click where none is open', () => {
  mount()
  pickTo('Fix the header')
  expect(picked()).toEqual(['Fix the header'])
  pickTo('Draw the icon')
  expect(picked()).toEqual(['Fix the header', 'Write the notes', 'Draw the icon'])
  fireEvent.keyDown(row('Fix the header'), { key: 'Escape' })

  act(() => $selectedStoredSessionId.set('notes'))
  pickTo('Plan the trip')
  expect(picked()).toEqual(['Plan the trip', 'Fix the header', 'Write the notes'])
  expect(onResumeSession).not.toHaveBeenCalled()
})

it('keeps a picked chat that starts running, and lets go of it once its section is closed', () => {
  $pinnedSessionIds.set(['icon'])
  mount()
  pick('Draw the icon')
  pick('Plan the trip')
  run('trip')
  expect(picked()).toEqual(['Draw the icon', 'Plan the trip'])

  press('Working 1')
  expect(saidOfPicks()).toBe('1 selected')
  press('Working 1')
  expect(picked()).toEqual(['Draw the icon'])
})

it('goes on from the nearest pick that is left when the anchor leaves', () => {
  mount()
  for (const title of ['Plan the trip', 'Write the notes', 'Fix the header']) {
    pick(title)
  }

  act(() => $sessions.set($sessions.get().filter(({ id }) => id !== 'header')))
  pickTo('Draw the icon')
  expect(picked()).toEqual(['Write the notes', 'Draw the icon'])
})

it('finds a settled chat in a search and says that it is settled', async () => {
  settled(chat('old', 'Settled chat', 900), 10)
  mount()
  await waitFor(() => expect(drawer()).not.toBeNull())

  act(() => void window.dispatchEvent(new Event(SESSION_SEARCH_FOCUS_EVENT)))
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'settled' } })

  const item = (await screen.findByText('Settled chat')).closest('.portal-session-item')
  expect(within(item as HTMLElement).getByText('Settled')).toBeTruthy()
  expect(screen.queryByText('Plan the trip')).toBeNull()
})

it('keeps the project of an unsent new chat, until another chat is opened', () => {
  armPortalProjectNewChat(owner, 'web', ['trip', 'header'], null, { backend: true })
  mount()
  expect($pendingPortalProjectForNewChat.get()?.projectId).toBe('web')

  act(() => $selectedStoredSessionId.set('trip'))
  expect($pendingPortalProjectForNewChat.get()).toBeNull()
})

it('lists the archived chats that were settled among the other archived ones', async () => {
  archive = [
    chat('plain', 'Archived chat', 20, { archived: true }),
    chat('filed', 'Settled and archived', 10, { archived: true })
  ]
  setSidebarShowArchived(true)
  mount()

  expect(await screen.findByText('Archived chat')).toBeTruthy()
  expect(row('Settled and archived')).toBeTruthy()
  expect(drawer()).toBeNull()
  expect(screen.queryByRole('button', { name: /^(Settle|Reopen): / })).toBeNull()
})

/** More chats than a list mounts at once, all pinned, over the one of the list under it. */
const manyPinned = () => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(40)
  const pins = Array.from({ length: 70 }, (_, i) => chat(`f${i}`, `Answer ${i}`, 900 - i, { pinned: true }))
  $sessions.set([...pins, chat('trip', 'Plan the trip', 100)])
}

it('takes a range over the chats that are too far from view to have a row', () => {
  manyPinned()
  mount()
  expect(screen.queryByText('Answer 60')).toBeNull()

  pick('Answer 0')
  pickTo('Plan the trip')
  expect(saidOfPicks()).toBe('71 selected')
})

it('takes a range in the order of the list, without the branches that are folded away', async () => {
  const branch = (id: string, last_active: number) =>
    chat(id, `Branch ${id}`, last_active, { _branched_from: 'header' })
  $sessions.set([...$sessions.get(), branch('b1', 90), branch('b2', 80), branch('b3', 70), branch('b4', 60)])
  mount()
  expect(screen.queryByText('Branch b3')).toBeNull()

  fireEvent.click(row('Fix the header'), { metaKey: true })
  fireEvent.click(row('Write the notes'), { shiftKey: true })
  await chooseIn('Fix the header', 'Settle (4)')
  expect(settledIds()).toEqual(['b1', 'b2', 'header', 'notes'])
})

it('lets go of a picked chat that a filter takes out of the list, one just reopened too', async () => {
  settled(chat('old', 'Settled chat', 900), 10)
  $sessions.set([...$sessions.get(), chat('read', 'Finished chat', 50, { unread: true })])
  mount()
  await waitFor(() => expect(drawer()).not.toBeNull())
  press('Reopen: Settled chat')
  await waitFor(() => expect(drawer()).toBeNull())

  fireEvent.click(row('Settled chat'), { metaKey: true })
  act(() => $sidebarStatusFilter.set(['unread']))
  expect(screen.queryByText('Settled chat')).toBeNull()
  expect(picked()).toEqual([])

  pick('Finished chat')
  await chooseIn('Finished chat', 'Settle')
  expect(settledIds()).toEqual(['read'])
})

const search = (value: string) => {
  act(() => void window.dispatchEvent(new Event(SESSION_SEARCH_FOCUS_EVENT)))
  fireEvent.change(screen.getByRole('textbox'), { target: { value } })
}

/** A hit on a chat that no list here has loaded. */
const hit = (id: string, title: string, extra: object = {}) => ({
  last_active: 5,
  model: null,
  profile: 'default',
  project_id: null,
  role: null,
  session_id: id,
  session_started: 1,
  snippet: 'quokka',
  source: 'desktop',
  title,
  ...extra
})

it('reopens a settled chat that only a search has found', async () => {
  hits = [hit('far', 'Old quokka notes')]
  settled(chat('far', 'Old quokka notes', 5), 10)
  mount()
  search('quokka')

  const reopen = await screen.findByRole('button', { name: 'Reopen: Old quokka notes' })
  expect(within(reopen.closest<HTMLElement>('.portal-session-item')!).getByText('Settled')).toBeTruthy()
  fireEvent.click(reopen)
  await waitFor(() => expect(settledIds()).toEqual([]))
})

it('lists the hits of a search that are filed in the chosen project, by themselves, their folder or their parent', async () => {
  $portalAgentProjects.set({
    [agentSidebarKey(owner)]: {
      projects: [
        { backend: true, createdAt: 1, folders: ['/work/site'], id: 'web', name: 'Website' },
        { backend: true, createdAt: 2, id: 'app', name: 'Mobile app' }
      ],
      sessionProject: {}
    }
  } as never)
  $sessions.set([chat('header', 'Fix the header', 300, { project_id: 'web' })])
  hits = [
    hit('filed', 'Quokka page', { project_id: 'web' }),
    hit('folder', 'Quokka folder', { cwd: '/work/site/pages' }),
    hit('branch', 'Quokka branch', { _branched_from: 'header', parent_session_id: 'header' }),
    hit('other', 'Quokka app', { project_id: 'app' }),
    hit('loose', 'Quokka thoughts'),
    { ...hit('old', 'Quokka on an older gateway'), project_id: undefined }
  ]
  mount()
  choose(await openProjects(), 'Website')
  search('quokka')

  await screen.findByText('Quokka page')
  expect([...document.querySelectorAll('.portal-session-title')].map(title => title.textContent).sort()).toEqual([
    'Fix the header',
    'Quokka branch',
    'Quokka folder',
    'Quokka on an older gateway',
    'Quokka page'
  ])
})

it('has no row of its own over the list: neither the projects nor a button to select chats', () => {
  mount()

  expect(document.querySelector('.portal-inbox-toolbar')).toBeNull()
  expect(screen.queryByRole('button', { name: 'All projects' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Select chats' })).toBeNull()
})

it('chooses a project in the Filters menu, right under One list of chats, and goes back to all of them', async () => {
  mount()
  const items = [...(await openFilters()).querySelectorAll('[role^=menuitem]')]
  expect(items.slice(0, 3).map(item => item.textContent)).toEqual(['One list of chats', 'All projects', 'Updated'])
  fireEvent.keyDown(items[0], { key: 'Escape' })

  const all = await openProjects()
  expect(
    within(all)
      .getAllByRole('menuitemradio')
      .map(item => item.textContent)
  ).toEqual(['All projects', 'Mobile app', 'Website'])
  expect(within(all).getByRole('menuitemradio', { name: 'All projects' }).getAttribute('aria-checked')).toBe('true')
  choose(all, 'Website')
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  expect(titles()).toEqual(['Fix the header', 'Write the notes'])

  const website = await openProjects('Website')
  expect(within(website).getByRole('menuitemradio', { name: 'Website' }).getAttribute('aria-checked')).toBe('true')
  choose(website, 'All projects')
  expect(titles()).toHaveLength(4)
})

it('says which project narrows the list, and Reset to defaults lets go of it with the other filters', async () => {
  mount()
  expect(filters().getAttribute('data-active')).toBeNull()

  choose(await openProjects(), 'Mobile app')
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  act(() => $sidebarStatusFilter.set(['idle']))
  expect(filters().getAttribute('data-active')).toBe('true')
  expect(document.querySelector('.portal-sidebar-filter-summary')?.textContent).toBe('Mobile app · Idle')

  press('Reset to defaults')
  expect(titles()).toHaveLength(4)
  expect($sidebarStatusFilter.get()).toEqual([])
  expect(filters().getAttribute('data-active')).toBeNull()
  expect(document.querySelector('.portal-sidebar-filter-bar')).toBeNull()

  choose(await openProjects(), 'Mobile app')
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  fireEvent.click(within(await openFilters()).getByRole('menuitem', { name: 'Reset to defaults' }))
  expect(titles()).toHaveLength(4)
})

it('keeps the status filter within the chosen project', async () => {
  $sessions.set([...$sessions.get(), chat('read', 'Finished chat', 50, { project_id: 'web', unread: true })])
  mount()
  choose(await openProjects(), 'Website')
  fireEvent.click(within(await openFilters()).getByRole('menuitemcheckbox', { name: 'Unread' }))
  expect(titles()).toEqual(['Finished chat'])
})

it('finds a project by name where there are many', async () => {
  $portalAgentProjects.set({
    [agentSidebarKey(owner)]: {
      projects: Array.from({ length: 8 }, (_, i) => ({ createdAt: i, id: `p${i}`, name: `Project ${i}` })),
      sessionProject: { header: 'p5' }
    }
  } as never)
  mount()
  const menu = await openProjects()
  fireEvent.change(within(menu).getByRole('textbox', { name: 'Find a project' }), { target: { value: '5' } })
  expect(
    within(menu)
      .getAllByRole('menuitemradio')
      .map(item => item.textContent)
  ).toEqual(['Project 5'])
  choose(menu, 'Project 5')
  expect(titles()).toEqual(['Fix the header'])
})

const drafts = () => screen.queryByRole('group', { name: 'Drafts' })
const draftTitlesShown = () =>
  drafts() ? [...drafts()!.querySelectorAll('.portal-session-title')].map(title => title.textContent) : []
/** What a new chat holds, once it is the one on screen or after another took its place. */
const writeDraft = (key: string, text: string) => act(() => stashSessionDraft(key, text, []))

it('lists new chats that hold something over the pins, and none that is blank', () => {
  $pinnedSessionIds.set(['icon'])
  mount()
  expect(drafts()).toBeNull()
  expect(screen.queryByText('Untitled chat')).toBeNull()

  writeDraft('__new__:a', 'Ask about the boat')
  writeDraft('__new__:b', '   ')
  expect(draftTitlesShown()).toEqual(['Ask about the boat'])
  expect(mainTitles().slice(0, 2)).toEqual(['Ask about the boat', 'Draw the icon'])
  expect(line('Ask about the boat').icons).toEqual(['edit'])
  expect(cells('Ask about the boat')).toEqual(['hollow'])

  // Drafts are never picked.
  pick('Ask about the boat')
  pickTo('Ask about the boat')
  expect(picked()).toEqual([])
})

it('opens a draft under its own key, with the agent and folder it was begun with', async () => {
  localStorage.setItem(
    DRAFT_CHOICES_STORAGE_KEY,
    JSON.stringify({ '__new__:a': { at: 1, connectionId: null, cwd: '/work/site', profile: 'default' } })
  )
  window.dispatchEvent(new StorageEvent('storage', { key: DRAFT_CHOICES_STORAGE_KEY }))
  mount()
  writeDraft('__new__:a', 'Ask about the boat')
  const before = $freshSessionRequest.get()

  fireEvent.click(row('Ask about the boat'))
  expect($freshSessionRequest.get()).toBe(before + 1)
  expect($freshSessionRequestOptions.get()).toMatchObject({ draftKey: '__new__:a', workspaceTarget: '/work/site' })
  expect(takeSessionDraft('__new__:a').text).toBe('Ask about the boat')
})

it('discards a draft from its X or its menu, and brings it back whole with Undo', async () => {
  mount()
  writeDraft('__new__:a', 'Ask about the boat')
  writeDraft('__new__:b', 'Book the ferry')
  press('Discard draft: Ask about the boat')
  expect(draftTitlesShown()).toEqual(['Book the ferry'])
  expect(takeSessionDraft('__new__:a').text).toBe('')

  await chooseIn('Book the ferry', 'Discard draft')
  expect(drafts()).toBeNull()

  undoLastArchive(vi.fn())
  await waitFor(() => expect(draftTitlesShown()).toEqual(['Book the ferry']))
  expect(takeSessionDraft('__new__:b').text).toBe('Book the ferry')
  expect(vi.mocked(window.hermesDesktop!.api).mock.calls.some(([call]) => call.method && call.method !== 'GET')).toBe(
    false
  )
})

it('takes back a settle and gives the chat the focus', async () => {
  mount()
  press('Settle: Plan the trip')
  await waitFor(() => expect(settledIds()).toEqual(['trip']))

  await waitFor(() => expect(document.activeElement?.textContent).toBe('Fix the header'))
  act(() => (document.activeElement as HTMLElement).blur())
  undoLastArchive(vi.fn())
  await waitFor(() => expect(settledIds()).toEqual([]))
  await waitFor(() => expect(document.activeElement?.textContent).toBe('Plan the trip'))
})

it('shows a new chat in a tab as a draft while it holds something, and not at all while it is blank', () => {
  const blank = { message_count: 0, preview: null, title: null, tool_call_count: 0 }
  $sessions.set([...$sessions.get(), chat('tab', '', 950, blank), chat('elsewhere', '', 940, blank)])
  $sessionTiles.set([{ dir: 'center', storedSessionId: 'tab' }])
  mount()
  expect(mainTitles().filter(title => title?.startsWith('Untitled'))).toHaveLength(1)

  writeDraft('tab', 'Ask about the boat')
  expect(draftTitlesShown()).toEqual(['Ask about the boat'])
  press('Discard draft: Ask about the boat')
  expect(drafts()).toBeNull()
  expect($sessionTiles.get()).toEqual([])

  act(() => void undoLastArchive(vi.fn()))
  expect(draftTitlesShown()).toEqual(['Ask about the boat'])
  expect($sessionTiles.get().map(tile => tile.storedSessionId)).toEqual(['tab'])
})
