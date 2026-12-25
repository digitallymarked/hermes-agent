import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { noteRendererKeyboardActivity, resetTypingActivityTracking } from '@/app/contrib/hooks/use-background-sync'
import { StableNavigateProvider } from '@/app/stable-navigate'
import { SidebarProvider } from '@/components/ui/sidebar'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import { createClientSessionState } from '@/lib/chat-runtime'
import { setSidebarAgentHidden } from '@/store/agent-sidebar-preferences'
import { $pinnedSessionIds } from '@/store/layout'
import { $sessionsChangeTick } from '@/store/live-sync'
import { $notifications, clearNotifications } from '@/store/notifications'
import { $portalAgentProjects } from '@/store/portal-projects'
import { $profiles } from '@/store/profile'
import { $gatewayState, $sessions, $sessionsLoading } from '@/store/session'
import { $settledHasMore, $settledSessions, $settledShelfOpen } from '@/store/session-settled'
import { clearAllSessionStates, publishSessionState } from '@/store/session-states'
import { makeSessionInfo } from '@/test/session-info'

import { InboxSidebar } from './inbox-sidebar'

vi.mock('@/plugins/hermes-bots/i18n', async original =>
  (await import('@/test/bots-screen-mocks')).botsI18nMock(original)
)

const { document } = window
const noop = () => {}
const onResumeSession = vi.fn()
const patched = vi.fn<(id: string, settled: unknown) => void>()
let settledOnServer: Set<string>
let shelfReads = 0

// A gateway that can settle lists `settled_at` on every chat, null while the chat is open.
const chat = (id: string, title: string) =>
  makeSessionInfo({ id, last_active: 100, profile: 'default', settled_at: null, started_at: 50, title })
const chats = [chat('one', 'Fix the header'), chat('two', 'Write the notes')]

interface ApiRequest {
  body?: { settled?: boolean }
  method?: string
  path: string
}

