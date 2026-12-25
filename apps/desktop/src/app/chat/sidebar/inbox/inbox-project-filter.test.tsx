/** The Filters menu's Project line and the list beside it, in the Inbox they narrow. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { StableNavigateProvider } from '@/app/stable-navigate'
import { SidebarProvider } from '@/components/ui/sidebar'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import { $touchPointer } from '@/lib/touch-interaction'
import { agentSidebarKey } from '@/store/agent-sidebar-preferences'
import { $inboxProject, $inboxSidebarChoice, setInboxSidebar } from '@/store/chat-inbox'
import { $sidebarOrdering, setSidebarOrdering } from '@/store/layout'
import { $portalAgentProjects, $portalProjectSessions, type PortalProject } from '@/store/portal-projects'
import { setPortalSidebarStyle } from '@/store/portal-sidebar-style'
import { $profiles } from '@/store/profile'
import { $sessions, $sessionsLoading } from '@/store/session'
import { $settledSessions } from '@/store/session-settled'
import { setPortalPreferred } from '@/store/shell-variant'
import { deferred } from '@/test/deferred'
import { stubMenuDomApis } from '@/test/jsdom'
import { makeSessionInfo } from '@/test/session-info'

import { InboxSidebar } from './inbox-sidebar'

vi.mock('@/plugins/hermes-bots/i18n', async original =>
  (await import('@/test/bots-screen-mocks')).botsI18nMock(original)
)

const gateway = vi.hoisted(() => ({ request: vi.fn<(...args: unknown[]) => Promise<unknown>>() }))

vi.mock('@/store/gateway', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requestGatewayForAgent: gateway.request
}))

const { document } = window
const noop = () => {}
const api = vi.fn(async (_request: unknown) => ({ sessions: [], total: 0 }))

const chat = (title: string, last_active: number, profile = 'default') =>
  makeSessionInfo({ id: title, last_active, profile, settled_at: null, started_at: 50, title })
const project = (name: string, extra: Partial<PortalProject> = {}): PortalProject => ({
  createdAt: 1,
  id: name,
  name,
  ...extra
})
const many = (count: number) => Array.from({ length: count }, (_, at) => project(`Project ${at + 1}`))

/** Gives an agent these projects, and files chats in them: title to project. */
const give = (projects: PortalProject[], sessionProject: Record<string, string> = {}, profile = 'default') =>
  $portalAgentProjects.set({
    ...$portalAgentProjects.get(),
    [agentSidebarKey({ connectionId: 'local', profile })]: { projects, sessionProject }
  })

const mount = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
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
                onResumeSession={noop}
                onRetrySessions={noop}
                onTriggerCronJob={async () => {}}
              />
            </SidebarProvider>
          </RootTooltipProvider>
        </StableNavigateProvider>
      </MemoryRouter>
    </QueryClientProvider>
  )

// An open menu hides the rest of the page from assistive technology, the funnel with it.
const funnels = () => screen.queryAllByRole('button', { hidden: true, name: /^Filters/ })
const funnel = () => funnels()[0]
const openMenu = () => fireEvent.pointerDown(funnel(), { button: 0, ctrlKey: false })
const line = () => screen.getByRole('menuitem', { name: /^Project/ })
const press = (target: Element, key: string, extra = {}) => fireEvent.keyDown(target, { key, ...extra })
const escape = () => press(document.activeElement ?? document.body, 'Escape')

function openList() {
  openMenu()
  fireEvent.click(line())
}

const list = () => document.querySelector<HTMLElement>('[data-slot="dropdown-menu-sub-content"]')
const field = () => list()!.querySelector('input')!
const rows = () => within(list()!).queryAllByRole('menuitemradio')
const listed = () => rows().map(row => row.textContent)
const row = (name: RegExp | string) => within(list()!).getByRole('menuitemradio', { name })
const type = (value: string) => fireEvent.change(field(), { target: { value } })
const highlighted = () => rows().filter(item => item.hasAttribute('data-highlighted'))

const titles = () => [...document.querySelectorAll('[data-slot="session-title"]')].map(title => title.textContent)
const strip = (name: string) => screen.queryByRole('region', { name })
/** Follows an element's scrolling, which newer browsers answer with a promise. */
const watchScroll = (element: Element) =>
  vi.spyOn(element, 'scrollTo').mockImplementation(() => Promise.resolve() as unknown as void)

/** Long enough for a menu to hand the focus on, and for a second one to take it back. */
const rest = () => act(() => new Promise(resolve => setTimeout(resolve, 60)))

