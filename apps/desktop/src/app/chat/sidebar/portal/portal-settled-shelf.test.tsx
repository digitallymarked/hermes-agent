import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setApiRequestConnection } from '@/api/client'
import { noteRendererKeyboardActivity, resetTypingActivityTracking } from '@/app/contrib/hooks/use-background-sync'
import { StableNavigateProvider } from '@/app/stable-navigate'
import { SidebarProvider } from '@/components/ui/sidebar'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import { createClientSessionState } from '@/lib/chat-runtime'
import { agentSidebarKey } from '@/store/agent-sidebar-preferences'
import { $inboxSidebarChoice, setInboxSidebar } from '@/store/chat-inbox'
import { wipeSessionListsForGatewaySwitch } from '@/store/gateway-switch'
import { $pinnedSessionIds } from '@/store/layout'
import { $sessionsChangeTick } from '@/store/live-sync'
import { $notifications, clearNotifications } from '@/store/notifications'
import { $portalAgentProjects, type PortalProject } from '@/store/portal-projects'
import { $profiles } from '@/store/profile'
import { $gatewayState, $sessions, $sessionsLoading } from '@/store/session'
import { $settledSessions, $settledShelfOpen } from '@/store/session-settled'
import { clearAllSessionStates, publishSessionState } from '@/store/session-states'
import { setPortalPreferred } from '@/store/shell-variant'
import { makeSessionInfo } from '@/test/session-info'

import { portalSettleCopy } from './portal-settle-copy'
import { PortalSidebar } from './portal-sidebar'
import { settleChat, undoLastSettle } from './settle-actions'

vi.mock('@/plugins/hermes-bots/i18n', async original =>
  (await import('@/test/bots-screen-mocks')).botsI18nMock(original)
)

const noop = () => {}
const onResumeSession = vi.fn()
const patched = vi.fn<(id: string, settled: unknown) => void>()
let patchedOn: (string | undefined)[] = []
let settledOnServer: Set<string>
let shelfReads = 0

// A gateway that can settle lists `settled_at` on every chat, null while the chat is open.
const chat = (id: string, title: string) =>
  makeSessionInfo({ id, last_active: 100, profile: 'default', settled_at: null, started_at: 50, title })
const chats = [chat('one', 'Fix the header'), chat('two', 'Write the notes')]

interface ApiRequest {
  body?: { settled?: boolean }
  connectionId?: string
  method?: string
  path: string
}

async function api({ body, connectionId, method, path }: ApiRequest) {
  const url = new URL(path, 'http://backend')
  const id = url.pathname.split('/')[3] ?? ''

  if (method === 'PATCH') {
    patched(id, body?.settled)
    patchedOn.push(connectionId)

    if (body?.settled !== undefined) {
      settledOnServer[body.settled ? 'add' : 'delete'](id)
    }

    return { ok: true }
  }

  if (url.searchParams.get('settled') === 'only') {
    shelfReads += 1
    const sessions = chats.filter(row => settledOnServer.has(row.id)).map(row => ({ ...row, settled_at: 200 }))

    return { limit: 500, offset: 0, sessions, total: sessions.length }
  }

  return { exists: true, runtime_generation: 0, runtime_revision: 0, session_id: id, sessions: [], total: 0 }
}

function mount() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <StableNavigateProvider>
          <RootTooltipProvider>
            <SidebarProvider>
              <PortalSidebar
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
}

const agents = () => within(screen.getByRole('region', { name: 'Agents' }))
const shelf = () => within(screen.getByRole('region', { name: 'Settled' }))

beforeEach(() => {
  setPortalPreferred(true)
  // The sidebar by agent is what a window shows with the Inbox off.
  setInboxSidebar(false)
  Object.defineProperty(window, 'hermesDesktop', { configurable: true, value: { api } })
  settledOnServer = new Set()
  shelfReads = 0
  onResumeSession.mockClear()
  patched.mockClear()
  patchedOn = []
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
  setApiRequestConnection(null)
  $inboxSidebarChoice.set(null)
  setPortalPreferred(false)
  Reflect.deleteProperty(window, 'hermesDesktop')
})

it('the shelf is read once a gateway is connected, not before', async () => {
  vi.useFakeTimers()

  try {
    $gatewayState.set('idle')
    settledOnServer = new Set([chats[0].id])
    mount()
    await act(() => vi.advanceTimersByTimeAsync(1_000))
    expect($settledSessions.get()).toEqual([])

    act(() => $gatewayState.set('open'))
    await act(() => vi.advanceTimersByTimeAsync(1_000))
    expect($settledSessions.get().map(row => row.id)).toEqual([chats[0].id])
  } finally {
    vi.useRealTimers()
  }
})

