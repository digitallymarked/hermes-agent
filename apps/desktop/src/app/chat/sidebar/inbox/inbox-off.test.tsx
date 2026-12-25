/** A window without the Inbox, over a gateway that holds settled chats and a settled project. */
import { useStore } from '@nanostores/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const gateway = vi.hoisted(() => ({ request: vi.fn(), settles: true }))

vi.mock('@/store/gateway', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  gatewayRouteState: () => ({
    gateway: { projectSessionsPaging: true, settledSessions: gateway.settles },
    open: true
  }),
  requestGatewayForAgent: gateway.request
}))

vi.mock('@/plugins/hermes-bots/i18n', async original =>
  (await import('@/test/bots-screen-mocks')).botsI18nMock(original)
)

import { useSessionListActions } from '@/app/session/hooks/use-session-list-actions'
import { StableNavigateProvider } from '@/app/stable-navigate'
import { SidebarProvider } from '@/components/ui/sidebar'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import { allKeybindActions } from '@/lib/keybinds/actions'
import { $inboxProject, $inboxShowing, $inboxSidebarChoice, setInboxSidebar } from '@/store/chat-inbox'
import { $portalAgentProjects, $portalProjectExpanded, $portalProjectSessions } from '@/store/portal-projects'
import { setPortalSidebarStyle } from '@/store/portal-sidebar-style'
import { $profiles } from '@/store/profile'
import { $gatewayState, $sessions, $sessionsLoading } from '@/store/session'
import { $settledShelfOpen } from '@/store/session-settled'
import { makeSessionInfo } from '@/test/session-info'

import { PortalSidebar } from '../portal/portal-sidebar'

import { runInboxShortcut } from './inbox-selection'
import { InboxSidebar } from './inbox-sidebar'

const { document } = window
const noop = () => {}

const chat = (id: string, title: string, last_active: number, settled_at: null | number, project_id = '') =>
  makeSessionInfo({ id, last_active, profile: 'default', project_id, settled_at, started_at: 10, title })

const chats = [
  chat('trip', 'Plan the trip', 400, null),
  chat('header', 'Fix the header', 300, 900),
  chat('notes', 'Write the notes', 200, null, 'web'),
  chat('invoice', 'Send the invoice', 100, 910, 'web'),
  chat('books', 'Close the books', 50, 950, 'taxes')
]

const projects = [
  { created_at: 1, folders: [], id: 'web', name: 'Website' },
  { created_at: 2, folders: [], id: 'taxes', name: 'Taxes', settled_at: 940 }
]

/** The reads the window sent, in order: a path of the HTTP API, or a method of the socket with its parameters. */
let asked: string[] = []
let written: string[] = []

/** A gateway older than settling has the same chats and projects, and says of none that it is settled. */
const told = <T extends object>(rows: T[]) =>
  gateway.settles ? rows : rows.map(row => ({ ...row, settled_at: undefined }))

/** The backend's own rule: only a request that asks for it is answered without settled chats, or with them alone. */
const listing = (settled?: null | string) =>
  told(chats.filter(row => !settled || (settled === 'only') === Boolean(row.settled_at)))

async function api({ method, path }: { method?: string; path: string }) {
  if (method && method !== 'GET') {
    written.push(`${method} ${path}`)

    return { ok: true }
  }

  asked.push(path)
  const { pathname, searchParams } = new URL(path, 'http://backend')
  const sessions = listing(searchParams.get('settled'))

  if (pathname === '/api/profiles/sessions/sidebar') {
    return { cron: { sessions: [] }, messaging: { sessions: [] }, recents: { sessions } }
  }

  return pathname === '/api/profiles/sessions' ? { limit: 500, offset: 0, sessions, total: sessions.length } : {}
}

async function request(_connection: unknown, _profile: unknown, method: string, params: Record<string, string>) {
  const node = (id: string) => {
    const sessions = listing(params.settled).filter(row => row.project_id === id)

    return {
      hasMore: false,
      id,
      previewSessions: sessions,
      repos: [{ groups: [{ id: 'main', sessions }], id: 'main' }],
      sessionCount: sessions.length,
      sessionIds: sessions.map(row => row.id)
    }
  }

  const reads: Record<string, () => object> = {
    'projects.list': () => ({ projects: told(projects) }),
    'projects.project_sessions': () => ({ project: node(params.project_id) }),
    'projects.tree': () => ({ projects: projects.map(({ id }) => node(id)) })
  }

  ;(reads[method] ? asked : written).push(`${method} ${JSON.stringify(params)}`)

  return reads[method]?.() ?? {}
}

/** The redesigned window's sidebar (contrib/surfaces.tsx) over the lists the window reads (contrib/wiring.tsx). */
function WindowSidebar() {
  const lists = useSessionListActions({ profileScope: 'default' })
  const Sidebar = useStore($inboxShowing) ? InboxSidebar : PortalSidebar
  const { refreshSessions } = lists

  useEffect(() => void refreshSessions(), [refreshSessions])

  return (
    <Sidebar
      currentView="chat"
      onArchiveSession={noop}
      onBranchSession={noop}
      onDeleteSession={noop}
      onLoadMoreMessaging={lists.loadMoreMessagingForPlatform}
      onLoadMoreSessions={lists.loadMoreSessions}
      onManageCronJob={noop}
      onNavigate={noop}
      onNewSessionInWorkspace={noop}
      onNewSessionSplit={noop}
      onResumeSession={noop}
      onRetrySessions={refreshSessions}
      onTriggerCronJob={async () => {}}
    />
  )
}

