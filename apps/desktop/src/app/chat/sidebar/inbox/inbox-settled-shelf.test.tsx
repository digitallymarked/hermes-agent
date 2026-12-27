import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { noteRendererKeyboardActivity, resetTypingActivityTracking } from '@/app/contrib/hooks/use-background-sync'
import { StableNavigateProvider } from '@/app/stable-navigate'
import { SidebarProvider } from '@/components/ui/sidebar'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import { createClientSessionState } from '@/lib/chat-runtime'
import { agentSidebarKey, setSidebarAgentHidden } from '@/store/agent-sidebar-preferences'
import { $inboxProject } from '@/store/chat-inbox'
import { $pinnedSessionIds } from '@/store/layout'
import { $sessionsChangeTick } from '@/store/live-sync'
import { $notifications, clearNotifications } from '@/store/notifications'
import { $portalAgentProjects } from '@/store/portal-projects'
import { $profiles } from '@/store/profile'
import { $gatewayState, $sessions, $sessionsLoading } from '@/store/session'
import { $settledHasMore, $settledSessions, $settledShelfOpen, resetSettledSessions } from '@/store/session-settled'
import { clearAllSessionStates, publishSessionState } from '@/store/session-states'
import { makeSessionInfo } from '@/test/session-info'
import { settleBackend } from '@/test/settle-backend'

import { InboxSidebar } from './inbox-sidebar'

vi.mock('@/plugins/hermes-bots/i18n', async original =>
  (await import('@/test/bots-screen-mocks')).botsI18nMock(original)
)

const { document } = window
const noop = () => {}
const onResumeSession = vi.fn()
/** Every edit that reached the gateway, without what fences it. */
const patched = vi.fn<(id: string, edit: object) => void>()
let server = settleBackend(() => 200)
let shelfReads = 0

// A gateway that can settle lists `settled_at` on every chat, null while the chat is open.
const chat = (id: string, title: string) =>
  makeSessionInfo({ id, last_active: 100, profile: 'default', settled_at: null, started_at: 50, title })
const chats = [chat('one', 'Fix the header'), chat('two', 'Write the notes')]

interface ApiRequest {
  body?: Record<string, unknown>
  method?: string
  path: string
}

const settleOnServer = (id: string) => server.change(id, { settledAt: 200 })

async function api({ body = {}, method, path }: ApiRequest) {
  const url = new URL(path, 'http://backend')
  const id = url.pathname.split('/')[3] ?? ''

  if (method === 'PATCH') {
    const { expected_generation: _generation, expected_revision: _revision, profile: _, request_id: __, ...edit } = body
    patched(id, edit)

    return server.patch(id, body)
  }

  if (url.searchParams.get('settled') === 'only') {
    shelfReads += 1
    const sessions = chats.flatMap(row => {
      const { projectId, settledAt, settleRevision } = server.chat(row.id)
      const listed = { ...row, project_id: projectId, settle_revision: settleRevision, settled_at: settledAt }

      return settledAt ? [listed] : []
    })

    return { limit: 500, offset: 0, sessions, total: sessions.length }
  }

  return { ...server.snapshot(id), sessions: [], total: 0 }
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
  server = settleBackend(() => 200)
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
  resetSettledSessions()
  $settledShelfOpen.set(true)
  $portalAgentProjects.set({})
})

afterEach(() => {
  cleanup()
  $inboxProject.set(null)
  setSidebarAgentHidden({ connectionId: 'local', profile: 'default' }, false)
  vi.useRealTimers()
  Reflect.deleteProperty(window, 'hermesDesktop')
})

const notice = () => act(() => $sessionsChangeTick.set($sessionsChangeTick.get() + 1))
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

