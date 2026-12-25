import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { StableNavigateProvider } from '@/app/stable-navigate'
import { SidebarProvider } from '@/components/ui/sidebar'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import { createClientSessionState } from '@/lib/chat-runtime'
import { allKeybindActions } from '@/lib/keybinds/actions'
import { agentSidebarKey } from '@/store/agent-sidebar-preferences'
import { $inboxAgentsOpen, $inboxProject, $inboxSidebarChoice, setInboxSidebar } from '@/store/chat-inbox'
import { $inboxOutcomes, noteTurnEnded } from '@/store/inbox-outcomes'
import { $pinnedSessionIds, $sidebarStatusFilter, SESSION_SEARCH_FOCUS_EVENT, setSidebarOrdering } from '@/store/layout'
import { $notifications, clearNotifications } from '@/store/notifications'
import { $portalAgentProjects, $portalProjectSessions, portalProjectCacheKey } from '@/store/portal-projects'
import { setPortalSidebarStyle } from '@/store/portal-sidebar-style'
import { $freshSessionRequest, $newChatProfile, $profiles } from '@/store/profile'
import { $projects } from '@/store/projects'
import { $freshDraftReady, $gatewayState, $messagingSessions, $sessions, $sessionsLoading } from '@/store/session'
import { $sessionColorOverrides, setSessionColorOverride } from '@/store/session-color'
import { currentUserSessionOpen } from '@/store/session-open-intent'
import { $lastSettleUndo, $settledHasMore, $settledSessions, $settledShelfOpen } from '@/store/session-settled'
import {
  $sessionTiles,
  clearAllSessionStates,
  publishSessionState,
  reconcileBusyStatesOnReconnect,
  recordSessionEventScope
} from '@/store/session-states'
import { setPortalPreferred } from '@/store/shell-variant'
import { requestSimplifiedNewSession } from '@/store/simplified-new-session'
import { $subagentsBySession, upsertSubagent } from '@/store/subagents'
import { makeSessionInfo } from '@/test/session-info'

import { clearInboxSelection, runInboxShortcut } from './inbox-selection'
import { InboxSidebar } from './inbox-sidebar'

vi.mock('@/plugins/hermes-bots/i18n', async original =>
  (await import('@/test/bots-screen-mocks')).botsI18nMock(original)
)

/** A gateway that answers the projects RPCs, for the tests that need one. */
const gateway = vi.hoisted(() => ({ request: null as null | ((...args: unknown[]) => Promise<unknown>) }))

vi.mock('@/store/gateway', async importOriginal => {
  const actual = await importOriginal<Record<string, (...args: unknown[]) => unknown>>()
  const settling = { projectSessionsPaging: true, settledSessions: true, waitForCapabilities: async () => {} }

  return {
    ...actual,
    gatewayRouteState: (...args: unknown[]) =>
      gateway.request ? { gateway: settling, open: true } : actual.gatewayRouteState(...args),
    openGatewayForAgent: async (...args: unknown[]) => gateway.request ?? actual.openGatewayForAgent(...args),
    requestGatewayForAgent: (...args: unknown[]) =>
      gateway.request ? gateway.request(...args) : actual.requestGatewayForAgent(...args)
  }
})

const { document } = window
const noop = () => {}
const onResumeSession = vi.fn()
const onArchiveSession = vi.fn()
const settled = vi.fn<(id: string, value: unknown) => void>()
// A gateway that can settle lists `settled_at` on every chat, null while the chat is open.
const chat = (id: string, title: string, last_active: number, extra = {}) =>
  makeSessionInfo({ id, last_active, profile: 'default', settled_at: null, started_at: 50, title, ...extra })
const chats = [
  chat('trip', 'Plan the trip', 400),
  chat('header', 'Fix the header', 300, { project_id: 'web' }),
  chat('notes', 'Write the notes', 200, { project_id: 'web' }),
  chat('research', 'Compare engines', 100, { profile: 'scout' })
]

const web = { owner: { connectionId: 'local', profile: 'default' }, projectId: 'web' }
const defaultKey = agentSidebarKey(web.owner)
const scoutKey = agentSidebarKey({ connectionId: 'local', profile: 'scout' })
const done = (row: ReturnType<typeof chat>, settled_at: number) => ({ ...row, settled_at })
/** Settled along with the project `Website`. */
const along = (row: ReturnType<typeof chat>, settled_at: number) => ({ ...done(row, settled_at), settled_with: 'web' })
/** What the backend lists as settled, and the chats it can read one by one. */
let shelfRows: ReturnType<typeof chat>[] = []
/** The profiles whose settled chats it fails to read. */
let shelfErrors: { error: string; profile: string }[] = []
let shelfReads = 0
let stored: Record<string, ReturnType<typeof chat>> = {}
/** Every match each agent's backend holds, and the search requests it answered. */
let history: Record<string, object[]> = {}
let searches: URLSearchParams[] = []
/** Chats whose settle or reopen the backend refuses, with what it says. */
let refused = new Set<string>()
let refusal = ''
/** What the backend waits for before it answers a settle or a reopen. */
let saving: () => Promise<unknown> = async () => {}

const shelve = (...rows: ReturnType<typeof chat>[]) => {
  shelfRows = rows
  stored = Object.fromEntries(rows.map(row => [row.id, row]))
  $settledSessions.set(rows)
}

async function api({ body, method, path }: { body?: { settled?: boolean }; method?: string; path: string }) {
  const url = new URL(path, 'http://backend')
  const id = url.pathname.split('/')[3] ?? ''

  if (method === 'PATCH') {
    settled(id, body?.settled)
    await saving()

    if (refused.has(id)) {
      throw new Error(refusal)
    }

    return { settled_at: body?.settled ? Date.now() / 1000 : null, settled_changed: true }
  }

  if (url.pathname === '/api/sessions/search') {
    const rows = history[url.searchParams.get('profile')!] ?? []
    const offset = Number(url.searchParams.get('offset'))
    const end = offset + Number(url.searchParams.get('limit'))
    searches.push(url.searchParams)

    return { has_more: end < rows.length, results: rows.slice(offset, end) }
  }

  if (url.searchParams.get('settled') === 'only') {
    shelfReads += 1
    const sessions = shelfErrors.length > 0 ? [] : shelfRows

    return { errors: shelfErrors, limit: 500, offset: 0, sessions, total: sessions.length }
  }

  const row = stored[id] ?? [...$sessions.get(), ...$messagingSessions.get()].find(listed => listed.id === id)

  if (row && url.pathname === `/api/sessions/${id}`) {
    return row
  }

  return { exists: true, runtime_generation: 0, runtime_revision: 0, session_id: id, sessions: [], total: 0 }
}

/** The Filters menu, and the list of projects beside its Project line. */
const openFilter = () => {
  fireEvent.pointerDown(screen.getByRole('button', { name: /^Filters/ }), { button: 0, ctrlKey: false })
  fireEvent.click(screen.getByRole('menuitem', { name: /^Project/ }))
}

const pick = (name: RegExp | string) => screen.getByRole('menuitemradio', { name })

/** What that list says of a project. The rest of the page is out of reach while it is open. */
const inFilter = (name: RegExp) => {
  openFilter()
  const said = pick(name).textContent
  fireEvent.keyDown(pick(name), { key: 'Escape' })

  return said
}

const mount = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <StableNavigateProvider>
          <RootTooltipProvider>
            <SidebarProvider>
              <InboxSidebar
                currentView="chat"
                onArchiveSession={onArchiveSession}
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
            </SidebarProvider>
          </RootTooltipProvider>
        </StableNavigateProvider>
      </MemoryRouter>
    </QueryClientProvider>
  )

const titlesIn = (root: ParentNode) =>
  [...root.querySelectorAll('[data-slot="session-title"]')].map(title => title.textContent)
const region = (name: string) => screen.queryByRole('region', { name })
const list = () => document.querySelector('[data-slot="inbox-list"]')!
const run = (id: string, state: object) =>
  act(() => publishSessionState(`rt-${id}`, { ...createClientSessionState(id), ...state }))
const finish = (id: string) =>
  act(() => noteTurnEnded({ kind: 'finished', runtimeId: `rt-${id}`, storedSessionId: id }))

beforeEach(() => {
  setPortalPreferred(true)
  setInboxSidebar(true)
  Object.defineProperty(window, 'hermesDesktop', { configurable: true, value: { api } })
  onResumeSession.mockClear()
  settled.mockClear()
  clearNotifications()
  clearAllSessionStates()
  $profiles.set([{ name: 'default', is_default: true }, { name: 'scout' }] as typeof $profiles.value)
  $gatewayState.set('idle')
  $sessions.set(chats)
  $messagingSessions.set([])
  $sessionsLoading.set(false)
  shelve()
  shelfErrors = []
  shelfReads = 0
  history = {}
  searches = []
  refused = new Set()
  refusal = 'could not be saved'
  saving = async () => {}
  onArchiveSession.mockClear()
  $portalProjectSessions.set({})
  $settledShelfOpen.set(false)
  $lastSettleUndo.set(null)
  $inboxAgentsOpen.set(false)
  $inboxProject.set(null)
  $inboxOutcomes.set({})
  $subagentsBySession.set({})
  $pinnedSessionIds.set([])
  setSidebarOrdering('updated')
  $portalAgentProjects.set({
    [defaultKey]: {
      projects: [
        { createdAt: 1, id: 'web', name: 'Website' },
        { createdAt: 2, id: 'quiet', name: 'Quiet' }
      ],
      sessionProject: { header: 'web', notes: 'web' }
    }
  })
})

afterEach(() => {
  cleanup()
  gateway.request = null
  clearInboxSelection()
  $freshDraftReady.set(false)
  $sessionTiles.set([])
  $sidebarStatusFilter.set([])
  $projects.set([])
  $sessionColorOverrides.set({})
  $inboxSidebarChoice.set(null)
  vi.useRealTimers()
  setPortalSidebarStyle('cards')
  setPortalPreferred(false)
  Reflect.deleteProperty(window, 'hermesDesktop')
})

it('lists every chat once by activity, naming a project or another agent only where there is one', () => {
  mount()

  expect(titlesIn(document)).toEqual(['Plan the trip', 'Fix the header', 'Write the notes', 'Compare engines'])
  expect(within(list() as HTMLElement).getAllByRole('button', { name: 'Show project: Website' })).toHaveLength(2)

  const trip = screen.getByText('Plan the trip').closest('.portal-session-item')!
  expect(trip.querySelector('[data-slot="inbox-detail"]')).toBeNull()

  const scout = screen.getByText('Compare engines').closest('.portal-session-item')!
  expect(scout.querySelector('[data-slot="inbox-detail"]')?.textContent?.toLowerCase()).toContain('scout')
})