const mount = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <StableNavigateProvider>
          <RootTooltipProvider>
            <SidebarProvider>
              <WindowSidebar />
            </SidebarProvider>
          </RootTooltipProvider>
        </StableNavigateProvider>
      </MemoryRouter>
    </QueryClientProvider>
  )

const titles = (root: ParentNode = document) =>
  [...root.querySelectorAll('[data-slot="session-title"]')].map(title => title.textContent)
const names = (role: string) =>
  screen.queryAllByRole(role).map(item => item.getAttribute('aria-label') ?? item.textContent)

async function menuOf(title: string) {
  fireEvent.contextMenu(screen.getByText(title))
  const menu = await screen.findByRole('menu')
  const items = names('menuitem')
  fireEvent.keyDown(menu, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())

  return items
}

/** The folder of `Website` open, then the chats in no project: every chat where its last message puts it. */
const EVERY_CHAT = ['Write the notes', 'Send the invoice', 'Plan the trip', 'Fix the header']

beforeEach(() => {
  Object.defineProperty(window, 'hermesDesktop', { configurable: true, value: { api } })
  gateway.request.mockImplementation(request)
  gateway.settles = true
  setInboxSidebar(false)
  $profiles.set([{ name: 'default', is_default: true }] as typeof $profiles.value)
  $gatewayState.set('open')
  $settledShelfOpen.set(true)
})

const fresh = () => {
  asked = []
  written = []
  $sessions.set([])
  $sessionsLoading.set(true)
  $portalAgentProjects.set({})
  $portalProjectSessions.set({})
  $portalProjectExpanded.set({ web: true })
}

afterEach(() => {
  cleanup()
  $inboxProject.set(null)
  setPortalSidebarStyle('cards')
  $inboxSidebarChoice.set(null)
  Reflect.deleteProperty(window, 'hermesDesktop')
})

it('the sidebar by agent asks for and shows just what it does where nothing was ever settled', async () => {
  const look = async () => {
    fresh()
    mount()
    await waitFor(() => expect(titles()).toEqual(EVERY_CHAT))
    await waitFor(() => expect(asked.some(path => path.startsWith('/api/cron'))).toBe(true))
    const seen = {
      asked,
      buttons: names('button'),
      menus: [await menuOf('Fix the header'), await menuOf('Taxes')],
      regions: names('region'),
      text: document.body.textContent,
      written
    }
    cleanup()

    return seen
  }

  const now = await look()
  gateway.settles = false
  expect(now).toEqual(await look())

  expect(now.buttons).toEqual(expect.arrayContaining(['Website2', 'Taxes1']))
  expect(JSON.stringify(now)).not.toMatch(/settle|reopen/i)
  expect(allKeybindActions().filter(action => /settle/i.test(action.id))).toEqual([])
})

it('a project chosen in the Inbox changes nothing in the Filters menu of the sidebar by agent, nor where its funnel is', async () => {
  const funnel = () => screen.queryByRole('button', { name: /^Filters/ })
  fresh()
  mount()
  await waitFor(() => expect(titles()).toEqual(EVERY_CHAT))

  const look = () => {
    const button = funnel()!
    const seen = { active: button.getAttribute('data-active'), name: button.getAttribute('aria-label') }
    fireEvent.pointerDown(button, { button: 0, ctrlKey: false })
    const lines = ['menuitem', 'menuitemradio', 'menuitemcheckbox'].flatMap(names)
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })

    return { ...seen, lines }
  }

  const before = look()
  expect(before).toMatchObject({ active: null, name: 'Filters' })
  expect(before.lines).toEqual(expect.arrayContaining(['Updated', 'Needs input', 'Archived']))
  expect(before.lines.join()).not.toMatch(/project/i)

  act(() => $inboxProject.set({ owner: { connectionId: 'local', profile: 'default' }, projectId: 'web' }))
  expect(look()).toEqual(before)
  expect(titles()).toEqual(EVERY_CHAT)

  // Folded into the search field, where only a narrowed list brings it out.
  act(() => setPortalSidebarStyle('slim'))
  expect(funnel()).toBeNull()

  // It is still the Inbox's.
  act(() => setInboxSidebar(true))
  expect(funnel()?.getAttribute('aria-label')).toBe('Filters, Project: Website')
})

it('the Inbox puts them on its shelf at once, the sidebar by agent lists them again at once, and neither writes', async () => {
  const shelf = () => document.querySelector('[data-slot="settled-shelf"]')
  const picked = () => document.querySelectorAll('[data-selected]')
  fresh()
  mount()
  await waitFor(() => expect(titles()).toEqual(EVERY_CHAT))

  for (let round = 0; round < 2; round += 1) {
    act(() => setInboxSidebar(true))
    expect(titles(document.querySelector('[data-slot="inbox-list"]')!)).not.toContain('Fix the header')
    await waitFor(() => expect(titles(shelf()!)).toEqual(['Close the books', 'Send the invoice', 'Fix the header']))
    expect(titles(document.querySelector('[data-slot="inbox-list"]')!)).toEqual(['Plan the trip', 'Write the notes'])
    expect(picked()).toHaveLength(0)
    fireEvent.click(screen.getByText('Plan the trip'), { metaKey: true })
    expect(picked()).toHaveLength(1)

    act(() => setInboxSidebar(false))
    await waitFor(() => expect(titles()).toEqual(EVERY_CHAT))
    expect(shelf()).toBeNull()
    expect(picked()).toHaveLength(0)
    expect(runInboxShortcut('settle')).toBe(false)
  }

  expect(written).toEqual([])
})