beforeEach(() => {
  stubMenuDomApis()
  setPortalPreferred(true)
  setInboxSidebar(true)
  Object.defineProperty(window, 'hermesDesktop', { configurable: true, value: { api } })
  gateway.request.mockReset().mockResolvedValue({})
  $profiles.set([{ name: 'default', is_default: true }, { name: 'scout' }] as typeof $profiles.value)
  $sessions.set([])
  $sessionsLoading.set(false)
  $settledSessions.set([])
  $portalAgentProjects.set({})
  $portalProjectSessions.set({})
  $inboxProject.set(null)
})

afterEach(() => {
  cleanup()
  $touchPointer.set(false)
  setPortalSidebarStyle('cards')
  setSidebarOrdering('updated')
  $inboxSidebarChoice.set(null)
  setPortalPreferred(false)
  Reflect.deleteProperty(window, 'hermesDesktop')
})

// ── The line ────────────────────────────────────────────────────────────────────────────────────

it('the Filters menu has one Project line however many projects there are, and none where there are none', () => {
  const [none, ...some] = [0, 1, 7, 8, 240].map(count => {
    give(many(count))
    mount()
    openMenu()
    const inMenu = [...screen.getByRole('menu').querySelectorAll('[role^="menuitem"], [role="separator"]')]
    const said = inMenu.map(item => item.textContent)
    cleanup()

    return said
  })

  expect(none).not.toContain('ProjectAll')

  for (const said of some) {
    expect(said).toEqual(['ProjectAll', '', ...none])
  }
})

it('the line says which project is chosen', () => {
  give([project('Bakery Website'), project('Garden')])
  mount()
  openList()
  fireEvent.click(row('Bakery Website'))

  openMenu()
  expect(line().textContent).toBe('ProjectBakery Website')
})

// ── The list ────────────────────────────────────────────────────────────────────────────────────

it.each([
  { count: 1, searches: false },
  { count: 7, searches: false },
  { count: 8, searches: true },
  { count: 240, searches: true }
])('lists all of $count projects, with a search field: $searches', ({ count, searches }) => {
  give(many(count))
  mount()
  openList()

  expect(listed()).toEqual(['All projects', ...many(count).map(({ name }) => name)])
  expect(row('All projects').getAttribute('aria-checked')).toBe('true')
  expect(Boolean(list()!.querySelector('input'))).toBe(searches)
})

it('opening the list asks for nothing: it is made of what the sidebar has', async () => {
  give([...many(8), project('Shop', { backend: true })])
  mount()
  await rest()
  gateway.request.mockClear()
  api.mockClear()

  openList()
  type('shop')
  await rest()
  expect(listed()).toEqual(['Shop'])
  expect(gateway.request).not.toHaveBeenCalled()
  expect(api).not.toHaveBeenCalled()
})

it('choosing a project shows it alone from the top, closes both menus and goes back to the funnel; another replaces it', async () => {
  give([project('Bakery'), project('Garden')], { 'Order flour': 'Bakery', 'Plant bulbs': 'Garden' })
  $sessions.set([chat('Order flour', 300), chat('Plant bulbs', 200), chat('Call home', 100)])
  mount()
  const scrolled = watchScroll(document.querySelector('.portal-inbox-scroll')!)

  const choose = async (name: string) => {
    scrolled.mockClear()
    openList()
    fireEvent.click(row(name))
    expect(screen.queryAllByRole('menu')).toEqual([])
    expect(scrolled).toHaveBeenCalledWith({ top: 0 })
    await waitFor(() => expect(document.activeElement).toBe(funnel()))
  }

  await choose('Bakery')
  expect(titles()).toEqual(['Order flour'])
  expect(strip('Bakery')).toBeTruthy()

  await choose('Garden')
  expect(titles()).toEqual(['Plant bulbs'])
  expect(strip('Bakery')).toBeNull()

  openList()
  expect(rows().filter(item => item.getAttribute('aria-checked') === 'true')).toEqual([row('Garden')])
  escape()

  await choose('All projects')
  expect(titles()).toEqual(['Order flour', 'Plant bulbs', 'Call home'])
  expect(strip('Garden')).toBeNull()
})