const notice = () => act(() => $sessionsChangeTick.set($sessionsChangeTick.get() + 1))
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

it('a run of change notices reads the shelf once per gap, and its last notice is still read', async () => {
  vi.useFakeTimers()

  try {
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
  } finally {
    vi.useRealTimers()
  }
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
    vi.useRealTimers()
  }
})

it('what the user settles shows at once, and is read back without waiting out the gap between re-reads', async () => {
  vi.useFakeTimers()

  try {
    mount()
    await pass(1_000)
    expect(shelfReads).toBe(1)

    fireEvent.click(agents().getByRole('button', { name: 'Settle: Fix the header' }))
    await pass(100)
    expect(shelf().getByText('Fix the header')).toBeTruthy()
    expect(shelfReads).toBe(1)

    await pass(1_000)
    expect(shelfReads).toBe(2)
    expect(shelf().getByText('Fix the header')).toBeTruthy()
  } finally {
    vi.useRealTimers()
  }
})

it('settling a chat moves it to the Settled shelf, and Undo brings it back', async () => {
  mount()
  expect(screen.queryByRole('region', { name: 'Settled' })).toBeNull()

  fireEvent.click(agents().getByRole('button', { name: 'Settle: Fix the header' }))

  await waitFor(() => expect(shelf().getByText('Fix the header')).toBeTruthy())
  expect(agents().queryByText('Fix the header')).toBeNull()
  expect(agents().getByText('Write the notes')).toBeTruthy()

  const [toast] = $notifications.get()
  expect(toast.message).toBe('Settled “Fix the header”.')
  toast.action?.onClick()

  await waitFor(() => expect(agents().getByText('Fix the header')).toBeTruthy())
  expect(patched.mock.calls).toEqual([
    ['one', true],
    ['one', false]
  ])
})