it('raises a chat that needs the user, docks a running one, and labels a finished one', () => {
  vi.useFakeTimers()
  mount()

  run('notes', { needsInput: true })
  expect(titlesIn(region('Needs input')!)).toEqual(['Write the notes'])

  run('header', { busy: true })
  expect(region('Working')).toBeNull()
  act(() => void vi.advanceTimersByTime(2_100))
  expect(titlesIn(region('Working')!)).toEqual(['Fix the header'])
  expect(titlesIn(list())).not.toContain('Fix the header')

  run('header', { busy: false })
  finish('header')
  expect(region('Working')).toBeNull()

  const row = screen.getByText('Fix the header').closest<HTMLElement>('.portal-session-item')!
  expect(within(row).getByText('Finished')).toBeTruthy()
  expect(row.getAttribute('data-outcome')).toBe('finished')
  expect(titlesIn(region('Finished')!)).toEqual(['Fix the header'])
})

it('a chat whose turn ended with work still in the background stays in Working until that is over', () => {
  vi.useFakeTimers()
  mount()
  run('header', { busy: true })
  act(() => void vi.advanceTimersByTime(2_100))

  const child = { goal: 'Look it up', status: 'running', subagent_id: 'child', task_index: 0 }
  act(() => upsertSubagent('rt-header', child, true, 'subagent.start'))
  run('header', { busy: false })
  finish('header')
  expect(titlesIn(region('Working')!)).toEqual(['Fix the header'])
  expect(screen.queryByText('Finished')).toBeNull()

  act(() => upsertSubagent('rt-header', { ...child, status: 'completed' }, false, 'subagent.complete'))
  expect(region('Working')).toBeNull()
  expect(titlesIn(region('Finished')!)).toEqual(['Fix the header'])
})

it('Mark as read takes the label away', async () => {
  $sessions.set(chats.map(row => (row.id === 'header' ? { ...row, unread: true } : row)))
  mount()
  finish('header')
  const row = screen.getByText('Fix the header').closest<HTMLElement>('.portal-session-item')!
  expect(within(row).getByText('Finished')).toBeTruthy()

  fireEvent.contextMenu(within(row).getByText('Fix the header'))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Mark as read' }))
  await waitFor(() => expect(screen.queryByText('Finished')).toBeNull())
})

it('a project label shows that project alone, with its count, and clears', () => {
  mount()
  fireEvent.click(screen.getAllByRole('button', { name: 'Show project: Website' })[0])

  expect(onResumeSession).not.toHaveBeenCalled()
  expect(titlesIn(document)).toEqual(['Fix the header', 'Write the notes'])
  const header = region('Website')!
  expect(header.textContent).toContain('2')
  expect(screen.queryByRole('button', { name: 'Show project: Website' })).toBeNull()

  fireEvent.click(within(header).getByRole('button', { name: 'Show all chats' }))
  expect(titlesIn(document)).toHaveLength(4)
})

it('settles the shown project in one click and goes back to all chats', async () => {
  mount()
  act(() => $inboxProject.set(web))
  fireEvent.click(within(region('Website')!).getByRole('button', { name: 'Settle project: Website' }))

  await waitFor(() => expect(settled.mock.calls.map(([id]) => id).sort()).toEqual(['header', 'notes']))
  await waitFor(() => expect($inboxProject.get()).toBeNull())
  expect($notifications.get()[0]?.action?.label).toBe('Undo')
})

it('New chat always starts the default agent with no project, whatever was picked before', () => {
  mount()
  expect(screen.queryByRole('button', { name: /New session in/i })).toBeNull()

  act(() => $inboxProject.set(web))
  fireEvent.click(screen.getByRole('button', { name: 'Agents' }))
  fireEvent.click(screen.getByRole('button', { name: /^New (chat|session): scout/i }))
  expect($newChatProfile.get()).toBe('scout')
  expect($inboxProject.get()).toBeNull()

  act(() => $inboxProject.set(web))
  const before = $freshSessionRequest.get()
  act(() => void expect(requestSimplifiedNewSession()).toBe(true))
  expect($freshSessionRequest.get()).not.toBe(before)
  expect($newChatProfile.get()).toBe('default')
  expect($inboxProject.get()).toBeNull()
})