it('is in its order as it opens, and nothing that happens meanwhile moves a row', () => {
  const projects = [
    project('Old site', { settledAt: 600 }),
    project('Sprint 10'),
    project('Garden'),
    project('Sprint 2'),
    project('Attic', { settledAt: 700 }),
    project('Bakery')
  ]
  const filed = { 'Bake bread': 'Bakery', 'Dig a pond': 'Garden', 'Plan it': 'Sprint 10', 'Water it': 'Garden' }
  const chats = [chat('Dig a pond', 100), chat('Water it', 300), chat('Bake bread', 200)]
  give(projects, filed)
  $sessions.set(chats)
  $inboxProject.set({ owner: { connectionId: 'local', profile: 'default' }, projectId: 'Sprint 2' })
  mount()
  openList()

  const first = ['All projects', 'Sprint 2', 'Garden', 'Bakery', 'Sprint 10', 'AtticSettled', 'Old siteSettled']
  expect(listed()).toEqual(first)

  // Chats answer, and another window brings a settled project back: the list says so where the row stands.
  act(() => $sessions.set([...chats, chat('Plan it', 900), chat('Bake bread', 800)]))
  act(() =>
    give(
      projects.map(item => ({ ...item, settledAt: undefined })),
      filed
    )
  )
  expect(listed()).toEqual(first.map(said => said?.replace('Settled', '')))

  escape()
  openList()
  expect(listed()).toEqual(['All projects', 'Sprint 2', 'Sprint 10', 'Bakery', 'Garden', 'Attic', 'Old site'])
})

it('a project that goes while the list is open leaves it, a new one joins at the end, and the field stays', () => {
  give(many(8))
  mount()
  openList()
  type('project')

  act(() => give([project('A project'), ...many(6)]))
  expect(listed()).toEqual([...many(6).map(({ name }) => name), 'A project'])
  expect(field().value).toBe('project')
})

it('two projects of one name say whose they are on a line of their own, and one alone does not', () => {
  give([project('Website'), project('Garden')])
  give([project('Website')], {}, 'scout')
  mount()
  openList()

  const lines = rows().map(item => [...item.querySelectorAll('[data-slot="project-agents"]')].map(el => el.textContent))
  expect(listed().map(said => said?.toLowerCase())).toEqual(['all projects', 'garden', 'websitehermes', 'websitescout'])
  expect(lines.map(line => line.length)).toEqual([0, 0, 1, 1])

  fireEvent.click(row(/^Website.*scout$/i))
  expect($inboxProject.get()?.owner.profile).toBe('scout')
})

// ── Searching ───────────────────────────────────────────────────────────────────────────────────

const withBakeries = () => give([...many(8), project('Bakery Website Café Étoile'), project('Bakery Orders')])

it('typing narrows the list to the matches, the first of which wears the highlight and is what Enter takes', () => {
  withBakeries()
  mount()
  openList()
  act(() => field().focus())

  type('etoile bakery')
  expect(listed()).toEqual(['Bakery Website Café Étoile'])

  type('bakery')
  expect(listed()).toEqual(['Bakery Orders', 'Bakery Website Café Étoile'])
  expect(highlighted()).toEqual([row('Bakery Orders')])

  // The Enter that ends an IME's composition is not one for the list.
  press(field(), 'Enter', { isComposing: true })
  expect($inboxProject.get()).toBeNull()

  press(field(), 'Enter')
  expect($inboxProject.get()?.projectId).toBe('Bakery Orders')
  expect(screen.queryAllByRole('menu')).toEqual([])
  expect(strip('Bakery Orders')).toBeTruthy()
})

it('says so where nothing matches, and Enter has nothing to take there or with nothing typed', () => {
  withBakeries()
  mount()
  openList()

  for (const nothing of ['', '  ']) {
    type(nothing)
    press(field(), 'Enter')
    expect(listed()).toHaveLength(11)
    expect(highlighted()).toEqual([])
  }

  type(' zebra ')
  press(field(), 'Enter')
  expect(listed()).toEqual([])
  expect(within(list()!).getByRole('status').textContent).toBe('No projects match “zebra”.')
  expect($inboxProject.get()).toBeNull()
})

it('each change of the text starts at the top, where the first match is', () => {
  give(many(240))
  mount()
  openList()
  const scrolled = watchScroll(within(list()!).getByRole('group'))

  for (const text of ['project', 'project 2']) {
    scrolled.mockClear()
    type(text)
    expect(scrolled).toHaveBeenCalledWith({ top: 0 })
  }
})

it('closing the list without choosing changes nothing and forgets what was typed', async () => {
  withBakeries()
  mount()
  openList()
  type('bakery')
  escape()
  expect(screen.queryAllByRole('menu')).toEqual([])
  expect($inboxProject.get()).toBeNull()

  openList()
  expect(field().value).toBe('')
  expect(listed()).toHaveLength(11)
})

// ── Keyboard, pointer and touch ─────────────────────────────────────────────────────────────────

