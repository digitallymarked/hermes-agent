/** One gateway saved twice, by its address and over SSH: each of the two connections lists every chat. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { $apiRequestScope } from '@/api/client'
import { StableNavigateProvider } from '@/app/stable-navigate'
import { SidebarProvider } from '@/components/ui/sidebar'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import type { SessionInfo } from '@/hermes'
import { createClientSessionState } from '@/lib/chat-runtime'
import { setSidebarAgentHidden } from '@/store/agent-sidebar-preferences'
import { $inboxAgentsOpen, $inboxProject, $inboxSidebarChoice, setInboxSidebar } from '@/store/chat-inbox'
import { $fleetRoster } from '@/store/fleet-roster'
import { $inboxOutcomes, noteTurnEnded } from '@/store/inbox-outcomes'
import { $pinnedSessionIds, setSidebarOrdering } from '@/store/layout'
import { $notifications, clearNotifications } from '@/store/notifications'
import { $portalAgentProjects } from '@/store/portal-projects'
import { $profiles } from '@/store/profile'
import { $gatewayState, $sessions, $sessionsLoading, setSelectedStoredSessionId } from '@/store/session'
import { resetSessionPinMirror } from '@/store/session-pin-sync'
import { $settledSessions, $settledShelfOpen } from '@/store/session-settled'
import {
  $sessionTiles,
  clearAllSessionStates,
  publishSessionState,
  recordSessionEventScope
} from '@/store/session-states'
import { deferred } from '@/test/deferred'
import { makeSessionInfo } from '@/test/session-info'
import { settleBackend } from '@/test/settle-backend'

import { $simplifiedPinnedRows } from '../use-simplified-pin-writes'

import { clearInboxSelection } from './inbox-selection'
import { InboxSidebar } from './inbox-sidebar'

vi.mock('@/plugins/hermes-bots/i18n', async original =>
  (await import('@/test/bots-screen-mocks')).botsI18nMock(original)
)

const { document } = window
const noop = () => {}
const onResumeSession = vi.fn()

/** The gateway saved twice, and another one. */
const INSTALLS = { lan: 'gw-lan', 'lan-ssh': 'gw-lan', studio: 'gw-studio' }

const chat = (id: string, title: string, last_active: number, extra: Partial<SessionInfo> = {}) =>
  makeSessionInfo({ id, last_active, profile: 'default', settled_at: null, started_at: 50, title, ...extra })

const twice = (...rows: SessionInfo[]) =>
  ['lan', 'lan-ssh'].flatMap(connection_id => rows.map(row => ({ ...row, connection_id })))

const trip = chat('trip', 'Plan the trip', 400)
const notes = chat('notes', 'Write the notes', 300)
const plan = chat('plan', 'Release plan', 200)

let server = settleBackend(() => 900)
/** What the gateway waits for before it answers a write. */
let saving: () => Promise<unknown> = async () => {}
let hits: object[] = []

interface ApiRequest {
  body?: { pinned?: boolean; settled?: boolean }
  connectionId?: null | string
  method?: string
  path: string
}

async function api({ body, connectionId, method, path }: ApiRequest) {
  const { pathname } = new URL(path, 'http://backend')
  const id = pathname.split('/')[3] ?? ''

  if (pathname.endsWith('/mutation-snapshot')) {
    return server.snapshot(id)
  }

  if (method === 'PATCH') {
    await saving()

    return body?.settled === undefined ? { ok: true } : server.patch(id, body, connectionId)
  }

  return pathname === '/api/sessions/search'
    ? { has_more: false, results: hits }
    : { limit: 500, offset: 0, sessions: [], total: 0 }
}