it('has no devices, group chats or agent cards, and keeps Agents folded under Settled', () => {
  mount()

  expect(document.querySelector('[data-slot="gateway-group"], [data-slot="agent-heading"]')).toBeNull()
  expect(region('Agents')!.querySelector('[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false')
})

it('a row’s menu offers no new tab, which nothing here would show', async () => {
  mount()
  fireEvent.contextMenu(screen.getByText('Plan the trip'))
  expect(await screen.findByRole('menuitem', { name: 'Settle' })).toBeTruthy()
  expect(screen.queryByRole('menuitem', { name: /new tab/i })).toBeNull()
})

it('the second click of a double click does not settle the chat that moved up', async () => {
  mount()
  const check = screen.getByRole('button', { name: 'Settle: Plan the trip' })
  fireEvent.click(check, { detail: 2 })
  expect(settled).not.toHaveBeenCalled()
  fireEvent.click(check, { detail: 1 })
  await waitFor(() => expect(settled).toHaveBeenCalledWith('trip', true))
  expect(settled).toHaveBeenCalledTimes(1)
})

it('Pinned leads the list, says how a pinned chat is doing, and keeps every pin when one project is shown', () => {
  vi.useFakeTimers()
  $pinnedSessionIds.set(['notes', 'trip'])
  mount()
  run('header', { needsInput: true })
  run('notes', { busy: true })
  act(() => void vi.advanceTimersByTime(2_100))
  finish('trip')

  const sections = [...document.querySelectorAll('.portal-inbox-scroll > section')].map(el =>
    el.getAttribute('aria-label')
  )
  expect(sections).toEqual(['Pinned', 'Needs input'])
  expect(titlesIn(region('Pinned')!)).toEqual(['Write the notes', 'Plan the trip'])
  expect(within(region('Pinned')!).getByText('Finished')).toBeTruthy()
  expect(region('Working')).toBeNull()
  expect(titlesIn(document)).toHaveLength(4)

  act(() => $inboxProject.set(web))
  expect(titlesIn(region('Pinned')!)).toEqual(['Write the notes'])
  act(() => $inboxProject.set(null))
  expect($pinnedSessionIds.get()).toEqual(['notes', 'trip'])

  act(() => $pinnedSessionIds.set(['trip']))
  expect(titlesIn(region('Working')!)).toEqual(['Write the notes'])
})

const settleWebsite = (settledAt: number, sessionProject: Record<string, string> = { header: 'web', notes: 'web' }) =>
  $portalAgentProjects.set({
    [defaultKey]: {
      projects: [
        { createdAt: 1, id: 'web', name: 'Website', settledAt },
        { createdAt: 2, id: 'quiet', name: 'Quiet', settledAt }
      ],
      sessionProject
    }
  })

it('Settled is one flat list in the order chats were settled, each row still naming its project', async () => {
  settleWebsite(600)
  $sessions.set([chats[3]])
  shelve(done(chats[0], 800), done(chats[1], 900), done(chats[2], 700))
  $settledShelfOpen.set(true)
  $gatewayState.set('open')
  mount()

  const shelf = region('Settled')!
  // The backend's page arrives least active first here; the shelf is by settle time all the same.
  await waitFor(() => expect(titlesIn(shelf)).toEqual(['Fix the header', 'Plan the trip', 'Write the notes']))
  expect(shelf.querySelector('[data-slot="settled-project"]')).toBeNull()
  expect(within(shelf).getAllByRole('button', { name: 'Show project: Website' })).toHaveLength(2)
})

it('Settled offers the chats past its first page', async () => {
  shelve(done(chats[0], 800))
  $settledShelfOpen.set(true)
  $settledHasMore.set(true)
  mount()

  fireEvent.click(within(region('Settled')!).getByRole('button', { name: 'Load more' }))
  await waitFor(() => expect(within(region('Settled')!).queryByRole('button', { name: /Load/ })).toBeNull())
  expect(titlesIn(region('Settled')!)).toEqual(['Plan the trip'])
})

it('a project chosen in the filter narrows every section to it, and the next one chosen takes its place', () => {
  const old = chat('old', 'Old fix', 60, { project_id: 'web' })
  const projects = $portalAgentProjects.get()
  $portalAgentProjects.set({
    [defaultKey]: { ...projects[defaultKey], sessionProject: { header: 'web', notes: 'web', old: 'web' } },
    // The same id under another agent is another project.
    [scoutKey]: { projects: [{ createdAt: 1, id: 'web', name: 'Research' }], sessionProject: { research: 'web' } }
  })
  $pinnedSessionIds.set(['notes', 'trip'])
  shelve(done(chat('misc', 'Loose end', 70), 950), done(old, 900))
  $settledShelfOpen.set(true)
  mount()
  openFilter()
  expect(pick('All projects').getAttribute('aria-checked')).toBe('true')

  fireEvent.click(pick('Website'))
  expect(titlesIn(region('Pinned')!)).toEqual(['Write the notes'])
  expect(titlesIn(list())).toEqual(['Fix the header'])
  expect(titlesIn(region('Settled')!)).toEqual(['Old fix'])

  const header = region('Website')!
  expect(header.getAttribute('data-slot')).toBe('inbox-project-header')
  expect(within(header).getByRole('button', { name: 'Settle project: Website' })).toBeTruthy()

  openFilter()
  const checked = ['All projects', 'Website', 'Research', 'Quiet'].filter(
    name => pick(name).getAttribute('aria-checked') === 'true'
  )
  expect(checked).toEqual(['Website'])

  fireEvent.click(pick('Research'))
  expect(titlesIn(list())).toEqual(['Compare engines'])
  expect([region('Pinned'), region('Settled'), region('Website')]).toEqual([null, null, null])
  expect(within(region('Research')!).getByRole('button', { name: 'Settle project: Research' })).toBeTruthy()

  openFilter()
  fireEvent.click(pick('All projects'))
  expect(region('Research')).toBeNull()
  expect(titlesIn(list())).toHaveLength(2)
  expect(titlesIn(region('Pinned')!)).toHaveLength(2)
  expect(titlesIn(region('Settled')!)).toHaveLength(2)
})

it('a search looks only through the chosen project', async () => {
  mount()
  act(() => $inboxProject.set(web))
  fireEvent.click(screen.getByRole('button', { name: /search/i }))
  fireEvent.change(screen.getByLabelText(/search/i, { selector: 'input' }), { target: { value: 'the' } })

  await waitFor(() => expect(titlesIn(list())).toEqual(['Fix the header', 'Write the notes']))
  expect(region('Website')).toBeTruthy()
})

/** A stored chat as the backend's paged search reports it. */
const found = (n: number, extra = {}) => ({
  cwd: null,
  git_repo_root: null,
  last_active: 50 - n / 1000,
  model: null,
  pinned: false,
  project_id: null,
  role: null,
  session_id: `old-${n}`,
  session_started: 10,
  settled_at: null,
  snippet: 'comet',
  source: 'desktop',
  title: `Comet ${n}`,
  ...extra
})

const searchFor = (value: string) => {
  if (!screen.queryByLabelText(/search/i, { selector: 'input' })) {
    fireEvent.click(screen.getByRole('button', { name: /search/i }))
  }

  fireEvent.change(screen.getByLabelText(/search/i, { selector: 'input' }), { target: { value } })
}

const moreButton = () => document.querySelector<HTMLButtonElement>('.portal-inbox-scroll [data-load-more]')

it('a search reaches chats no list has loaded, a page at a time, filed and tagged like the rest', async () => {
  history.default = Array.from({ length: 70 }, (_, n) => found(n))
  history.default[0] = found(0, { project_id: 'web' })
  history.default[1] = found(1, { settled_at: 900 })
  history.scout = [found(500, { profile: 'scout' })]
  mount()
  const before = titlesIn(document)
  searchFor('comet')

  await waitFor(() => expect(screen.getByText('Comet 0')).toBeTruthy())
  const row = (title: string) => screen.getByText(title).closest<HTMLElement>('.portal-session-item')!
  expect(within(row('Comet 0')).getByRole('button', { name: 'Show project: Website' })).toBeTruthy()
  expect(within(row('Comet 1')).getByText('Settled')).toBeTruthy()
  expect(row('Comet 500').querySelector('[data-slot="inbox-detail"]')?.textContent?.toLowerCase()).toContain('scout')
  expect(screen.queryByText('Comet 69')).toBeNull()

  fireEvent.click(moreButton()!)
  await waitFor(() => expect(screen.getByText('Comet 69')).toBeTruthy())
  expect(moreButton()).toBeNull()

  searchFor('')
  expect(titlesIn(document)).toEqual(before)
})

it('a search in one project reads on past other chats until it finds that project, by folder or by assignment', async () => {
  const projects = $portalAgentProjects.get()[defaultKey]
  $portalAgentProjects.set({
    [defaultKey]: {
      ...projects,
      projects: [{ createdAt: 1, folders: ['/work/site'], id: 'web', name: 'Website' }]
    }
  })
  history.default = Array.from({ length: 260 }, (_, n) => found(n))
  history.default[240] = found(240, { cwd: '/work/site/docs' })
  history.default[250] = found(250, { project_id: 'web' })
  history.default[251] = found(251, { cwd: '/work/site', project_id: '' })
  mount()
  act(() => $inboxProject.set(web))
  searchFor('comet')

  // The first page landed and held none of the project's chats: that is not "no results".
  await waitFor(() => expect(searches.length).toBeGreaterThan(1))
  expect(document.querySelector('.portal-sidebar-empty')).toBeNull()
  await waitFor(() => expect(titlesIn(list())).toEqual(['Comet 240', 'Comet 250']))
  // The project is the default agent's, so no other agent was asked.
  expect(new Set(searches.map(params => params.get('profile')))).toEqual(new Set(['default']))
  await waitFor(() => expect(moreButton()).toBeNull())
})

it('a search in a project with no match says so once the history is read to its end', async () => {
  history.default = Array.from({ length: 130 }, (_, n) => found(n))
  mount()
  act(() => $inboxProject.set(web))
  searchFor('comet')

  await waitFor(() => expect(document.querySelector('.portal-sidebar-empty')).toBeTruthy())
  expect(searches.map(params => Number(params.get('offset')))).toEqual([0, 100])
  expect(moreButton()).toBeNull()
})

it('a search with no match says so outside the chat list, which is hidden while it holds no chat', async () => {
  mount()
  searchFor('nothing like this')

  const line = await waitFor(() => {
    const found = document.querySelector<HTMLElement>('.portal-sidebar-empty')
    expect(found?.textContent).toContain('nothing like this')

    return found!
  })

  // portal-sidebar.css takes a `.portal-agent-sessions` without a chat row out of the layout, and its contents with it.
  expect(line.closest('.portal-agent-sessions')).toBeNull()
  expect(line.getAttribute('role')).toBe('status')
})

it('a settled chat reopened from a search stays reopened when the list refreshes without it', async () => {
  history.default = [found(1, { settled_at: 900 })]
  mount()
  searchFor('comet')
  fireEvent.click(await screen.findByRole('button', { name: 'Reopen: Comet 1' }))
  await waitFor(() => expect(settled).toHaveBeenCalledWith('old-1', false))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Settle: Comet 1' })).toBeTruthy())

  act(() => $sessions.set(chats))
  expect(screen.getByRole('button', { name: 'Settle: Comet 1' })).toBeTruthy()
})

it("a search in one project leaves out that project's chats that do not match", async () => {
  $portalProjectSessions.set({
    [portalProjectCacheKey(web.owner, 'web')]: {
      failed: false,
      loading: false,
      sessionCount: 1,
      sessionIds: ['deep'],
      sessions: [chat('deep', 'Older header work', 20, { project_id: 'web' })]
    }
  })
  const projects = $portalAgentProjects.get()[defaultKey]
  $portalAgentProjects.set({
    [defaultKey]: { ...projects, projects: projects.projects.map(project => ({ ...project, backend: true })) }
  })
  history.default = [found(1, { project_id: 'web' })]
  mount()
  act(() => $inboxProject.set(web))
  expect(titlesIn(list())).toContain('Older header work')
  searchFor('comet')

  await waitFor(() => expect(titlesIn(list())).toEqual(['Comet 1']))
})

it('a settled project is chosen in the filter, shows its settled chats, and reopens as the batch it was settled as', async () => {
  const earlier = chat('earlier', 'Settled long before', 60)
  const deep = chat('deep', 'Past the loaded page', 65, { project_id: 'web' })
  settleWebsite(600, { earlier: 'web', header: 'web', notes: 'web' })
  $sessions.set([chats[0], chats[3]])
  shelve(along(chats[1], 900), along(chats[2], 700), done(earlier, 300))
  mount()
  openFilter()

  expect(pick(/^Website/).textContent).toContain('Settled')
  expect(pick(/^Quiet/).textContent).toContain('Settled')
  fireEvent.click(pick(/^Website/))

  // The drawer is folded, yet the project's chats are what the screen shows.
  expect($settledShelfOpen.get()).toBe(false)
  expect(titlesIn(region('Settled')!)).toEqual(['Fix the header', 'Write the notes', 'Settled long before'])
  const header = region('Website')!
  expect(within(header).queryByRole('button', { name: /Settle project/ })).toBeNull()

  // The backend holds one more of the batch than the shelf has read.
  shelfRows = [...shelfRows, along(deep, 650)]
  fireEvent.click(within(header).getByRole('button', { name: 'Reopen: Website' }))

  await waitFor(() => expect(settled.mock.calls.map(([id]) => id).sort()).toEqual(['deep', 'header', 'notes']))
  expect(settled.mock.calls.every(([, value]) => value === false)).toBe(true)
  await waitFor(() => expect($portalAgentProjects.get()[defaultKey].projects[0].settledAt).toBeUndefined())
  expect($inboxProject.get()?.projectId).toBe('web')
})

it.each([
  { fail: () => void (refused = new Set(['notes'])), what: 'one of its chats could not be reopened' },
  {
    fail: () => void (shelfErrors = [{ error: 'disk I/O error', profile: 'default' }]),
    what: 'its settled chats could not all be read'
  }
])('Reopen leaves a project settled where $what, and says so', async ({ fail }) => {
  settleWebsite(600)
  $sessions.set([chats[0], chats[3]])
  shelve(along(chats[1], 900), along(chats[2], 700))
  mount()
  act(() => $inboxProject.set(web))
  fail()
  fireEvent.click(within(region('Website')!).getByRole('button', { name: 'Reopen: Website' }))

  await waitFor(() => expect($notifications.get().map(shown => shown.kind)).toEqual(['error']))
  expect($portalAgentProjects.get()[defaultKey].projects[0].settledAt).toBe(600)
})

it('a new message brings back that chat and its project, not the chats settled with it', () => {
  settleWebsite(600)
  $sessions.set([chats[0], chats[3]])
  shelve(done(chats[1], 900), done(chats[2], 900))
  $settledShelfOpen.set(true)
  mount()
  expect(inFilter(/^Website/)).toContain('Settled')

  act(() => $sessions.set([chats[0], chats[3], { ...done(chats[1], 900), last_active: 1_000 }]))

  expect(titlesIn(list())).toEqual(['Fix the header', 'Plan the trip', 'Compare engines'])
  expect(titlesIn(region('Settled')!)).toEqual(['Write the notes'])
  expect(inFilter(/^Website/)).not.toContain('Settled')
})

it('a pinned chat keeps no project from being settled, and an open one that no list has read does', () => {
  settleWebsite(600)
  $sessions.set([chats[0], chats[1], chats[3]])
  $pinnedSessionIds.set(['header'])
  shelve(done(chats[2], 900))
  mount()
  expect(titlesIn(region('Pinned')!)).toEqual(['Fix the header'])
  expect(inFilter(/^Website/)).toContain('Settled')

  /** What the project's gateway counts as its open chats. */
  const counts = (...sessionIds: string[]) =>
    act(() => {
      const { projects, sessionProject } = $portalAgentProjects.get()[defaultKey]
      const entry = { failed: false, loading: false, sessionCount: sessionIds.length, sessionIds, sessions: null }
      $portalProjectSessions.set({ [portalProjectCacheKey(web.owner, 'web')]: entry })
      $portalAgentProjects.set({
        [defaultKey]: { projects: projects.map(project => ({ ...project, backend: true })), sessionProject }
      })
    })

  counts('header')
  expect(inFilter(/^Website/)).toContain('Settled')
  counts('header', 'deep')
  expect(inFilter(/^Website/)).not.toContain('Settled')
})

it('settling a project leaves alone a chat settled before it, and Undo does not reopen that chat', async () => {
  const earlier = done(chat('earlier', 'Settled long before', 60), 300)
  const projects = $portalAgentProjects.get()
  $portalAgentProjects.set({
    [defaultKey]: { ...projects[defaultKey], sessionProject: { earlier: 'web', header: 'web', notes: 'web' } }
  })
  shelve(earlier)
  mount()
  act(() => $inboxProject.set(web))
  fireEvent.click(within(region('Website')!).getByRole('button', { name: 'Settle project: Website' }))

  await waitFor(() => expect($notifications.get()[0]?.action?.label).toBe('Undo'))
  expect(settled.mock.calls.map(([id]) => id).sort()).toEqual(['header', 'notes'])

  settled.mockClear()
  act(() => $notifications.get()[0].action!.onClick())
  await waitFor(() => expect(settled.mock.calls.map(([id]) => id).sort()).toEqual(['header', 'notes']))
  expect(settled.mock.calls.every(([, value]) => value === false)).toBe(true)
})

it('settling a project takes its chats that a search hides, but not the ones settled before', async () => {
  $sessions.set([...chats, chat('gone', 'Settled a moment ago', 150, { project_id: 'web' })])
  $messagingSessions.set([chat('phone', 'From the phone', 250, { project_id: 'web', source: 'telegram' })])
  shelve(done(chat('gone', 'Settled a moment ago', 150), 900))
  mount()
  act(() => $inboxProject.set(web))
  searchFor('header')
  await waitFor(() => expect(titlesIn(list())).toEqual(['Fix the header']))
  fireEvent.click(within(region('Website')!).getByRole('button', { name: 'Settle project: Website' }))

  await waitFor(() => expect($notifications.get()).toHaveLength(1))
  expect(settled.mock.calls.map(([id]) => id).sort()).toEqual(['header', 'notes', 'phone'])
})

it('a project chosen while the one before is still being settled stays chosen, with its own actions ready', async () => {
  let save = () => {}
  const saved = new Promise<void>(resolve => (save = resolve))
  saving = () => saved
  mount()
  act(() => $inboxProject.set(web))
  fireEvent.click(within(region('Website')!).getByRole('button', { name: 'Settle project: Website' }))
  await waitFor(() => expect(settled).toHaveBeenCalled())

  openFilter()
  fireEvent.click(pick('Quiet'))
  const next = within(region('Quiet')!).getByRole<HTMLButtonElement>('button', { name: 'Settle project: Quiet' })
  expect(next.disabled).toBe(false)

  save()
  await waitFor(() => expect($notifications.get()[0]?.message).toBe('Settled Website with 2 chats.'))
  await act(() => new Promise(resolve => setTimeout(resolve, 20)))
  expect($inboxProject.get()?.projectId).toBe('quiet')
})

// ── Day separators ──────────────────────────────────────────────────────────────────────────────

const seconds = (...parts: [number, number, number, number?, number?, number?]) => new Date(...parts).getTime() / 1000
/** Headings and chat titles in the order the screen has them. */
const outline = (root: ParentNode) =>
  [...root.querySelectorAll('[data-slot="inbox-day"], [data-slot="session-title"]')].map(el => el.textContent)

function mountDays() {
  vi.useFakeTimers({ now: new Date(2026, 5, 10, 23, 59, 30) })
  $sessions.set([
    chat('late', 'Late tonight', seconds(2026, 5, 10, 23)),
    chat('morning', 'This morning', seconds(2026, 5, 10, 8)),
    chat('lunch', 'Lunch yesterday', seconds(2026, 5, 9, 12)),
    chat('week', 'Earlier this week', seconds(2026, 5, 5, 12)),
    chat('spring', 'Back in spring', seconds(2026, 4, 1, 12)),
    chat('kept', 'Kept in view', seconds(2026, 5, 9, 9))
  ])
  $pinnedSessionIds.set(['kept'])
  shelve(
    done(chat('closed', 'Closed tonight', seconds(2026, 4, 2)), seconds(2026, 5, 10, 22)),
    done(chat('shut', 'Shut long ago', seconds(2026, 4, 1)), seconds(2026, 4, 3))
  )
  $settledShelfOpen.set(true)
  mount()
}

it('heads the resting list by the day of each chat, and Settled by the day it was settled', () => {
  mountDays()

  expect(outline(list())).toEqual([
    'Today',
    'Late tonight',
    'This morning',
    'Yesterday',
    'Lunch yesterday',
    'Previous 7 days',
    'Earlier this week',
    'Older',
    'Back in spring'
  ])
  // Settled tonight, whenever the chat was last active.
  expect(outline(region('Settled')!)).toEqual(['Today', 'Closed tonight', 'Older', 'Shut long ago'])

  const headings = within(list() as HTMLElement).getAllByRole('heading')
  expect(headings.map(heading => heading.textContent)).toEqual(['Today', 'Yesterday', 'Previous 7 days', 'Older'])
  expect(headings.every(heading => heading.tabIndex < 0)).toBe(true)
})

it('the headings move on at local midnight without a reload', () => {
  mountDays()
  act(() => void vi.advanceTimersByTime(60_000))

  expect(outline(list())).toEqual([
    'Yesterday',
    'Late tonight',
    'This morning',
    'Previous 7 days',
    'Lunch yesterday',
    'Earlier this week',
    'Older',
    'Back in spring'
  ])
  expect(outline(region('Settled')!)).toEqual(['Yesterday', 'Closed tonight', 'Older', 'Shut long ago'])
})

it('Pinned, Needs input, Working, a search and a list in another order carry no day headings', () => {
  mountDays()
  run('morning', { needsInput: true })
  run('lunch', { busy: true })
  act(() => void vi.advanceTimersByTime(2_100))

  for (const name of ['Pinned', 'Needs input', 'Working']) {
    expect(region(name)!.querySelector('[data-slot="inbox-day"]'), name).toBeNull()
    expect(titlesIn(region(name)!)).toHaveLength(1)
  }

  act(() => setSidebarOrdering('created'))
  expect(list().querySelector('[data-slot="inbox-day"]')).toBeNull()
  expect(region('Settled')!.querySelector('[data-slot="inbox-day"]')).toBeTruthy()

  act(() => setSidebarOrdering('updated'))
  expect(list().querySelector('[data-slot="inbox-day"]')).toBeTruthy()
  searchFor('the')
  expect(document.querySelector('[data-slot="inbox-day"]')).toBeNull()
})

// ── Picking several chats ───────────────────────────────────────────────────────────────────────

const rowOf = (title: string) => screen.getByText(title).closest<HTMLElement>('.portal-session-item')!
const openButton = (title: string) => rowOf(title).querySelector<HTMLElement>('.portal-session-open')!
const click = (title: string, modifiers: object = { metaKey: true }) => fireEvent.click(openButton(title), modifiers)
const picked = () => titlesIn(document).filter(title => rowOf(title!).hasAttribute('data-selected'))
const bar = () => screen.queryByRole('toolbar')
const said = () => document.querySelector('[data-slot="inbox-selection-status"]')!
const settledCalls = (value: boolean) =>
  settled.mock.calls
    .filter(([, to]) => to === value)
    .map(([id]) => id)
    .sort()

it('Cmd or Ctrl click picks chats without opening them, Shift click takes the range, and a plain click opens and lets go', () => {
  mount()
  expect(bar()).toBeNull()
  expect(document.querySelector('input[type="checkbox"]')).toBeNull()

  click('Plan the trip')
  expect(picked()).toEqual(['Plan the trip'])
  expect(openButton('Plan the trip').getAttribute('aria-pressed')).toBe('true')
  // A row marked so gives its age up to its actions under the pointer; a picked one has none to show.
  expect(rowOf('Plan the trip').hasAttribute('data-actions')).toBe(false)
  expect(rowOf('Fix the header').hasAttribute('data-actions')).toBe(true)
  expect(within(bar()!).getByText('1 selected')).toBeTruthy()

  click('Write the notes', { shiftKey: true })
  expect(picked()).toEqual(['Plan the trip', 'Fix the header', 'Write the notes'])
  expect(said().getAttribute('aria-live')).toBe('polite')
  expect(said().textContent).toBe('3 selected')

  click('Fix the header', { ctrlKey: true })
  expect(picked()).toEqual(['Plan the trip', 'Write the notes'])
  expect(onResumeSession).not.toHaveBeenCalled()

  click('Fix the header', {})
  expect(onResumeSession).toHaveBeenCalledWith('header', expect.objectContaining({ id: 'header' }))
  expect(picked()).toEqual([])
  expect(bar()).toBeNull()
  expect(said().textContent).toBe('')
})

it('the clicks a row already answered to with more than one modifier still do what they did', () => {
  mount()
  click('Plan the trip')
  click('Fix the header', { altKey: true, shiftKey: true })

  expect(onArchiveSession).toHaveBeenCalledWith('header', expect.objectContaining({ id: 'header' }))
  expect(picked()).toEqual(['Plan the trip'])
})

it("Select in a row's menu starts picking by plain click, and Escape lets go before anything else hears it", async () => {
  mount()
  fireEvent.contextMenu(openButton('Plan the trip'))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Select' }))
  expect(picked()).toEqual(['Plan the trip'])
  expect(openButton('Fix the header').getAttribute('aria-pressed')).toBe('false')

  click('Fix the header', {})
  expect(picked()).toEqual(['Plan the trip', 'Fix the header'])
  expect(onResumeSession).not.toHaveBeenCalled()

  const heard = vi.fn()
  window.addEventListener('keydown', heard)
  fireEvent.keyDown(openButton('Fix the header'), { key: 'Escape' })
  expect(picked()).toEqual([])
  expect(heard).not.toHaveBeenCalled()

  fireEvent.keyDown(openButton('Fix the header'), { key: 'Escape' })
  expect(heard).toHaveBeenCalledTimes(1)
  window.removeEventListener('keydown', heard)

  click('Fix the header', {})
  expect(onResumeSession).toHaveBeenCalledTimes(1)
  expect(openButton('Fix the header').hasAttribute('aria-pressed')).toBe(false)
})

/** Two chats on the Settled shelf, open. */
function shelveTwo() {
  shelve(done(chat('old', 'Old fix', 60), 900), done(chat('older', 'Older fix', 50), 800))
  $settledShelfOpen.set(true)
}

it('pinned, running, waiting and unsent chats are not picked, so the count is what Settle settles and what Undo brings back', async () => {
  $sessions.set([...chats, chat('spare', 'Spare idea', 350)])
  $pinnedSessionIds.set(['header'])
  $freshDraftReady.set(true)
  mount()
  run('notes', { needsInput: true })
  run('research', { busy: true })
  const unpicked = ['Fix the header', 'Write the notes', 'Compare engines']
  const draft = document.querySelector<HTMLElement>('.portal-session-row[data-provisional] .portal-session-open')!

  for (const title of unpicked) {
    click(title)
  }

  fireEvent.click(draft, { metaKey: true })
  expect(picked()).toEqual([])
  expect(said().textContent).toBe('')

  // A range starts on none of them, but may end on any and steps over the others.
  click('Fix the header', { shiftKey: true })
  expect(picked()).toEqual([])
  click('Plan the trip')
  click('Fix the header', { shiftKey: true })
  click('Compare engines', { shiftKey: true })
  fireEvent.click(draft, { shiftKey: true })
  expect(picked().sort()).toEqual(['Plan the trip', 'Spare idea'])
  expect(said().textContent).toBe('2 selected')

  // Nor does the menu offer it, where the row's own Settle still takes a pinned chat.
  fireEvent.contextMenu(openButton('Fix the header'))
  expect(await screen.findByRole('menuitem', { name: 'Settle' })).toBeTruthy()
  expect(screen.queryByRole('menuitem', { name: 'Select' })).toBeNull()
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())

  // None of those clicks went on to what they do in a list without picking: open, pin, or a new tab.
  expect(onResumeSession).not.toHaveBeenCalled()
  expect($sessionTiles.get()).toEqual([])
  expect($pinnedSessionIds.get()).toEqual(['header'])

  fireEvent.click(within(bar()!).getByRole('button', { name: 'Settle' }))
  await waitFor(() => expect($notifications.get()).toHaveLength(1))
  expect(settledCalls(true)).toEqual(['spare', 'trip'])
  expect($notifications.get()[0].message).toBe('Settled 2 chats.')
  expect(picked()).toEqual([])

  act(() => $notifications.get()[0].action!.onClick())
  await waitFor(() => expect(settledCalls(false)).toEqual(['spare', 'trip']))
  expect(settled).toHaveBeenCalledTimes(4)
})