it.each([
  { key: 'Enter', touch: false },
  { key: ' ', touch: false },
  { key: 'ArrowRight', touch: false },
  { key: 'Enter', touch: true }
])(
  '$key on the line opens the list with the caret in its field, on a touch screen ($touch) too',
  async ({ key, touch }) => {
    $touchPointer.set(touch)
    give(many(8))
    mount()
    openMenu()
    act(() => line().focus())
    press(line(), key)

    await rest()
    expect(document.activeElement).toBe(field())
  }
)

it('the arrows go from the field to the first and the last row, Left goes back to the line, and Escape closes it all', async () => {
  give(many(8))
  mount()
  openList()
  await rest()

  press(field(), 'ArrowDown')
  expect(document.activeElement).toBe(row('All projects'))
  act(() => field().focus())
  press(field(), 'ArrowUp')
  expect(document.activeElement).toBe(row('Project 8'))

  press(row('Project 8'), 'ArrowLeft')
  expect(list()).toBeNull()
  expect(document.activeElement).toBe(line())

  press(line(), 'ArrowRight')
  await rest()
  escape()
  expect(screen.queryAllByRole('menu')).toEqual([])
  await waitFor(() => expect(document.activeElement).toBe(funnel()))
})

it('from the field an arrow leaves the highlight to the row it goes to', async () => {
  withBakeries()
  mount()
  openList()
  await rest()
  type('project')
  expect(highlighted()).toEqual([row('Project 1')])

  press(field(), 'ArrowUp')
  expect(highlighted()).toEqual([row('Project 8')])
})

it('too few projects for a field: the keyboard starts on the first row', async () => {
  give(many(3))
  mount()
  openMenu()
  act(() => line().focus())
  press(line(), 'Enter')

  await rest()
  expect(document.activeElement).toBe(row('All projects'))
})

it('a pointer resting on the line opens the list ready to type in, and keeps the caret there over the rows', async () => {
  give(many(8))
  mount()
  openMenu()
  fireEvent.pointerMove(line(), { pointerType: 'mouse' })
  await waitFor(() => expect(list()).toBeTruthy())
  await rest()
  expect(document.activeElement).toBe(field())

  // It is still on the line then: the hand lets go of it, or clicks, or goes on into the list.
  fireEvent.pointerMove(line(), { pointerType: 'mouse' })
  expect(document.activeElement).toBe(field())
  fireEvent.click(line())
  expect(document.activeElement).toBe(field())
  fireEvent.pointerMove(row('Project 3'), { pointerType: 'mouse' })
  expect(document.activeElement).toBe(field())

  // Another line of the menu takes the focus, and the list goes, with nothing left lit behind it.
  fireEvent.pointerMove(screen.getByRole('menuitemradio', { name: 'Created' }), { pointerType: 'mouse' })
  await waitFor(() => expect(list()).toBeNull())
  expect(line().hasAttribute('data-highlighted')).toBe(false)
})

it('a tap on the line opens the list without the on-screen keyboard, which would cover it', async () => {
  $touchPointer.set(true)
  give(many(8))
  mount()
  openList()
  await rest()

  expect(rows()).toHaveLength(9)
  expect(document.activeElement).not.toBe(field())
})

// ── What is chosen, on screen ───────────────────────────────────────────────────────────────────

const choose = (name: string) =>
  act(() => $inboxProject.set({ owner: { connectionId: 'local', profile: 'default' }, projectId: name }))

it('the funnel is active and names the chosen project, × shows all chats again, and a reset is about other things', () => {
  give([project('Bakery Website')], { 'Order flour': 'Bakery Website' })
  $sessions.set([chat('Order flour', 300), chat('Call home', 100)])
  mount()
  const says = () => [funnel().getAttribute('aria-label'), funnel().getAttribute('data-active')]
  expect(says()).toEqual(['Filters', null])

  choose('Bakery Website')
  expect(says()).toEqual(['Filters, Project: Bakery Website', 'true'])

  // The bar and the reset are for order and status: they neither name the project nor let it go.
  const bar = () => document.querySelector('[data-slot="portal-sidebar-filter-bar"]')
  expect(bar()).toBeNull()
  openMenu()
  expect(screen.queryByRole('menuitem', { name: 'Reset to defaults' })).toBeNull()
  escape()
  act(() => setSidebarOrdering('created'))
  expect(bar()!.textContent).not.toContain('Bakery')
  fireEvent.click(screen.getByRole('button', { name: 'Reset to defaults' }))
  expect($sidebarOrdering.get()).toBe('updated')
  expect(says()).toEqual(['Filters, Project: Bakery Website', 'true'])

  fireEvent.click(within(strip('Bakery Website')!).getByRole('button', { name: 'Show all chats' }))
  expect(says()).toEqual(['Filters', null])
  expect(titles()).toEqual(['Order flour', 'Call home'])
})