it('the shelf is read once a gateway is connected, not before', async () => {
  vi.useFakeTimers()
  $gatewayState.set('idle')
  settleOnServer(chats[0].id)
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
  settleOnServer(chats[0].id)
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
  expect(patched.mock.calls).toMatchObject([
    ['one', { settled: true }],
    ['one', { settle_revision: 1, settled: false }]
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
  settleOnServer('one')
  mount()

  await waitFor(() => expect(shelf().getByText('Fix the header')).toBeTruthy())
  expect(open().getByText('Same id at work')).toBeTruthy()
})

describe('a pinned chat', () => {
  const pins = ['zero', 'one', 'two', 'three']
  const pinnedChats = [chat('zero', 'Order the paint'), ...chats, chat('three', 'Call the bank')]
  const settlePinned = () =>
    fireEvent.click(
      within(screen.getByRole('region', { name: 'Pinned' })).getByRole('button', { name: 'Settle: Fix the header' })
    )
  const undo = () => $notifications.get()[0].action!.onClick()

  beforeEach(() => {
    pins.forEach(id => server.change(id, { pinned: true }))
    $sessions.set(pinnedChats.map(row => ({ ...row, pinned: true })))
    $pinnedSessionIds.set(pins)
    mount()
  })

  it('loses its pin with the settle and has it back with the Undo, each in one write', async () => {
    settlePinned()
    await waitFor(() => expect($notifications.get()).toHaveLength(1))
    expect($pinnedSessionIds.get()).toEqual(['zero', 'two', 'three'])
    expect(server.chat('one')).toMatchObject({ pinned: false, settledAt: 200 })

    undo()
    await waitFor(() => expect($pinnedSessionIds.get()).toEqual(pins))
    expect(server.chat('one')).toMatchObject({ pinned: true, settledAt: null })
    expect(patched.mock.calls).toMatchObject([
      ['one', { pinned: false, settled: true }],
      ['one', { pinned: true, settle_revision: 1, settled: false }]
    ])
  })

  it('stays unpinned after the Undo where someone else had taken the pin off before it was settled', async () => {
    server.change('one', { pinned: false })
    settlePinned()
    await waitFor(() => expect($notifications.get()).toHaveLength(1))
    undo()

    await waitFor(() => expect(server.chat('one').settledAt).toBeNull())
    await waitFor(() => expect($pinnedSessionIds.get()).toEqual(['zero', 'two', 'three']))
    expect(server.chat('one').pinned).toBe(false)
  })

  it.each([
    { by: ['three', 'zero', 'two'], what: 'were put in another order', where: ['three', 'zero', 'one', 'two'] },
    { by: ['two', 'three'], what: 'lost the one before it', where: ['one', 'two', 'three'] },
    { by: [], what: 'are all gone', where: ['one'] }
  ])('goes back to its place where the other pins $what meanwhile, and moves none of them', async ({ by, where }) => {
    settlePinned()
    await waitFor(() => expect($notifications.get()).toHaveLength(1))
    act(() => $pinnedSessionIds.set(by))

    undo()
    await waitFor(() => expect($pinnedSessionIds.get()).toEqual(where))
  })

  it('keeps its pin where the gateway refuses to settle it', async () => {
    server.change('one', { archived: true })
    settlePinned()

    await waitFor(() => expect($notifications.get()[0]?.message).toBe('1 changed since, left as is.'))
    expect(patched).toHaveBeenCalledTimes(1)
    await waitFor(() => expect($pinnedSessionIds.get()).toEqual(pins))
    expect(server.chat('one')).toMatchObject({ pinned: true, settledAt: null })
  })

  it('stays unpinned where it was settled anew before the Undo', async () => {
    settlePinned()
    await waitFor(() => expect($notifications.get()).toHaveLength(1))
    server.change('one', { settledAt: null })
    server.change('one', { settledAt: 200 })

    undo()
    await waitFor(() => expect($notifications.get()[0]?.message).toBe('1 changed since, left as is.'))
    expect(server.chat('one')).toMatchObject({ pinned: false, settledAt: 200 })
    expect($pinnedSessionIds.get()).toEqual(['zero', 'two', 'three'])
  })
})

it('a chat that was settled a moment after it was pinned is not pinned any more when a message brings it back', async () => {
  mount()
  fireEvent.contextMenu(open().getByText('Fix the header'))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Pin' }))
  await waitFor(() => expect(screen.getByRole('region', { name: 'Pinned' })).toBeTruthy())

  fireEvent.click(screen.getByRole('button', { name: 'Settle: Fix the header' }))
  await waitFor(() => expect(shelf().getByText('Fix the header')).toBeTruthy())
  expect(patched).toHaveBeenLastCalledWith('one', expect.objectContaining({ pinned: false, settled: true }))

  act(() => $sessions.set([{ ...chats[0], last_active: 300, settle_revision: -1 }, chats[1]]))
  expect(open().getByText('Fix the header')).toBeTruthy()
  expect(screen.queryByRole('region', { name: 'Pinned' })).toBeNull()
})

it('opening a settled chat reads it without reopening it; Reopen is its own action', async () => {
  settleOnServer('one')
  mount()
  await waitFor(() => expect(shelf().getByText('Fix the header')).toBeTruthy())

  fireEvent.click(shelf().getByText('Fix the header'))
  expect(onResumeSession).toHaveBeenCalledWith('one', expect.objectContaining({ id: 'one' }))
  expect(patched).not.toHaveBeenCalled()

  fireEvent.click(shelf().getByRole('button', { name: 'Reopen: Fix the header' }))
  await waitFor(() => expect(open().getByText('Fix the header')).toBeTruthy())
})

it.each([
  { by: 'its row', reopen: () => fireEvent.click(shelf().getByRole('button', { name: 'Reopen: Fix the header' })) },
  {
    by: 'the strip',
    reopen: () => {
      fireEvent.click(shelf().getByRole('button', { name: 'Fix the header' }), { metaKey: true })
      fireEvent.click(within(screen.getByRole('toolbar')).getByRole('button', { name: 'Reopen' }))
    }
  }
])('Reopen by $by among the chats of a project leaves one that was moved out of it since', async ({ reopen }) => {
  const owner = { connectionId: 'local', profile: 'default' }
  const projects = [{ createdAt: 1, id: 'web', name: 'Website' }]
  $portalAgentProjects.set({ [agentSidebarKey(owner)]: { projects, sessionProject: {} } })
  server.change('one', { projectId: 'web', settledAt: 200 })
  mount()
  await waitFor(() => expect(shelf().getByText('Fix the header')).toBeTruthy())
  act(() => $inboxProject.set({ owner, projectId: 'web' }))

  server.change('one', { projectId: 'other' })
  reopen()
  await waitFor(() => expect($notifications.get()[0]?.message).toBe('1 changed since, left as is.'))
  expect(server.chat('one').settledAt).toBe(200)
})

it('a running chat says why it cannot be settled', () => {
  publishSessionState('runtime-one', { ...createClientSessionState('one'), busy: true })
  mount()

  const settle = screen.getByRole('button', { name: 'Settle: Fix the header, Still running' })
  expect(settle.getAttribute('aria-disabled')).toBe('true')
  fireEvent.click(settle)
  expect(patched).not.toHaveBeenCalled()
})