const roster = (...listed: (keyof typeof INSTALLS)[]) =>
  $fleetRoster.set({
    agents: listed.map(connectionId => ({
      connectionId,
      connectionKind: 'remote',
      connectionLabel: connectionId,
      handle: 'default',
      profile: 'default',
      targetProfile: 'default'
    })),
    sources: Object.entries(INSTALLS).map(([connectionId, installId]) => ({
      connectionId,
      installId,
      kind: 'remote',
      label: connectionId,
      reachable: true
    }))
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
/** Every section that holds a chat, with its chats. The one without a name is the list. */
const sections = () =>
  Object.fromEntries(
    [...document.querySelectorAll('.portal-inbox section, [data-slot="inbox-list"]')]
      .map(section => [section.getAttribute('aria-label') ?? 'Threads', titlesIn(section)] as const)
      .filter(([, titles]) => titles.length > 0)
  )
const openButton = (title: string) =>
  screen.getByText(title).closest('.portal-session-item')!.querySelector<HTMLElement>('.portal-session-open')!

/** What a turn of the chat has come to, by the events of the connection it was sent on. */
const run = (id: string, connectionId: string, state: object) =>
  act(() => {
    recordSessionEventScope({ connectionId, profile: 'default', session_id: `rt-${id}` })
    publishSessionState(`rt-${id}`, { ...createClientSessionState(id), ...state })
  })

beforeEach(() => {
  setInboxSidebar(true)
  Object.defineProperty(window, 'hermesDesktop', { configurable: true, value: { api } })
  onResumeSession.mockClear()
  clearNotifications()
  clearAllSessionStates()
  resetSessionPinMirror()
  server = settleBackend(() => 900)
  saving = async () => {}
  hits = []
  $apiRequestScope.set({ connectionId: 'lan', profile: null })
  roster('lan', 'studio')
  $profiles.set([{ name: 'default', is_default: true }] as typeof $profiles.value)
  $gatewayState.set('idle')
  $sessions.set(twice(trip, notes, plan))
  $sessionsLoading.set(false)
  $settledSessions.set([])
  $settledShelfOpen.set(true)
  $inboxAgentsOpen.set(true)
  $inboxProject.set(null)
  $portalAgentProjects.set({})
  $pinnedSessionIds.set([])
  $simplifiedPinnedRows.set(new Map())
  $inboxOutcomes.set({})
  $sessionTiles.set([])
  setSelectedStoredSessionId(null)
  setSidebarOrdering('updated')
})

afterEach(() => {
  cleanup()
  clearInboxSelection()
  setSidebarAgentHidden({ connectionId: 'lan', profile: 'default' }, false)
  $apiRequestScope.set({ connectionId: null, profile: null })
  $fleetRoster.set(null)
  $inboxAgentsOpen.set(false)
  $inboxSidebarChoice.set(null)
  vi.useRealTimers()
  Reflect.deleteProperty(window, 'hermesDesktop')
})

it.each(['lan', 'lan-ssh'])('lists each chat once in every section, its turns told of by %s', via => {
  vi.useFakeTimers()
  $sessions.set(
    twice(
      chat('keep', 'Keep in view', 350, { pinned: true }),
      chat('asks', 'Pick a font', 340),
      chat('done', 'Fix the header', 330),
      trip,
      chat('runs', 'Build the page', 320)
    )
  )
  $settledSessions.set(twice(chat('old', 'Old fix', 60, { settled_at: 800 })))
  mount()
  run('asks', via, { needsInput: true })
  run('runs', via, { busy: true })
  run('done', via, { busy: true })
  run('done', via, { busy: false })
  act(() => noteTurnEnded({ kind: 'finished', runtimeId: 'rt-done', storedSessionId: 'done' }))
  act(() => void vi.advanceTimersByTime(2_100))

  expect(sections()).toEqual({
    Finished: ['Fix the header'],
    'Needs input': ['Pick a font'],
    Pinned: ['Keep in view'],
    Settled: ['Old fix'],
    Threads: ['Plan the trip'],
    Working: ['Build the page']
  })
})

it('a chat is settled and brought back with one row at every step, though the other connection still lists it as it was', async () => {
  mount()
  fireEvent.click(screen.getByRole('button', { name: 'Settle: Plan the trip' }))
  await waitFor(() => expect($notifications.get()).toHaveLength(1))
  expect(sections()).toEqual({ Settled: ['Plan the trip'], Threads: ['Write the notes', 'Release plan'] })

  act(() => $settledSessions.set(twice({ ...trip, settled_at: 900 })))
  expect(sections()).toEqual({ Settled: ['Plan the trip'], Threads: ['Write the notes', 'Release plan'] })

  fireEvent.click(screen.getByRole('button', { name: 'Reopen: Plan the trip' }))
  await waitFor(() => expect(server.chat('trip').settledAt).toBeNull())
  await waitFor(() => expect(sections()).toEqual({ Threads: ['Plan the trip', 'Write the notes', 'Release plan'] }))
  expect(server.writes.map(({ connectionId, id }) => [id, connectionId])).toEqual([
    ['trip', 'lan'],
    ['trip', 'lan']
  ])
})

it('chats are picked and settled together, each counted once', async () => {
  mount()
  fireEvent.click(openButton('Plan the trip'), { metaKey: true })
  fireEvent.click(openButton('Release plan'), { shiftKey: true })

  const strip = within(screen.getByRole('toolbar', { name: '3 selected' }))
  fireEvent.click(strip.getByRole('button', { name: 'Settle' }))
  await waitFor(() => expect($notifications.get().map(({ message }) => message)).toEqual(['Settled 3 chats.']))
  expect(sections()).toEqual({ Settled: expect.arrayContaining(['Plan the trip', 'Write the notes', 'Release plan']) })
  expect(server.writes).toHaveLength(3)
})

it('a chat is pinned and unpinned in one place at a time', async () => {
  const answer = deferred<void>()
  mount()
  const menu = async (item: string) => {
    fireEvent.contextMenu(openButton('Release plan'))
    fireEvent.click(await screen.findByRole('menuitem', { name: item }))
  }

  await menu('Pin')
  await waitFor(() =>
    expect(sections()).toEqual({ Pinned: ['Release plan'], Threads: ['Plan the trip', 'Write the notes'] })
  )

  act(() => $sessions.set(twice(trip, notes, { ...plan, pinned: true })))
  saving = () => answer.promise
  await menu('Unpin')
  await waitFor(() => expect(sections()).toEqual({ Threads: ['Plan the trip', 'Write the notes', 'Release plan'] }))
  await act(async () => answer.resolve())
})

it('the open chat keeps the row of the connection it is open on, and a click on it is not refused', () => {
  run('notes', 'lan-ssh', {})
  $sessionTiles.set([{ ownerRoute: { connectionId: 'lan-ssh', profile: 'default' }, storedSessionId: 'notes' }])
  mount()
  expect(sections()).toEqual({ Threads: ['Plan the trip', 'Write the notes', 'Release plan'] })

  fireEvent.click(openButton('Write the notes'))
  expect(onResumeSession).toHaveBeenCalledWith('notes', expect.objectContaining({ connection_id: 'lan-ssh' }))
})

it('two gateways that each have a chat under one id keep both', () => {
  $sessions.set([...twice(trip), chat('trip', 'Studio trip', 390, { connection_id: 'studio' })])
  mount()
  expect(sections()).toEqual({ Threads: ['Plan the trip', 'Studio trip'] })
  // Its id alone does not say which of the two is meant.
  expect(screen.queryByRole('button', { name: /^Settle:/ })).toBeNull()
})

it('a search finds each chat once', async () => {
  hits = [
    {
      last_active: 400,
      model: null,
      session_id: 'trip',
      session_started: 50,
      snippet: '',
      source: null,
      title: trip.title
    }
  ]
  mount()
  fireEvent.click(screen.getByRole('button', { name: /search/i }))
  fireEvent.change(screen.getByLabelText(/search/i, { selector: 'input' }), { target: { value: 'trip' } })
  await waitFor(() => expect(sections()).toEqual({ Threads: ['Plan the trip'] }))
})

it.each([
  { listed: 'lan-ssh', shows: 'the one the list of agents has', way: () => {} },
  {
    listed: 'lan',
    shows: 'the one whose agent is not hidden',
    way: () => setSidebarAgentHidden({ connectionId: 'lan', profile: 'default' }, true)
  }
] as const)('of two connections that are not the window’s own a chat is shown by $shows', ({ listed, way }) => {
  $apiRequestScope.set({ connectionId: 'studio', profile: null })
  roster(listed, 'studio')
  way()
  mount()
  expect(sections()).toEqual({ Threads: ['Plan the trip', 'Write the notes', 'Release plan'] })

  fireEvent.click(openButton('Plan the trip'))
  expect(onResumeSession).toHaveBeenCalledWith('trip', expect.objectContaining({ connection_id: 'lan-ssh' }))
})

it('its agent is listed once', () => {
  mount()
  const agents = within(screen.getByRole('region', { name: 'Agents' }))
  expect(agents.getAllByRole('button', { name: /^New (chat|session): / })).toHaveLength(2)
})