it('while plain clicks pick, one on a chat that cannot be picked opens nothing and keeps the picks', async () => {
  $pinnedSessionIds.set(['header'])
  mount()
  fireEvent.contextMenu(openButton('Plan the trip'))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Select' }))

  click('Fix the header', {})
  expect(picked()).toEqual(['Plan the trip'])
  expect(openButton('Fix the header').hasAttribute('aria-pressed')).toBe(false)
  expect(onResumeSession).not.toHaveBeenCalled()
})

it('a selection is of one side of Settled: a pick on the other starts over there, with the one verb it has', () => {
  shelveTwo()
  mount()
  const verbs = () =>
    within(bar()!)
      .getAllByRole('button')
      .map(button => button.textContent)

  click('Plan the trip')
  click('Write the notes')
  expect(verbs()).toEqual(['Settle', ''])

  click('Old fix')
  expect(picked()).toEqual(['Old fix'])
  expect(said().textContent).toBe('1 selected')
  expect(verbs()).toEqual(['Reopen', ''])

  click('Older fix', { shiftKey: true })
  expect(picked()).toEqual(['Old fix', 'Older fix'])

  // A range from the shelf does not reach back over the open chats: it starts with the one clicked.
  click('Fix the header', { shiftKey: true })
  expect(picked()).toEqual(['Fix the header'])
  expect(verbs()).toEqual(['Settle', ''])
  expect(document.querySelector('[role="checkbox"], input[type="checkbox"]')).toBeNull()
})