it('the condensed looks, which keep the funnel in the search field, bring it to the header while a project is chosen', () => {
  setPortalSidebarStyle('slim')
  give([project('Bakery')])
  mount()
  expect(funnels()).toEqual([])

  choose('Bakery')
  expect(funnels().map(button => Boolean(button.closest('.portal-sidebar-head')))).toEqual([true])
  act(() => $inboxProject.set(null))
  expect(funnels()).toEqual([])
})

it.each([
  { gone: 'deleted', left: [] },
  { gone: 'archived', left: [project('Bakery', { archived: true })] }
])('a chosen project that is $gone gives way to all chats, and the funnel no longer names it', ({ left }) => {
  give([project('Bakery'), project('Garden')], { 'Order flour': 'Bakery' })
  $sessions.set([chat('Order flour', 300), chat('Call home', 100)])
  mount()
  choose('Bakery')
  expect(titles()).toEqual(['Order flour'])

  act(() => give([...left, project('Garden')]))
  expect(titles()).toEqual(['Order flour', 'Call home'])
  expect(funnel().getAttribute('aria-label')).toBe('Filters')
  openList()
  expect(listed()).toEqual(['All projects', 'Garden'])
})

// ── A project's first page ──────────────────────────────────────────────────────────────────────

const skeletons = () => document.querySelectorAll('.portal-inbox-scroll [data-slot="skeleton"]').length
const nothing = () => document.querySelector('.portal-sidebar-empty')
const count = (name: string) => strip(name)!.querySelector('.portal-project-count')?.textContent

/** A project as its gateway answers for it. */
const page = (name: string, ...sessions: ReturnType<typeof chat>[]) => ({
  project: {
    id: name,
    repos: [{ groups: [{ id: 'main', sessions }], id: 'main' }],
    sessionCount: sessions.length,
    sessionIds: sessions.map(row => row.id)
  }
})

it.each([
  {
    answer: page('Shop', chat('Old order', 40), chat('Older order', 30)),
    said: '2',
    shown: ['Old order', 'Older order']
  },
  { answer: page('Shop'), said: '0', shown: [] }
])(
  'a project whose first page is on its way shows neither a count nor “no sessions”; then it says $said',
  async ({ answer, said, shown }) => {
    const reply = deferred<unknown>()
    gateway.request.mockReturnValue(reply.promise)
    give([project('Shop', { backend: true })])
    $sessions.set([chat('Call home', 100)])
    mount()
    expect(skeletons()).toBe(0)

    choose('Shop')
    await rest()
    expect(titles()).toEqual([])
    expect(skeletons()).toBeGreaterThan(0)
    expect(nothing()).toBeNull()
    expect(count('Shop')).toBeUndefined()

    await act(async () => reply.resolve(answer))
    await waitFor(() => expect(count('Shop')).toBe(said))
    expect(titles()).toEqual(shown)
    expect(skeletons()).toBe(0)
    expect(Boolean(nothing())).toBe(shown.length === 0)
  }
)

it('a settled project has its shelf and the count of that at once, and still no word of there being no chats', async () => {
  gateway.request.mockReturnValue(new Promise(() => {}))
  give([project('Shop', { backend: true, settledAt: 600 })], { 'Old order': 'Shop' })
  $settledSessions.set([{ ...chat('Old order', 40), settled_at: 900 }])
  mount()

  choose('Shop')
  await rest()
  expect(titles()).toEqual(['Old order'])
  expect(count('Shop')).toBe('1')
  expect(skeletons()).toBe(0)
  expect(nothing()).toBeNull()
})

it('a project with a chat on screen shows that and its count at once, and a first page that fails is not waited for', async () => {
  const reply = deferred<unknown>()
  gateway.request.mockReturnValue(reply.promise)
  give([project('Shop', { backend: true }), project('Attic', { backend: true })], { 'New order': 'Shop' })
  $sessions.set([chat('New order', 100)])
  mount()

  choose('Shop')
  await rest()
  expect(titles()).toEqual(['New order'])
  expect([skeletons(), count('Shop')]).toEqual([0, '1'])

  choose('Attic')
  await rest()
  expect(skeletons()).toBeGreaterThan(0)
  await act(async () => reply.reject(new Error('offline')))
  await waitFor(() => expect(nothing()).toBeTruthy())
  expect(skeletons()).toBe(0)
})