it("a settled chat does not hide another agent's chat with the same id", async () => {
  $profiles.set([{ name: 'default', is_default: true }, { name: 'work' }] as typeof $profiles.value)
  $sessions.set([{ ...chats[0], profile: 'work', title: 'Same id at work' }])
  settledOnServer.add('one')
  mount()

  await waitFor(() => expect(shelf().getByText('Fix the header')).toBeTruthy())
  expect(agents().getByText('Same id at work')).toBeTruthy()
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

it('Undo goes to the connection the chat was settled on, whichever is active by then', async () => {
  setApiRequestConnection('laptop')
  await settleChat(chats[0], portalSettleCopy('en'))

  setApiRequestConnection('studio')
  $notifications.get()[0].action?.onClick()

  await waitFor(() => expect(patched).toHaveBeenCalledTimes(2))
  expect(patchedOn).toEqual(['laptop', 'laptop'])
})

it('switching the gateway in Settings drops the shelf and the last Undo with the rest of its chats', async () => {
  await settleChat(chats[0], portalSettleCopy('en'))
  wipeSessionListsForGatewaySwitch()

  expect($settledSessions.get()).toEqual([])
  expect(undoLastSettle()).toBe(false)
  expect(patched).toHaveBeenCalledTimes(1)
})

it('opening a settled chat reads it without reopening it; Reopen is its own action', async () => {
  settledOnServer.add('one')
  mount()
  await waitFor(() => expect(shelf().getByText('Fix the header')).toBeTruthy())

  fireEvent.click(shelf().getByText('Fix the header'))
  expect(onResumeSession).toHaveBeenCalledWith('one', expect.objectContaining({ id: 'one' }))
  expect(patched).not.toHaveBeenCalled()

  fireEvent.click(shelf().getByRole('button', { name: 'Reopen: Fix the header' }))
  await waitFor(() => expect(agents().getByText('Fix the header')).toBeTruthy())
  // The row back under its agent says it; only the Inbox adds a message with Undo.
  expect($notifications.get()).toEqual([])
})

it('a running chat says why it cannot be settled', () => {
  publishSessionState('runtime-one', { ...createClientSessionState('one'), busy: true })
  mount()

  const settle = agents().getByRole('button', { name: 'Settle: Fix the header, Still running' })
  expect(settle.getAttribute('aria-disabled')).toBe('true')
  fireEvent.click(settle)
  expect(patched).not.toHaveBeenCalled()
})

describe('projects', () => {
  const ownerKey = agentSidebarKey({ connectionId: 'local', profile: 'default' })

  const setProjects = (...projects: PortalProject[]) => {
    const filed = Object.fromEntries(chats.map(row => [row.id, 'web']))
    const entry = { projects, sessionProject: filed }
    $portalAgentProjects.set({ [ownerKey]: entry })
  }

  const website = { createdAt: 1, id: 'web', name: 'Website' }
  const folders = () =>
    agents()
      .queryAllByText(/^(Website|Empty)$/)
      .map(el => el.textContent)

  const settleWebsite = async () => {
    fireEvent.contextMenu(agents().getByText('Website'))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Settle project' }))
  }

  it('settling a project moves its folder to the shelf as a group, and Undo puts both back', async () => {
    setProjects(website, { createdAt: 2, id: 'empty', name: 'Empty' })
    mount()
    expect(folders()).toEqual(['Website', 'Empty'])

    await settleWebsite()
    await waitFor(() => expect(folders()).toEqual(['Empty']))

    const group = shelf().getByRole('button', { name: /^Website/ })
    expect(group.textContent).toContain('2')
    expect(shelf().queryByText('Fix the header')).toBeNull()
    fireEvent.click(group)
    expect(shelf().getByText('Fix the header')).toBeTruthy()

    const [toast] = $notifications.get()
    expect(toast.message).toBe('Settled Website with 2 chats.')
    toast.action?.onClick()
    await waitFor(() => expect(folders()).toEqual(['Website', 'Empty']))
    expect(screen.queryByRole('region', { name: 'Settled' })).toBeNull()
  })

  it('a settled project comes back from the shelf with its chats', async () => {
    setProjects(website)
    mount()
    await settleWebsite()
    fireEvent.click(await screen.findByRole('button', { name: 'Reopen: Website' }))

    await waitFor(() => expect(folders()).toEqual(['Website']))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Settled' })).toBeNull())
    expect(settledOnServer.size).toBe(0)
  })

  it('a running chat keeps its project in the list', async () => {
    setProjects(website)
    publishSessionState('runtime-one', { ...createClientSessionState('one'), busy: true })
    mount()
    await settleWebsite()

    await waitFor(() => expect(settledOnServer).toEqual(new Set(['two'])))
    await waitFor(() =>
      expect($notifications.get()[0]?.message).toBe(
        'Settled 1 chat in Website. 1 still running or waiting for you. Website stays in the list until then.'
      )
    )
    expect(folders()).toEqual(['Website'])
  })

  it('the check on a project row settles it without opening the folder, and Undo brings it back', async () => {
    setProjects(website, { createdAt: 2, id: 'empty', name: 'Empty' })
    mount()
    const row = agents().getByRole('button', { name: /^Website/ })
    expect(row.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(agents().getByRole('button', { name: 'Settle project: Website' }))
    expect(row.getAttribute('aria-expanded')).toBe('false')
    await waitFor(() => expect(folders()).toEqual(['Empty']))
    expect(settledOnServer).toEqual(new Set(['one', 'two']))

    $notifications.get()[0].action?.onClick()
    await waitFor(() => expect(folders()).toEqual(['Website', 'Empty']))
  })

  it('the second click of a double click does not settle the project that moved up', async () => {
    setProjects(website, { createdAt: 2, id: 'empty', name: 'Empty' })
    mount()
    fireEvent.click(agents().getByRole('button', { name: 'Settle project: Empty' }), { detail: 2 })

    expect(folders()).toEqual(['Website', 'Empty'])
    expect($portalAgentProjects.get()[ownerKey].projects.some(project => project.settledAt)).toBe(false)
  })

  it('settling from the keyboard moves focus to the next project', async () => {
    setProjects(website, { createdAt: 2, id: 'empty', name: 'Empty' })
    mount()
    const settle = agents().getByRole('button', { name: 'Settle project: Website' })
    settle.focus()
    // jsdom infers this from the last event, and a synthetic click reads as the mouse.
    vi.spyOn(settle, 'matches').mockImplementation(selector => selector === ':focus-visible')
    fireEvent.click(settle)

    await waitFor(() => expect(folders()).toEqual(['Empty']))
    expect(settle.ownerDocument.activeElement).toBe(agents().getByRole('button', { name: /^Empty/ }))
  })

  it('a gateway that cannot settle offers no Settle on its chats or its projects', async () => {
    // A gateway older than settling lists no `settled_at` on its chats.
    $sessions.set(chats.map(({ settled_at: _unlisted, ...row }) => row))
    setProjects(website)
    mount()

    expect(folders()).toEqual(['Website'])
    expect(agents().queryByRole('button', { name: /^Settle/ })).toBeNull()

    fireEvent.contextMenu(agents().getByText('Website'))
    const items = (await screen.findAllByRole('menuitem')).map(item => item.textContent)
    expect(items.filter(label => label === 'Settle project')).toEqual([])
  })

  it('an empty project can be settled and reopened', async () => {
    setProjects({ ...website, id: 'bare' })
    mount()
    await settleWebsite()
    await waitFor(() => expect(folders()).toEqual([]))

    fireEvent.click(shelf().getByRole('button', { name: 'Reopen: Website' }))
    await waitFor(() => expect(folders()).toEqual(['Website']))
  })
})