it.each([
  {
    all: 'Settled 1 chat.',
    failing: { id: 'header', title: 'Fix the header' },
    going: { id: 'trip', title: 'Plan the trip' },
    none: '1 could not be settled. Try again.',
    settles: true,
    some: 'Settled 1 chat. 1 could not be settled. Try again.',
    verb: 'Settle'
  },
  {
    all: 'Reopened 1 chat.',
    failing: { id: 'older', title: 'Older fix' },
    going: { id: 'old', title: 'Old fix' },
    none: '1 could not be reopened. Try again.',
    settles: false,
    some: 'Reopened 1 chat. 1 could not be reopened. Try again.',
    verb: 'Reopen'
  }
])(
  '$verb: a chat that fails stays picked for another try, under one message whose Undo is for the one that went',
  async ({ all, failing, going, none, settles, some, verb }) => {
    const press = () => fireEvent.click(within(bar()!).getByRole('button', { name: verb }))
    shelveTwo()
    refused = new Set([failing.id])
    mount()
    click(going.title)
    click(failing.title)

    press()
    await waitFor(() => expect($notifications.get()).toHaveLength(1))
    const [partly] = $notifications.get()
    expect(partly.message).toBe(some)
    await waitFor(() => expect(picked()).toEqual([failing.title]))

    // Undo moves back what this moved, picks nothing again, and has no Undo of its own.
    settled.mockClear()
    act(() => partly.action!.onClick())
    await waitFor(() => expect(titlesIn(settles ? list() : region('Settled')!)).toContain(going.title))
    expect(settled.mock.calls).toEqual([[going.id, !settles]])
    expect(picked()).toEqual([failing.title])
    expect($notifications.get()).toHaveLength(1)

    clearNotifications()
    press()
    await waitFor(() => expect($notifications.get()).toHaveLength(1))
    expect($notifications.get()[0].message).toBe(none)
    expect($notifications.get()[0].action).toBeUndefined()
    expect(picked()).toEqual([failing.title])

    refused.clear()
    clearNotifications()
    await waitFor(() => expect(bar()!.hasAttribute('aria-busy')).toBe(false))
    press()
    await waitFor(() => expect($notifications.get()).toHaveLength(1))
    expect($notifications.get()[0].message).toBe(all)
    expect(picked()).toEqual([])
    expect(bar()).toBeNull()
  }
)

it('in a search, chats reopened together lose the Settled tag and Undo brings it back', async () => {
  history.default = [found(1, { settled_at: 900 }), found(2, { settled_at: 800 })]
  mount()
  searchFor('comet')
  await waitFor(() => expect(screen.getByText('Comet 2')).toBeTruthy())
  const tagged = () => ['Comet 1', 'Comet 2'].map(title => Boolean(within(rowOf(title)).queryByText('Settled')))
  expect(tagged()).toEqual([true, true])

  click('Comet 1')
  click('Comet 2')
  fireEvent.click(within(bar()!).getByRole('button', { name: 'Reopen' }))
  await waitFor(() => expect($notifications.get()[0]?.message).toBe('Reopened 2 chats.'))
  await waitFor(() => expect(tagged()).toEqual([false, false]))

  act(() => $notifications.get()[0].action!.onClick())
  await waitFor(() => expect(tagged()).toEqual([true, true]))
  expect(picked()).toEqual([])
  expect($notifications.get()).toEqual([])
})

it('the row’s own Reopen offers Undo as well, and leaves Undo settle to settles', async () => {
  shelveTwo()
  mount()
  fireEvent.click(screen.getByRole('button', { name: 'Reopen: Old fix' }))
  await waitFor(() => expect($notifications.get()[0]?.message).toBe('Reopened 1 chat.'))
  expect(titlesIn(list())).toContain('Old fix')
  expect(runInboxShortcut('undoSettle')).toBe(false)

  act(() => $notifications.get()[0].action!.onClick())
  await waitFor(() => expect(titlesIn(region('Settled')!)).toEqual(['Old fix', 'Older fix']))
  expect(settled.mock.calls).toEqual([
    ['old', false],
    ['old', true]
  ])
})

it('a picked chat that starts running, is pinned, or is folded away is let go; a new order lets go of none', () => {
  shelveTwo()
  mount()

  for (const title of ['Plan the trip', 'Fix the header', 'Write the notes']) {
    click(title)
  }

  act(() => setSidebarOrdering('created'))
  expect(said().textContent).toBe('3 selected')

  run('header', { busy: true })
  expect(said().textContent).toBe('2 selected')
  expect(picked()).toEqual(['Plan the trip', 'Write the notes'])

  act(() => $pinnedSessionIds.set(['trip']))
  expect(picked()).toEqual(['Write the notes'])

  act(() => $sidebarStatusFilter.set(['needs-input']))
  expect(said().textContent).toBe('')
  act(() => $sidebarStatusFilter.set([]))
  expect(picked()).toEqual([])

  click('Old fix')
  act(() => $settledShelfOpen.set(false))
  expect(bar()).toBeNull()
  act(() => $settledShelfOpen.set(true))
  expect(picked()).toEqual([])
})

it('after a bulk action focus goes to the nearest chat still there, and to the list when none is', async () => {
  mount()
  click('Fix the header')
  click('Write the notes')
  fireEvent.click(within(bar()!).getByRole('button', { name: 'Settle' }))
  await waitFor(() => expect(document.activeElement).toBe(openButton('Compare engines')))

  click('Plan the trip')
  click('Compare engines')
  fireEvent.click(within(bar()!).getByRole('button', { name: 'Settle' }))
  await waitFor(() => expect(document.activeElement).toBe(document.querySelector('.portal-inbox-scroll')))
})

it('a selection lets go of a chat that leaves the list, and of everything when the scope or the search changes', () => {
  mount()
  click('Plan the trip')
  click('Fix the header')

  act(() => $sessions.set(chats.slice(1)))
  expect(said().textContent).toBe('1 selected')
  expect(picked()).toEqual(['Fix the header'])

  act(() => $inboxProject.set(web))
  expect(picked()).toEqual([])

  click('Fix the header')
  expect(picked()).toEqual(['Fix the header'])
  searchFor('the')
  expect(picked()).toEqual([])
  expect(bar()).toBeNull()
})

// ── The strip, in New chat's place ──────────────────────────────────────────────────────────────

const field = () => screen.queryByLabelText<HTMLInputElement>(/search/i, { selector: 'input' })
const newChat = () => screen.queryByRole('button', { name: /^New (chat|session)$/ })
const inStrip = (name: string) => within(bar()!).getByRole<HTMLButtonElement>('button', { name })
const searchShortcut = () => act(() => void window.dispatchEvent(new CustomEvent(SESSION_SEARCH_FOCUS_EVENT)))
/** What stands under the header: the strip, the search field or New chat. */
const onTop = () => [bar() && 'strip', field() && 'search', newChat() && 'new chat'].filter(Boolean)

it('the strip takes the place of New chat, and of a search, which comes back with its text and its hits', async () => {
  mount()
  act(() => $inboxProject.set(web))
  expect(onTop()).toEqual(['new chat'])

  click('Fix the header')
  expect(onTop()).toEqual(['strip'])
  // Where New chat was: over the project the list is narrowed to, which keeps its place.
  expect(bar()!.compareDocumentPosition(region('Website')!)).toBe(window.Node.DOCUMENT_POSITION_FOLLOWING)
  fireEvent.click(inStrip('Clear selection'))
  expect(onTop()).toEqual(['new chat'])

  searchFor('the')
  await waitFor(() => expect(titlesIn(list())).toEqual(['Fix the header', 'Write the notes']))
  await waitFor(() => expect(searches.length).toBeGreaterThan(0))
  const asked = searches.length

  click('Write the notes')
  expect(onTop()).toEqual(['strip'])
  expect(titlesIn(list())).toEqual(['Fix the header', 'Write the notes'])

  fireEvent.click(inStrip('Clear selection'))
  expect(onTop()).toEqual(['search'])
  expect(field()!.value).toBe('the')
  expect(document.activeElement).not.toBe(field())
  expect(titlesIn(list())).toEqual(['Fix the header', 'Write the notes'])
  expect(searches).toHaveLength(asked)
})