async function api({ body, method, path }: ApiRequest) {
  const url = new URL(path, 'http://backend')
  const id = url.pathname.split('/')[3] ?? ''

  if (method === 'PATCH') {
    patched(id, body?.settled)

    if (body?.settled !== undefined) {
      settledOnServer[body.settled ? 'add' : 'delete'](id)
    }

    return { settled_at: body?.settled ? 200 : null, settled_changed: true }
  }

  if (url.searchParams.get('settled') === 'only') {
    shelfReads += 1
    const sessions = chats.filter(row => settledOnServer.has(row.id)).map(row => ({ ...row, settled_at: 200 }))

    return { limit: 500, offset: 0, sessions, total: sessions.length }
  }

  return { exists: true, runtime_generation: 0, runtime_revision: 0, session_id: id, sessions: [], total: 0 }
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

const open = () => within(document.querySelector<HTMLElement>('[data-slot="inbox-list"]')!)
const shelf = () => within(screen.getByRole('region', { name: 'Settled' }))

beforeEach(() => {
  Object.defineProperty(window, 'hermesDesktop', { configurable: true, value: { api } })
  settledOnServer = new Set()
  shelfReads = 0
  onResumeSession.mockClear()
  patched.mockClear()
  $pinnedSessionIds.set([])
  clearNotifications()
  clearAllSessionStates()
  $profiles.set([{ name: 'default', is_default: true }] as typeof $profiles.value)
  $sessions.set(chats)
  $sessionsLoading.set(false)
  $gatewayState.set('open')
  $settledSessions.set([])
  $settledShelfOpen.set(true)
  $portalAgentProjects.set({})
})

afterEach(() => {
  cleanup()
  setSidebarAgentHidden({ connectionId: 'local', profile: 'default' }, false)
  vi.useRealTimers()
  Reflect.deleteProperty(window, 'hermesDesktop')
})

const notice = () => act(() => $sessionsChangeTick.set($sessionsChangeTick.get() + 1))
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

it('the shelf is read once a gateway is connected, not before', async () => {
  vi.useFakeTimers()
  $gatewayState.set('idle')
  settledOnServer = new Set([chats[0].id])
  mount()
  await pass(1_000)
  expect($settledSessions.get()).toEqual([])

  act(() => $gatewayState.set('open'))
  await pass(1_000)
  expect($settledSessions.get().map(row => row.id)).toEqual([chats[0].id])
})

it('finds the shelf of a gateway whose chats are all settled, beside one older than settling that lists open ones', async () => {
  vi.useFakeTimers()
  // The older gateway does not say of its chats whether they are settled; the other lists none that is open.
  const { settled_at: _unlisted, ...older } = chats[1]
  $sessions.set([older as (typeof chats)[number]])
  settledOnServer = new Set([chats[0].id])
  mount()
  await pass(1_000)

  expect(shelf().getByText('Fix the header')).toBeTruthy()
})

it('a run of change notices reads the shelf once per gap, and its last notice is still read', async () => {
  vi.useFakeTimers()
  mount()
  await pass(1_000)
  expect(shelfReads).toBe(1)

  // A streaming turn: the gateway sends a notice every two seconds.
  for (let sent = 0; sent < 4; sent += 1) {
    notice()
    await pass(2_000)
  }

  expect(shelfReads).toBe(1)
  await pass(2_000)
  expect(shelfReads).toBe(2)

  await pass(30_000)
  expect(shelfReads).toBe(2)
})

it('a re-read waits for the keyboard to rest', async () => {
  vi.useFakeTimers()

  try {
    mount()
    await pass(15_000)
    expect(shelfReads).toBe(1)

    notice()

    for (let typed = 0; typed < 5; typed += 1) {
      noteRendererKeyboardActivity()
      await pass(1_000)
    }

    expect(shelfReads).toBe(1)
    await pass(2_000)
    expect(shelfReads).toBe(2)
  } finally {
    resetTypingActivityTracking()
  }
})

it('what the user settles shows at once, and is read back without waiting out the gap between re-reads', async () => {
  vi.useFakeTimers()
  mount()
  await pass(1_000)
  expect(shelfReads).toBe(1)

  fireEvent.click(open().getByRole('button', { name: 'Settle: Fix the header' }))
  await pass(100)
  expect(shelf().getByText('Fix the header')).toBeTruthy()
  expect(shelfReads).toBe(1)

  await pass(1_000)
  expect(shelfReads).toBe(2)
  expect(shelf().getByText('Fix the header')).toBeTruthy()
})

it('settling a chat moves it to the shelf, and Undo brings it back', async () => {
  mount()
  expect(screen.queryByRole('region', { name: 'Settled' })).toBeNull()

  fireEvent.click(open().getByRole('button', { name: 'Settle: Fix the header' }))
  await waitFor(() => expect(shelf().getByText('Fix the header')).toBeTruthy())
  expect(open().queryByText('Fix the header')).toBeNull()
  expect(open().getByText('Write the notes')).toBeTruthy()

  const [toast] = $notifications.get()
  expect(toast.message).toBe('Settled “Fix the header”.')
  toast.action?.onClick()

  await waitFor(() => expect(open().getByText('Fix the header')).toBeTruthy())
  expect(patched.mock.calls).toEqual([
    ['one', true],
    ['one', false]
  ])
})

it('the list says that there are no chats only where there are none: not over settled ones, nor for those of a hidden agent', () => {
  const nothing = () => document.querySelector('.portal-inbox-scroll .portal-sidebar-empty')?.textContent
  $gatewayState.set('idle')
  $sessions.set([])
  $settledSessions.set([{ ...chats[0], settled_at: 200 }])
  mount()
  expect(nothing()).toBeUndefined()

  // Past what the shelf has read.
  act(() => {
    $settledSessions.set([])
    $settledHasMore.set(true)
  })
  expect(nothing()).toBeUndefined()

  act(() => $settledHasMore.set(false))
  expect(nothing()).toBe('No sessions yet')

  act(() => {
    setSidebarAgentHidden({ connectionId: 'local', profile: 'default' }, true)
    $sessions.set(chats)
  })
  expect(open().queryByText('Fix the header')).toBeNull()
  expect(nothing()).toBeUndefined()
})

it("a settled chat does not hide another agent's chat with the same id", async () => {
  $profiles.set([{ name: 'default', is_default: true }, { name: 'work' }] as typeof $profiles.value)
  $sessions.set([{ ...chats[0], profile: 'work', title: 'Same id at work' }])
  settledOnServer.add('one')
  mount()

  await waitFor(() => expect(shelf().getByText('Fix the header')).toBeTruthy())
  expect(open().getByText('Same id at work')).toBeTruthy()
})

it('Undo puts a pinned chat back in its place among the pins', async () => {
  $sessions.set(chats.map(row => ({ ...row, pinned: true })))
  $pinnedSessionIds.set(['one', 'two'])
  mount()

  fireEvent.click(
    within(screen.getByRole('region', { name: 'Pinned' })).getByRole('button', { name: 'Settle: Fix the header' })
  )
  await waitFor(() => expect($notifications.get()).toHaveLength(1))
  expect($pinnedSessionIds.get()).toEqual(['two'])

  $notifications.get()[0].action?.onClick()
  await waitFor(() => expect($pinnedSessionIds.get()).toEqual(['one', 'two']))
})

it('opening a settled chat reads it without reopening it; Reopen is its own action', async () => {
  settledOnServer.add('one')
  mount()
  await waitFor(() => expect(shelf().getByText('Fix the header')).toBeTruthy())

  fireEvent.click(shelf().getByText('Fix the header'))
  expect(onResumeSession).toHaveBeenCalledWith('one', expect.objectContaining({ id: 'one' }))
  expect(patched).not.toHaveBeenCalled()

  fireEvent.click(shelf().getByRole('button', { name: 'Reopen: Fix the header' }))
  await waitFor(() => expect(open().getByText('Fix the header')).toBeTruthy())
})

it('a running chat says why it cannot be settled', () => {
  publishSessionState('runtime-one', { ...createClientSessionState('one'), busy: true })
  mount()

  const settle = screen.getByRole('button', { name: 'Settle: Fix the header, Still running' })
  expect(settle.getAttribute('aria-disabled')).toBe('true')
  fireEvent.click(settle)
  expect(patched).not.toHaveBeenCalled()
})
