import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { StableNavigateProvider } from '@/app/stable-navigate'
import { NotificationStack } from '@/components/notifications'
import { SidebarProvider } from '@/components/ui/sidebar'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import { createClientSessionState } from '@/lib/chat-runtime'
import { agentSidebarKey } from '@/store/agent-sidebar-preferences'
import { $connectionsRegistry } from '@/store/connection-registry-state'
import { $inboxSidebar, $settledShelfOpen } from '@/store/inbox-view'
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
import { $profiles } from '@/store/profile'
import { $gatewayState, $selectedStoredSessionId, $sessions, $sessionsLoading } from '@/store/session'
import { SETTLED_STORAGE_KEY, settledKey } from '@/store/session-settled'
import { clearAllSessionStates, publishSessionState } from '@/store/session-states'
import { setPortalPreferred } from '@/store/shell-variant'
import { $archivedSessions } from '@/store/sidebar-archive'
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

  return { exists: true, results: [], runtime_generation: 0, runtime_revision: 0, session_id: id, sessions: [], total: 0 }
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
  $sessions.set([])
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

it('lists the chats of every project in one list, each under the name of its project', () => {
  mount()

  const items = [...document.querySelectorAll('.portal-session-item')].map(item => [
    item.querySelector('.portal-session-title')?.textContent,
    item.querySelector('.portal-inbox-project')?.textContent
  ])

  expect(items).toEqual([
    ['Plan the trip', undefined],
    ['Fix the header', 'Website'],
    ['Write the notes', 'Website'],
    ['Draw the icon', 'Mobile app']
  ])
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

it('offers to undo a reopen, which settles the chat again without a notice', async () => {
  settled(chat('old', 'Settled chat', 900), 10)
  mount()
  await waitFor(() => expect(drawer()).not.toBeNull())
  press('Reopen: Settled chat')
  expect(await screen.findByText('Reopened 1 chat.')).toBeTruthy()

  press('Undo')
  await waitFor(() => expect(settledIds()).toEqual(['old']))
  expect($notifications.get()).toEqual([])
})

it('takes the notice of a reopen away with the next settle', async () => {
  settled(chat('old', 'Settled chat', 900), 10)
  mount()
  await waitFor(() => expect(drawer()).not.toBeNull())
  press('Reopen: Settled chat')
  await screen.findByRole('button', { name: 'Undo' })

  press('Settle: Plan the trip')
  await waitFor(() => expect(settledIds()).toEqual(['trip']))
  // At once, not when its time is up.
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

it('keeps a pinned chat in Pinned, with no Settle on it', () => {
  $pinnedSessionIds.set(['trip'])
  mount()

  expect(within(screen.getByRole('region', { name: 'Pinned' })).getByText('Plan the trip')).toBeTruthy()
  expect(screen.getAllByText('Plan the trip', { selector: '.portal-session-title' })).toHaveLength(1)
  expect(screen.queryByRole('button', { name: 'Settle: Plan the trip' })).toBeNull()
})

it('settles the chats picked in one project together, and lets none of another go along', async () => {
  mount()
  fireEvent.click(screen.getAllByRole('button', { name: 'Show project: Website' })[0])
  expect(screen.queryByText('Plan the trip')).toBeNull()

  pick('Fix the header')
  pick('Write the notes')
  expect(onResumeSession).not.toHaveBeenCalled()
  expect(screen.getByRole('toolbar', { name: '2 selected' })).toBeTruthy()

  press('Settle')
  await waitFor(() => expect(drawer()).not.toBeNull())
  expect(settledIds()).toEqual(['header', 'notes'])
  expect(screen.queryByRole('toolbar')).toBeNull()
  expect($notifications.get()).toEqual([])
  expect(within(drawer()!).getAllByRole('button', { name: /^Reopen: / })).toHaveLength(2)
})

it('takes a range with Shift, and lets the picks go with Escape or as a chat is opened', () => {
  mount()
  fireEvent.click(row('Plan the trip'), { metaKey: true })
  fireEvent.click(row('Write the notes'), { shiftKey: true })
  expect(screen.getByRole('toolbar', { name: '3 selected' })).toBeTruthy()

  fireEvent.keyDown(row('Write the notes'), { key: 'Escape' })
  expect(screen.queryByRole('toolbar')).toBeNull()

  pick('Plan the trip')
  press('Clear selection')
  fireEvent.click(row('Plan the trip'))
  expect(onResumeSession).toHaveBeenCalledOnce()
})

it('drops a picked chat that starts running', () => {
  mount()
  pick('Plan the trip')
  pick('Fix the header')

  act(() => {
    publishSessionState('run-1', { ...createClientSessionState('trip'), busy: true })
  })

  expect(screen.getByRole('toolbar', { name: '1 selected' })).toBeTruthy()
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

/** More chats than a list mounts at once, all in Finished, over the last one of the list under it. */
const manyFinished = () => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(40)
  const finished = Array.from({ length: 70 }, (_, i) => chat(`f${i}`, `Answer ${i}`, 900 - i, { unread: true }))
  $sessions.set([...finished, chat('trip', 'Plan the trip', 100)])
}

it('takes a range over the chats that are too far from view to have a row', () => {
  manyFinished()
  mount()
  expect(screen.queryByText('Answer 60')).toBeNull()

  fireEvent.click(row('Answer 0'), { metaKey: true })
  fireEvent.click(row('Plan the trip'), { shiftKey: true })
  expect(screen.getByRole('toolbar', { name: '71 selected' })).toBeTruthy()
})

it('takes a range in the order of the list, without the branches that are folded away', async () => {
  const branch = (id: string, last_active: number) => chat(id, `Branch ${id}`, last_active, { _branched_from: 'header' })
  $sessions.set([...$sessions.get(), branch('b1', 90), branch('b2', 80), branch('b3', 70), branch('b4', 60)])
  mount()
  expect(screen.queryByText('Branch b3')).toBeNull()

  fireEvent.click(row('Fix the header'), { metaKey: true })
  fireEvent.click(row('Write the notes'), { shiftKey: true })
  press('Settle')
  await waitFor(() => expect(settledIds()).toHaveLength(4))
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
  expect(screen.queryByRole('toolbar')).toBeNull()

  fireEvent.click(row('Finished chat'), { metaKey: true })
  press('Settle')
  await waitFor(() => expect(settledIds()).toEqual(['read']))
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
  press('Show project: Website')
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
  expect(within(all).getAllByRole('menuitemradio').map(item => item.textContent)).toEqual([
    'All projects',
    'Mobile app',
    'Website'
  ])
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

  press('Show project: Mobile app')
  act(() => $sidebarStatusFilter.set(['idle']))
  expect(filters().getAttribute('data-active')).toBe('true')
  expect(document.querySelector('.portal-sidebar-filter-summary')?.textContent).toBe('Mobile app · Idle')

  press('Reset to defaults')
  expect(titles()).toHaveLength(4)
  expect($sidebarStatusFilter.get()).toEqual([])
  expect(filters().getAttribute('data-active')).toBeNull()
  expect(document.querySelector('.portal-sidebar-filter-bar')).toBeNull()

  press('Show project: Mobile app')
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
  expect(within(menu).getAllByRole('menuitemradio').map(item => item.textContent)).toEqual(['Project 5'])
  choose(menu, 'Project 5')
  expect(titles()).toEqual(['Fix the header'])
})

it('puts what to do with the picked chats under the list, which stays where it is', () => {
  mount()
  const list = document.querySelector('.portal-inbox-scroll')!
  const siblings = () => [...list.parentElement!.querySelectorAll(':scope > :not(.sr-only)')]
  const above = siblings().slice(0, siblings().indexOf(list))

  pick('Plan the trip')
  expect(siblings().slice(0, above.length + 2)).toEqual([
    ...above,
    list,
    screen.getByRole('toolbar', { name: '1 selected' })
  ])
})