it('search, by its button or its shortcut, lets the selection go and then does what it always does', () => {
  mount()
  searchFor('the')
  click('Fix the header')
  fireEvent.click(screen.getByRole('button', { name: /search/i }))
  expect(picked()).toEqual([])
  expect(onTop()).toEqual(['new chat'])

  click('Plan the trip')
  searchShortcut()
  expect(picked()).toEqual([])
  expect(onTop()).toEqual(['search'])
  expect(field()!.value).toBe('')
  expect(document.activeElement).toBe(field())

  // With a search behind the strip, the shortcut goes to the field as it was.
  fireEvent.change(field()!, { target: { value: 'the' } })
  click('Fix the header')
  searchShortcut()
  expect(onTop()).toEqual(['search'])
  expect(field()!.value).toBe('the')
  expect(document.activeElement).toBe(field())
})

it('New chat by its shortcut lets the selection go and starts the chat', () => {
  mount()
  click('Plan the trip')
  const before = $freshSessionRequest.get()

  act(() => void expect(requestSimplifiedNewSession()).toBe(true))
  expect($freshSessionRequest.get()).not.toBe(before)
  expect(picked()).toEqual([])
  expect(onTop()).toEqual(['new chat'])
})

it.each([
  { button: 'Settle', takes: 0 },
  { button: 'Settle', takes: 300 },
  { button: 'Reopen', takes: 300 },
  { button: 'Clear selection', takes: 0 }
])(
  'a double click on $button starts no new chat when the strip leaves after $takes ms, and New chat works again soon after',
  async ({ button, takes }) => {
    vi.useFakeTimers()
    saving = () => new Promise(resolve => setTimeout(resolve, takes))
    shelveTwo()
    mount()
    click(button === 'Reopen' ? 'Old fix' : 'Plan the trip')
    const before = $freshSessionRequest.get()

    fireEvent.click(inStrip(button), { detail: 1 })
    await act(() => vi.advanceTimersByTimeAsync(takes))
    expect(onTop()).toEqual(['new chat'])

    // The second click of the pair, and a second one slow enough to count as a click of its own.
    fireEvent.click(newChat()!, { detail: 2 })
    await act(() => vi.advanceTimersByTimeAsync(450))
    fireEvent.click(newChat()!, { detail: 1 })
    expect($freshSessionRequest.get()).toBe(before)

    // The keyboard need not wait.
    fireEvent.click(newChat()!, { detail: 0 })
    const byKey = $freshSessionRequest.get()
    expect(byKey).not.toBe(before)

    await act(() => vi.advanceTimersByTimeAsync(100))
    fireEvent.click(newChat()!, { detail: 1 })
    expect($freshSessionRequest.get()).not.toBe(byKey)
  }
)

it.each(['on the strip, which left under it', 'where the strip had just been'])(
  'a press begun %s starts no new chat however late it is let go, and the next one does',
  async begun => {
    vi.useFakeTimers()
    mount()
    click('Plan the trip')
    const before = $freshSessionRequest.get()
    const press = () => fireEvent.pointerDown(bar() ? inStrip('Settle') : newChat()!, { pointerType: 'mouse' })

    if (begun.startsWith('on the strip')) {
      press()
    }

    // The settle shortcut, or the chat starting to run, takes the strip away.
    run('trip', { busy: true })
    expect(onTop()).toEqual(['new chat'])
    await act(() => vi.advanceTimersByTimeAsync(100))

    if (!begun.startsWith('on the strip')) {
      press()
    }

    await act(() => vi.advanceTimersByTimeAsync(900))
    fireEvent.click(newChat()!, { detail: 1 })
    expect($freshSessionRequest.get()).toBe(before)

    press()
    fireEvent.click(newChat()!, { detail: 1 })
    expect($freshSessionRequest.get()).not.toBe(before)
  }
)

it('the second press of a double click on × in a search opens no menu: slim and rows have the Filters button there', () => {
  vi.useFakeTimers()
  setPortalSidebarStyle('slim')
  mount()
  searchFor('the')
  click('Fix the header')
  const press = () =>
    fireEvent.pointerDown(screen.getByRole('button', { name: /^Filters/ }), { button: 0, pointerType: 'mouse' })

  fireEvent.click(inStrip('Clear selection'), { detail: 1 })
  press()
  expect(screen.queryByRole('menu')).toBeNull()

  act(() => void vi.advanceTimersByTime(600))
  press()
  expect(screen.queryByRole('menu')).toBeTruthy()
})

it('the header’s search button names the field it folds away only while the field is there', () => {
  mount()
  searchFor('the')
  const named = () => screen.getByRole('button', { name: /search/i }).getAttribute('aria-controls')
  expect(document.getElementById(named()!)?.contains(field())).toBe(true)

  click('Fix the header')
  expect(named()).toBeNull()
  fireEvent.click(inStrip('Clear selection'))
  expect(document.getElementById(named()!)?.contains(field())).toBe(true)
})

it('a double click on × in a search does not go on to the field’s own Clear', async () => {
  mount()
  searchFor('the')
  await waitFor(() => expect(screen.getByRole('button', { name: 'Clear search' })).toBeTruthy())
  click('Fix the header')

  fireEvent.click(inStrip('Clear selection'), { detail: 1 })
  fireEvent.click(await screen.findByRole('button', { name: 'Clear search' }), { detail: 2 })
  expect(onTop()).toEqual(['search'])
  expect(field()!.value).toBe('the')
})

it('the verb and the settle shortcut start one run between them, and what is picked or let go meanwhile stays so', async () => {
  let save = () => {}
  const saved = new Promise<void>(resolve => (save = resolve))
  saving = () => saved
  mount()
  click('Plan the trip')
  click('Fix the header')

  act(() => {
    fireEvent.click(inStrip('Settle'))
    // The chord is taken, not handed on, and starts nothing.
    expect(runInboxShortcut('settle')).toBe(true)
  })
  expect(bar()!.getAttribute('aria-busy')).toBe('true')
  expect(inStrip('Settle').disabled).toBe(true)
  act(() => void expect(runInboxShortcut('settle')).toBe(true))

  fireEvent.click(inStrip('Clear selection'))
  expect(picked()).toEqual([])
  act(() => openButton('Write the notes').focus())
  act(() => void expect(runInboxShortcut('settle')).toBe(true))
  click('Compare engines')

  save()
  await waitFor(() => expect($notifications.get()).toHaveLength(1))
  expect(settled.mock.calls.map(([id]) => id).sort()).toEqual(['header', 'trip'])
  await waitFor(() => expect(bar()!.hasAttribute('aria-busy')).toBe(false))
  expect(picked()).toEqual(['Compare engines'])
  expect(inStrip('Settle').disabled).toBe(false)
})

it('a batch that ends after its selection was let go changes nothing of the one picked since', async () => {
  let save = () => {}
  const saved = new Promise<void>(resolve => (save = resolve))
  saving = () => saved
  // The gateway knows of a turn in this chat that has not reached the window.
  refused = new Set(['trip'])
  refusal = '409: {"detail":"session_busy"}'
  mount()
  click('Plan the trip')
  click('Fix the header')
  fireEvent.click(inStrip('Settle'))
  fireEvent.click(inStrip('Clear selection'))
  await nextFrame()
  click('Plan the trip')
  act(() => inStrip('Clear selection').focus())

  save()
  await waitFor(() => expect($notifications.get()).toHaveLength(1))
  await waitFor(() => expect(bar()!.hasAttribute('aria-busy')).toBe(false))
  await nextFrame()
  expect(picked()).toEqual(['Plan the trip'])
  expect(document.activeElement).toBe(inStrip('Clear selection'))
})

it('× and Escape leave the focus on the chat picking had come to, and an action that failed leaves it on a chat', async () => {
  mount()
  click('Plan the trip')
  click('Fix the header')
  act(() => inStrip('Clear selection').focus())
  fireEvent.click(inStrip('Clear selection'))
  await waitFor(() => expect(document.activeElement).toBe(openButton('Fix the header')))

  click('Write the notes')
  act(() => inStrip('Settle').focus())
  fireEvent.keyDown(inStrip('Settle'), { key: 'Escape' })
  expect(picked()).toEqual([])
  await waitFor(() => expect(document.activeElement).toBe(openButton('Write the notes')))

  refused = new Set(['research'])
  click('Compare engines')
  act(() => inStrip('Settle').focus())
  fireEvent.click(inStrip('Settle'))
  await waitFor(() => expect($notifications.get()).toHaveLength(1))
  await waitFor(() => expect(document.activeElement).toBe(openButton('Compare engines')))
  expect(picked()).toEqual(['Compare engines'])
})

const nextFrame = () => act(() => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))))

it('Escape with the focus elsewhere lets the selection go and moves no focus', async () => {
  mount()
  click('Plan the trip')
  act(() => openButton('Write the notes').focus())
  fireEvent.keyDown(openButton('Write the notes'), { key: 'Escape' })

  await nextFrame()
  expect(picked()).toEqual([])
  expect(document.activeElement).toBe(openButton('Write the notes'))
})

it('a strip that leaves because its last chat started running passes on the focus it had, and takes none it had not', async () => {
  mount()
  click('Plan the trip')
  act(() => inStrip('Settle').focus())
  run('trip', { busy: true })
  expect(bar()).toBeNull()
  await waitFor(() => expect(document.activeElement).toBe(openButton('Plan the trip')))

  click('Write the notes')
  act(() => openButton('Plan the trip').blur())
  run('notes', { busy: true })
  await nextFrame()
  expect(bar()).toBeNull()
  expect(document.activeElement).toBe(document.body)
})

it.each([
  { action: 'settled one of them and could not settle the other, which has left the list', back: 'Write the notes' },
  { action: 'moved nothing, as both turned out to be running', back: 'Fix the header', refusal: '409: session_busy' }
])('a batch that $action leaves the focus on the chat nearest to where it was', async scenario => {
  let save = () => {}
  const saved = new Promise<void>(resolve => (save = resolve))
  saving = () => saved
  refused = new Set(scenario.refusal ? ['trip', 'header'] : ['header'])
  refusal = scenario.refusal ?? refusal
  mount()
  click('Plan the trip')
  click('Fix the header')
  act(() => inStrip('Settle').focus())
  fireEvent.click(inStrip('Settle'))
  await waitFor(() => expect(settled).toHaveBeenCalledTimes(2))

  if (!scenario.refusal) {
    act(() => $sessions.set(chats.filter(row => row.id !== 'header')))
  }

  save()
  await waitFor(() => expect($notifications.get()).toHaveLength(1))
  await waitFor(() => expect(document.activeElement).toBe(openButton(scenario.back)))
  expect(picked()).toEqual([])
})

it.each(['its ⋯', 'a right click'])(
  "Select in a row's menu, from %s, leaves the focus on that chat, from where the keyboard goes on picking",
  async from => {
    mount()

    if (from === 'its ⋯') {
      const more = within(rowOf('Plan the trip')).getByRole('button', { name: /actions: Plan the trip/ })
      act(() => more.focus())
      fireEvent.keyDown(more, { key: 'Enter' })
    } else {
      fireEvent.contextMenu(openButton('Plan the trip'))
    }

    fireEvent.click(await screen.findByRole('menuitem', { name: 'Select' }))

    // Its ⋯ is hidden while it is picked, and could not take the focus back.
    await waitFor(() => expect(document.activeElement).toBe(openButton('Plan the trip')))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(openButton('Fix the header'))
    fireEvent.click(document.activeElement!, { detail: 0 })
    expect(picked()).toEqual(['Plan the trip', 'Fix the header'])
    fireEvent.click(openButton('Fix the header'), { detail: 0 })
    fireEvent.click(openButton('Fix the header'), { detail: 0, shiftKey: true })
    expect(picked()).toEqual(['Plan the trip', 'Fix the header'])

    // An open menu takes Escape before the selection does.
    fireEvent.contextMenu(openButton('Write the notes'))
    fireEvent.keyDown(await screen.findByRole('menu'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(picked()).toEqual(['Plan the trip', 'Fix the header'])
  }
)

// ── A project shared between agents ─────────────────────────────────────────────────────────────

/** `Website` is one project in this computer's projects.db, shared by the default agent and scout. */
function shareWebsite() {
  const shared = { agents: ['default', 'scout'], backend: true, createdAt: 1, id: 'web', name: 'Website' }

  $portalAgentProjects.set({
    [defaultKey]: {
      projects: [shared, { createdAt: 2, id: 'quiet', name: 'Quiet' }],
      sessionProject: { header: 'web', notes: 'web' }
    },
    [scoutKey]: { projects: [shared], sessionProject: { old: 'web', research: 'web' } }
  })
}

it('a project shared between agents is one choice and one list: every agent’s chats, in every section', () => {
  shareWebsite()
  $pinnedSessionIds.set(['notes'])
  shelve(done(chat('old', 'Old comparison', 60, { profile: 'scout' }), 900))
  $settledShelfOpen.set(true)
  mount()
  openFilter()

  expect(screen.getAllByRole('menuitemradio', { name: /Website/ })).toHaveLength(1)
  fireEvent.click(pick('Website'))

  expect(titlesIn(region('Pinned')!)).toEqual(['Write the notes'])
  expect(titlesIn(list())).toEqual(['Fix the header', 'Compare engines'])
  expect(titlesIn(region('Settled')!)).toEqual(['Old comparison'])
  // One project: it names itself once in the header, and no row repeats it.
  expect(region('Website')!.getAttribute('data-slot')).toBe('inbox-project-header')
  expect(screen.queryByRole('button', { name: 'Show project: Website' })).toBeNull()

  openFilter()
  expect(pick('Website').getAttribute('aria-checked')).toBe('true')
  fireEvent.click(pick('All projects'))
  expect(titlesIn(list())).toHaveLength(3)
})

it('the label of a chat in a shared project shows the whole project, whichever agent the chat is with', async () => {
  shareWebsite()
  mount()
  const scout = screen.getByText('Compare engines').closest<HTMLElement>('.portal-session-item')!
  fireEvent.click(within(scout).getByRole('button', { name: 'Show project: Website' }))

  expect(titlesIn(document)).toEqual(['Fix the header', 'Write the notes', 'Compare engines'])

  // A search stays in the project, and looks through each of its agents' chats.
  searchFor('e')
  await waitFor(() =>
    expect(new Set(searches.map(params => params.get('profile')))).toEqual(new Set(['default', 'scout']))
  )
  expect(titlesIn(list())).toEqual(['Fix the header', 'Write the notes', 'Compare engines'])
})

it('settling a shared project from its header settles it for each agent, with one message and one Undo', async () => {
  shareWebsite()
  const asked: [profile: unknown, method: unknown, params: { reopen?: boolean }][] = []
  gateway.request = async (_connectionId, profile, method, params) => {
    asked.push([profile, method, params as { reopen?: boolean }])

    return {}
  }
  mount()
  act(() => $inboxProject.set(web))
  fireEvent.click(within(region('Website')!).getByRole('button', { name: 'Settle project: Website' }))

  await waitFor(() => expect($notifications.get()).toHaveLength(1))
  const settles = () => asked.filter(([, method]) => method === 'projects.settle')
  expect(settledCalls(true)).toEqual(['header', 'notes', 'research'])
  expect(settles().map(([profile, , params]) => [profile, Boolean(params.reopen)])).toEqual([
    ['default', false],
    ['scout', false]
  ])
  expect($notifications.get()[0].message).toBe('Settled Website with 3 chats. Settled for all 2 agents that share it.')

  asked.length = 0
  act(() => $notifications.get()[0].action!.onClick())
  await waitFor(() => expect(settledCalls(false)).toEqual(['header', 'notes', 'research']))
  expect(settles().map(([profile, , params]) => [profile, Boolean(params.reopen)])).toEqual([
    ['default', true],
    ['scout', true]
  ])
})

it('settling a shared project that one of its agents settled before leaves that agent’s copy as it was', async () => {
  shareWebsite()
  const { projects, sessionProject } = $portalAgentProjects.get()[defaultKey]
  $portalAgentProjects.set({
    ...$portalAgentProjects.get(),
    [defaultKey]: { projects: [{ ...projects[0], settledAt: 600 }, projects[1]], sessionProject }
  })
  $sessions.set([chats[0], chats[3]])
  shelve(done(chats[1], 900), done(chats[2], 900))
  const asked: [profile: unknown, reopen: boolean][] = []
  gateway.request = async (_connectionId, profile, method, params) => {
    if (method === 'projects.settle') {
      asked.push([profile, Boolean((params as { reopen?: boolean }).reopen)])
    }

    return {}
  }
  mount()
  act(() => $inboxProject.set(web))
  fireEvent.click(within(region('Website')!).getByRole('button', { name: 'Settle project: Website' }))
  await waitFor(() => expect($notifications.get()).toHaveLength(1))
  act(() => $notifications.get()[0].action!.onClick())
  await waitFor(() => expect(settledCalls(false)).toEqual(['research']))

  expect(settledCalls(true)).toEqual(['research'])
  expect(asked).toEqual([
    ['scout', false],
    ['scout', true]
  ])
})

// ── Gateways older than settling ────────────────────────────────────────────────────────────────

/** A chat as a gateway older than settling lists it: with no `settled_at` on the row. */
const fromOldGateway = ({ settled_at: _unlisted, ...row }: ReturnType<typeof chat>) => row as ReturnType<typeof chat>

it('offers no Settle and no picking for the chats of a gateway that cannot settle, and keeps both for one that can', async () => {
  $sessions.set([...chats.slice(0, 3), fromOldGateway(chats[3]), chat('later', 'Old plan', 50)])
  mount()

  expect(screen.getByRole('button', { name: 'Settle: Plan the trip' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Settle: Compare engines' })).toBeNull()

  // A range across that chat takes the ones that can be settled, and Settle acts on those alone.
  click('Plan the trip')
  click('Old plan', { shiftKey: true })
  expect(picked()).toEqual(['Plan the trip', 'Fix the header', 'Write the notes', 'Old plan'])
  fireEvent.click(within(bar()!).getByRole('button', { name: 'Settle' }))
  await waitFor(() => expect(settledCalls(true)).toEqual(['header', 'later', 'notes', 'trip']))

  // The shortcut has nothing to act on there, so the chord is left to whatever else has it.
  act(() => openButton('Compare engines').focus())
  expect(runInboxShortcut('settle')).toBe(false)

  fireEvent.contextMenu(openButton('Compare engines'))
  const items = (await screen.findAllByRole('menuitem')).map(item => item.textContent)
  expect(items.filter(label => label === 'Settle' || label === 'Select')).toEqual([])
})

it('the chats of a gateway that cannot settle keep their own clicks: Cmd opens one, a plain one lets the selection go too', () => {
  $sessions.set([...chats.slice(0, 3), fromOldGateway(chats[3])])
  mount()
  click('Plan the trip')

  const opened = currentUserSessionOpen()
  click('Compare engines')
  expect([currentUserSessionOpen() - opened, $sessionTiles.get()]).toEqual([1, []])
  expect(picked()).toEqual(['Plan the trip'])

  click('Compare engines', {})
  expect(onResumeSession).toHaveBeenCalledWith('research', expect.objectContaining({ id: 'research' }))
  expect(picked()).toEqual([])
})

it('a chat two owners list under one id is not picked, by click or by range', () => {
  $sessions.set([
    chats[0],
    chat('twin', 'Twin here', 90),
    chat('twin', 'Twin there', 80, { connection_id: 'studio' }),
    chat('later', 'Old plan', 50)
  ])
  mount()

  click('Twin here')
  expect(picked()).toEqual([])
  click('Plan the trip')
  click('Old plan', { shiftKey: true })
  expect(titlesIn(list())).toEqual(['Plan the trip', 'Twin here', 'Twin there', 'Old plan'])
  expect(picked()).toEqual(['Plan the trip', 'Old plan'])
})

it('a chat whose twin is on the shelf is not settled, reopened or picked: its id alone does not say which is meant', () => {
  $sessions.set([chats[0], chat('twin', 'Twin here', 90), chat('later', 'Old plan', 50)])
  shelve(done(chat('twin', 'Twin there', 80, { connection_id: 'studio' }), 900))
  $settledShelfOpen.set(true)
  mount()
  expect(screen.queryByRole('button', { name: /^(Settle|Reopen): Twin/ })).toBeNull()

  for (const title of ['Twin here', 'Twin there']) {
    act(() => openButton(title).focus())
    expect(runInboxShortcut('settle')).toBe(false)
  }

  click('Plan the trip')
  click('Old plan', { shiftKey: true })
  expect(picked()).toEqual(['Plan the trip', 'Old plan'])
  expect(settled).not.toHaveBeenCalled()
})

it('the turn of one agent is not another agent’s chat of the same id running', () => {
  vi.useFakeTimers()
  $sessions.set([
    chat('twin', 'Twin here', 90),
    chat('twin', 'Twin at studio', 80, { connection_id: 'studio', profile: 'scout' })
  ])
  mount()
  act(() => recordSessionEventScope({ connectionId: 'studio', profile: 'scout', session_id: 'rt-twin' }))
  run('twin', { busy: true })
  act(() => void vi.advanceTimersByTime(2_100))

  expect(titlesIn(region('Working')!)).toEqual(['Twin at studio'])
  expect(titlesIn(list())).toEqual(['Twin here'])
  expect(rowOf('Twin at studio').querySelector('[data-working]')).toBeTruthy()
  expect(rowOf('Twin here').querySelector('[data-working]')).toBeNull()
})

it('a chat that a lost connection holds in Working is neither settled nor picked until its gateway has answered', () => {
  vi.useFakeTimers()
  mount()
  run('trip', { busy: true })
  act(() => void vi.advanceTimersByTime(2_100))
  act(() => reconcileBusyStatesOnReconnect())
  expect(titlesIn(region('Working')!)).toEqual(['Plan the trip'])

  expect(screen.getByRole('button', { name: 'Settle: Plan the trip, Still running' })).toBeTruthy()
  click('Plan the trip')
  expect(picked()).toEqual([])
})

it('the settle shortcut leaves an archived chat alone, as its own row does', async () => {
  // The second was settled before it was archived. It is on no shelf to be reopened from.
  history.default = [found(1, { archived: true }), found(2, { archived: true, settled_at: 900 })]
  mount()
  searchFor('comet')
  await waitFor(() => expect(screen.getByText('Comet 2')).toBeTruthy())

  for (const title of ['Comet 1', 'Comet 2']) {
    act(() => openButton(title).focus())
    expect(runInboxShortcut('settle')).toBe(false)
  }

  expect(settled).not.toHaveBeenCalled()
})

it('an archived chat a search found is not picked, as its own row has no Settle, and a click meant to pick does nothing to it', async () => {
  history.default = [found(1), found(2, { archived: true })]
  mount()
  searchFor('comet')
  await waitFor(() => expect(screen.getByText('Comet 2')).toBeTruthy())

  click('Comet 2')
  expect(picked()).toEqual([])
  click('Comet 1')
  click('Comet 2', { shiftKey: true })
  expect(picked()).toEqual(['Comet 1'])
  expect($pinnedSessionIds.get()).toEqual([])
  expect($sessionTiles.get()).toEqual([])

  fireEvent.contextMenu(openButton('Comet 2'))
  const items = (await screen.findAllByRole('menuitem')).map(item => item.textContent)
  expect(items.filter(label => label === 'Settle' || label === 'Select')).toEqual([])
})

it('a project of an agent whose gateway cannot settle carries no Settle project action', () => {
  $sessions.set(chats.map(fromOldGateway))
  mount()
  act(() => $inboxProject.set(web))

  expect(titlesIn(document)).toEqual(['Fix the header', 'Write the notes'])
  expect(within(region('Website')!).queryByRole('button', { name: /Settle project/ })).toBeNull()
})

it('with no gateway that can settle, a shelf is looked for once and the settle shortcuts are not on offer', async () => {
  vi.useFakeTimers()
  $sessions.set(chats.map(fromOldGateway))
  $gatewayState.set('open')
  mount()
  await act(() => vi.advanceTimersByTimeAsync(1_000))
  act(() => $sessions.set(chats.slice(1).map(fromOldGateway)))
  await act(() => vi.advanceTimersByTimeAsync(30_000))

  expect(shelfReads).toBe(1)
  expect(region('Settled')).toBeNull()
  expect(allKeybindActions().filter(action => action.id.endsWith('ettle'))).toEqual([])

  // One agent's gateway can: its chats are read, and the shortcuts are back.
  act(() => $sessions.set([...chats.slice(0, 3), fromOldGateway(chats[3])]))
  await act(() => vi.advanceTimersByTimeAsync(1_000))
  expect(shelfReads).toBe(2)
  expect(allKeybindActions().filter(action => action.id.endsWith('ettle'))).toHaveLength(2)
})

it('the settle shortcut acts on the picked chats, else on the focused row, and its undo takes back the last settle', async () => {
  mount()
  // Nothing picked and no row focused: the chord is not the Inbox's to take.
  expect(runInboxShortcut('settle')).toBe(false)

  act(() => openButton('Plan the trip').focus())
  act(() => void expect(runInboxShortcut('settle')).toBe(true))
  await waitFor(() => expect(settledCalls(true)).toEqual(['trip']))
  // The row is gone: the keyboard goes on from the chat that took its place.
  await waitFor(() => expect(document.activeElement).toBe(openButton('Fix the header')))

  click('Fix the header')
  click('Write the notes')
  act(() => void expect(runInboxShortcut('settle')).toBe(true))
  await waitFor(() => expect(settledCalls(true)).toEqual(['header', 'notes', 'trip']))

  await waitFor(() => expect($notifications.get()).toHaveLength(2))
  act(() => void expect(runInboxShortcut('undoSettle')).toBe(true))
  await waitFor(() => expect(settledCalls(false)).toEqual(['header', 'notes']))
  expect(runInboxShortcut('undoSettle')).toBe(false)
})

it('with nothing picked the settle shortcut goes by the focused row’s own rules: a pinned chat settles, a running one says why not', async () => {
  $pinnedSessionIds.set(['trip'])
  mount()
  run('header', { busy: true })

  act(() => openButton('Plan the trip').focus())
  act(() => void expect(runInboxShortcut('settle')).toBe(true))
  await waitFor(() => expect(settledCalls(true)).toEqual(['trip']))
  await waitFor(() => expect($notifications.get()).toHaveLength(1))

  act(() => openButton('Fix the header').focus())
  act(() => void expect(runInboxShortcut('settle')).toBe(true))
  await waitFor(() => expect($notifications.get()).toHaveLength(2))
  expect($notifications.get()[0].message).toBe('“Fix the header” is still running or waiting for you.')
  expect(settledCalls(true)).toEqual(['trip'])
})

it('the shortcuts stand down while a menu is open, and with no Inbox on screen', async () => {
  const { unmount } = mount()
  act(() => openButton('Plan the trip').focus())
  fireEvent.contextMenu(openButton('Plan the trip'))
  await screen.findByRole('menuitem', { name: 'Select' })

  expect(runInboxShortcut('settle')).toBe(false)
  expect(runInboxShortcut('undoSettle')).toBe(false)
  expect(settled).not.toHaveBeenCalled()

  unmount()
  expect(runInboxShortcut('settle')).toBe(false)
  expect(runInboxShortcut('undoSettle')).toBe(false)
})

const BLUE = 'rgb(20, 90, 200)'
const GREEN = 'rgb(30, 150, 60)'
const RED = 'rgb(200, 40, 40)'

/** What the last start knew of each agent's projects, colors included. `$projects`, which the active agent's
 *  project screens load, is still empty. */
const colorProjects = () =>
  $portalAgentProjects.set({
    [defaultKey]: {
      projects: [{ color: BLUE, createdAt: 1, id: 'web', name: 'Website' }],
      sessionProject: { header: 'web', notes: 'web', old: 'web' }
    },
    [scoutKey]: {
      projects: [{ color: GREEN, createdAt: 1, id: 'lab', name: 'Lab' }],
      sessionProject: { research: 'lab' }
    }
  })

/** The color of the dot before a chat's title: null with none, or with the chat's status in its place. */
const dotColor = (title: string) =>
  screen
    .getByText(title)
    .closest('.portal-session-item')!
    .querySelector<HTMLElement>('.portal-row-mark[data-state="idle"] > span > span')?.style.backgroundColor ?? null

it('a chat shows its project’s color from the first paint, whichever agent it is with, pinned, resting or settled', () => {
  colorProjects()
  $pinnedSessionIds.set(['notes'])
  shelve(done(chat('old', 'Old fix', 60), 900))
  $settledShelfOpen.set(true)
  mount()

  expect(titlesIn(region('Pinned')!)).toEqual(['Write the notes'])
  expect(dotColor('Write the notes')).toBe(BLUE)
  expect(dotColor('Fix the header')).toBe(BLUE)
  expect(dotColor('Compare engines')).toBe(GREEN)
  expect(titlesIn(region('Settled')!)).toEqual(['Old fix'])
  expect(dotColor('Old fix')).toBe(BLUE)
  expect(dotColor('Plan the trip')).toBeNull()
})

it('a color picked for one chat wins over its project’s, and clearing it brings that back', () => {
  colorProjects()
  setSessionColorOverride('research', RED)
  mount()
  expect(dotColor('Compare engines')).toBe(RED)

  act(() => setSessionColorOverride('research', null))
  expect(dotColor('Compare engines')).toBe(GREEN)
})

it('a chat that waits or runs keeps its status mark, and has its project’s color as soon as that rests', () => {
  vi.useFakeTimers()
  colorProjects()
  const sent = { message_count: 2, project_id: 'web' }
  $sessions.set([chat('asks', 'Pick a font', 300, sent), chat('runs', 'Build the page', 200, sent)])
  mount()
  run('asks', { needsInput: true })
  run('runs', { busy: true })
  act(() => void vi.advanceTimersByTime(2_100))
  expect(titlesIn(region('Needs input')!)).toEqual(['Pick a font'])
  expect(titlesIn(region('Working')!)).toEqual(['Build the page'])
  expect([dotColor('Pick a font'), dotColor('Build the page')]).toEqual([null, null])

  run('asks', {})
  expect(dotColor('Pick a font')).toBe(BLUE)

  // A reconnect holds the chat in Working, with no status to show until the backend has answered for it.
  act(() => reconcileBusyStatesOnReconnect())
  expect(titlesIn(region('Working')!)).toEqual(['Build the page'])
  expect(dotColor('Build the page')).toBe(BLUE)
})

it('a chat a search finds shows its project’s color too, whichever agent it is with', async () => {
  history.default = [found(0, { project_id: 'web' })]
  history.scout = [found(1, { profile: 'scout', project_id: 'lab' })]
  colorProjects()
  mount()
  searchFor('comet')

  await waitFor(() => expect(screen.getByText('Comet 1')).toBeTruthy())
  expect(dotColor('Comet 0')).toBe(BLUE)
  expect(dotColor('Comet 1')).toBe(GREEN)
})

it('another agent’s project in the same folder lends a chat no color: the row names no project', () => {
  // The active agent's projects, loaded. Folders match on this machine whichever agent works in them.
  $projects.set([{ color: BLUE, folders: [{ path: '/www/app' }], id: 'app' }] as typeof $projects.value)
  $sessions.set([chat('logs', 'Read the logs', 100, { cwd: '/www/app', profile: 'scout' })])
  mount()

  expect(dotColor('Read the logs')).toBeNull()
})
