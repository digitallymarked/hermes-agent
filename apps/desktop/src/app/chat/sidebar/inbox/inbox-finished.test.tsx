/** Finished: the chats whose turn has ended, for as long as the user has not read them. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { rehydrateLiveSessionStatuses } from '@/app/contrib/hooks/use-background-sync'
import { openSession } from '@/app/open-session'
import { StableNavigateProvider } from '@/app/stable-navigate'
import { SidebarProvider } from '@/components/ui/sidebar'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import { createClientSessionState } from '@/lib/chat-runtime'
import { setSidebarAgentHidden } from '@/store/agent-sidebar-preferences'
import { $inboxProject, $inboxSidebarChoice, setInboxSidebar } from '@/store/chat-inbox'
import { $inboxOutcomes, type InboxOutcomeKind, noteTurnEnded, watchInboxOutcomes } from '@/store/inbox-outcomes'
import { $pinnedSessionIds, setSidebarOrdering, setSidebarShowArchived } from '@/store/layout'
import { $notifications, clearNotifications } from '@/store/notifications'
import { $portalAgentProjects } from '@/store/portal-projects'
import { $profiles } from '@/store/profile'
import {
  $gatewayState,
  $sessions,
  $sessionsLoading,
  $unreadFinishedSessionIds,
  setSelectedStoredSessionId
} from '@/store/session'
import { $settledSessions, $settledShelfOpen } from '@/store/session-settled'
import { clearAllSessionStates, publishSessionState } from '@/store/session-states'
import { $unreadFinishedMarkers } from '@/store/session-unread'
import { $unreadWriteGuard } from '@/store/session-unread-remote'
import { $archivedSessions } from '@/store/sidebar-archive'
import { makeSessionInfo } from '@/test/session-info'
import { showSelectedChat } from '@/test/shown-chat'

import { clearInboxSelection, runInboxShortcut } from './inbox-selection'
import { InboxSidebar } from './inbox-sidebar'

vi.mock('@/plugins/hermes-bots/i18n', async original =>
  (await import('@/test/bots-screen-mocks')).botsI18nMock(original)
)

const { document } = window
const noop = () => {}
const settled = vi.fn<(id: string, value: unknown) => void>()
const renamed = vi.fn<(id: string, title: string) => void>()

const chat = (id: string, title: string, last_active: number, extra = {}) =>
  makeSessionInfo({
    id,
    last_active,
    message_count: 1,
    profile: 'default',
    settled_at: null,
    started_at: 50,
    title,
    ...extra
  })
const chats = [
  chat('f-trip', 'Plan the trip', 600),
  chat('f-header', 'Fix the header', 500),
  chat('f-notes', 'Write the notes', 400),
  chat('f-engines', 'Compare engines', 300, { profile: 'scout' }),
  chat('f-invoice', 'Send the invoice', 200)
]

/** What the backend waits for before it answers a write. */
let saving: () => Promise<unknown>
let writes = 0

async function api(request: { body?: { settled?: boolean; title?: string }; method?: string; path: string }) {
  const { body, method, path } = request
  const id = path.split(/[/?]/)[3] ?? ''

  if (method === 'PATCH') {
    await saving()

    if (body?.settled !== undefined) {
      settled(id, body.settled)
    }

    if (body?.title !== undefined) {
      renamed(id, body.title)
    }

    writes += 1

    const settled_at = body?.settled ? Date.now() / 1000 : null

    return { settle_revision: writes, settled_at, settled_changed: true, unpinned: false }
  }

  return { exists: true, runtime_generation: 0, runtime_revision: 0, session_id: id, sessions: [], total: 0 }
}

/** The app's own way from a click to the chat. The route brings it on screen a few frames later: `arrive`. */
const onResumeSession = vi.fn((id: string) => openSession(id, noop, 'sidebar'))
const arrive = (id: null | string) => act(() => setSelectedStoredSessionId(id))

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
/** Every section that holds a chat, as the screen has them, with its chats. The one without a name is the list. */
const sections = () =>
  Object.fromEntries(
    [...document.querySelectorAll('.portal-inbox section, [data-slot="inbox-list"]')]
      .map(section => [section.getAttribute('aria-label') ?? 'Threads', titlesIn(section)] as const)
      .filter(([, titles]) => titles.length > 0)
  )
const names = () => Object.keys(sections())
const rowOf = (title: string) => screen.getByText(title).closest<HTMLElement>('.portal-session-item')!
const openButton = (title: string) => rowOf(title).querySelector<HTMLElement>('.portal-session-open')!
const labelOf = (title: string) => rowOf(title).querySelector('[data-outcome]')?.textContent

const run = (id: string, state: object) =>
  act(() => publishSessionState(`rt-${id}`, { ...createClientSessionState(id), ...state }))

/** A turn of this chat starts and ends. */
const finish = (id: string, kind: InboxOutcomeKind = 'finished') => {
  run(id, { busy: true })
  run(id, { busy: false })
  act(() => noteTurnEnded({ kind, runtimeId: `rt-${id}`, storedSessionId: id }))
}

const chooseInMenu = async (title: string, name: string) => {
  fireEvent.contextMenu(openButton(title))
  fireEvent.click(await screen.findByRole('menuitem', { name }))
}

/** Opens a chat's ⋯ menu with the keyboard. */
const openMore = (title: string) => {
  const more = within(rowOf(title)).getByRole('button', { name: `Session actions: ${title}` })
  act(() => more.focus())
  fireEvent.keyDown(more, { key: 'Enter' })
}

let stop: () => void
let leave: () => void

beforeEach(() => {
  setInboxSidebar(true)
  Object.defineProperty(window, 'hermesDesktop', { configurable: true, value: { api } })
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  saving = async () => {}
  settled.mockClear()
  renamed.mockClear()
  onResumeSession.mockClear()
  clearNotifications()
  clearAllSessionStates()
  $profiles.set([{ name: 'default', is_default: true }, { name: 'scout' }] as typeof $profiles.value)
  $gatewayState.set('idle')
  $unreadFinishedMarkers.set({})
  $sessions.set(chats)
  $sessionsLoading.set(false)
  $settledSessions.set([])
  $settledShelfOpen.set(false)
  $inboxProject.set(null)
  $portalAgentProjects.set({})
  $pinnedSessionIds.set([])
  $unreadFinishedSessionIds.set([])
  $unreadWriteGuard.set(new Map())
  $inboxOutcomes.set({})
  setSelectedStoredSessionId(null)
  setSidebarOrdering('updated')
  leave = showSelectedChat()
  stop = watchInboxOutcomes()
})

afterEach(() => {
  cleanup()
  stop()
  leave()
  clearInboxSelection()
  setSidebarShowArchived(false)
  setSidebarAgentHidden({ connectionId: 'local', profile: 'scout' }, false)
  $inboxSidebarChoice.set(null)
  vi.useRealTimers()
  vi.restoreAllMocks()
  Reflect.deleteProperty(window, 'hermesDesktop')
})

it('Finished stands between what needs the user and the other chats, the latest first, each chat with how it ended', () => {
  $pinnedSessionIds.set(['f-invoice'])
  $settledSessions.set([{ ...chat('f-old', 'Old fix', 60), settled_at: 900 }])
  $settledShelfOpen.set(true)
  $sessions.set([...chats, chat('f-asks', 'Pick a font', 100), chat('f-runs', 'Build the page', 90)])
  mount()
  expect(names()).toEqual(['Pinned', 'Threads', 'Settled'])

  run('f-asks', { needsInput: true })
  run('f-runs', { busy: true })
  finish('f-notes', 'failed')
  finish('f-header')
  finish('f-invoice')

  expect(Object.entries(sections())).toEqual([
    ['Pinned', ['Send the invoice']],
    ['Needs input', ['Pick a font']],
    ['Finished', ['Fix the header', 'Write the notes']],
    ['Threads', ['Plan the trip', 'Compare engines']],
    ['Working', ['Build the page']],
    ['Settled', ['Old fix']]
  ])
  expect(['Send the invoice', 'Fix the header', 'Write the notes'].map(labelOf)).toEqual([
    'Finished',
    'Finished',
    'Failed'
  ])
})

it('holds the unread chats whose last turn the gateway says is over, though none of them ran here', () => {
  const unread = ['f-trip', 'f-notes', 'f-invoice']
  $sessions.set(chats.map(row => ({ ...row, unread: unread.includes(row.id) })))
  mount()
  expect(names()).toEqual(['Threads'])

  // It says so of the one that was read too, and of the invoice nothing.
  const ended = (id: string, turn_outcome: 'completed' | 'failed') => ({
    id,
    session_key: id,
    status: 'idle' as const,
    turn: 3,
    turn_outcome
  })
  act(() =>
    rehydrateLiveSessionStatuses({
      sessions: [ended('f-trip', 'completed'), ended('f-header', 'completed'), ended('f-notes', 'failed')]
    })
  )
  expect(sections()).toEqual({
    Finished: ['Plan the trip', 'Write the notes'],
    Threads: ['Fix the header', 'Compare engines', 'Send the invoice']
  })
  expect(['Plan the trip', 'Write the notes'].map(labelOf)).toEqual(['Finished', 'Failed'])
})

it('opening a finished chat moves nothing, before and after it comes on screen; going on to another takes it to its place', () => {
  mount()
  finish('f-notes', 'failed')
  finish('f-engines')
  const before = sections()
  expect(before.Finished).toEqual(['Write the notes', 'Compare engines'])
  expect($unreadFinishedSessionIds.get()).toContain('f-notes')

  fireEvent.click(openButton('Write the notes'))
  expect(onResumeSession).toHaveBeenCalledTimes(1)
  expect(sections()).toEqual(before)
  arrive('f-notes')
  expect(sections()).toEqual(before)
  expect(rowOf('Write the notes').querySelector('[aria-current="page"]')).toBeTruthy()
  expect(labelOf('Write the notes')).toBe('Failed')

  fireEvent.click(openButton('Compare engines'))
  expect(sections()).toEqual(before)
  arrive('f-engines')
  expect(sections()).toEqual({
    Finished: ['Compare engines'],
    Threads: ['Plan the trip', 'Fix the header', 'Write the notes', 'Send the invoice']
  })
  expect(labelOf('Write the notes')).toBeUndefined()

  // New chat: nothing is open.
  arrive(null)
  expect(names()).toEqual(['Threads'])
  expect(sections().Threads).toHaveLength(5)
})

/** The turn of the open chat ends while nobody looks at the window. */
function finishOpenChat() {
  arrive('f-trip')
  vi.mocked(document.hasFocus).mockReturnValue(false)
  finish('f-trip')
  vi.mocked(document.hasFocus).mockReturnValue(true)
}

it('Mark as read takes a chat to its place at once, but not the one that is open', async () => {
  finishOpenChat()
  $sessions.set(chats.map(row => ({ ...row, unread: true })))
  mount()
  finish('f-notes')
  expect(sections().Finished).toEqual(['Plan the trip', 'Write the notes'])

  await chooseInMenu('Write the notes', 'Mark as read')
  await waitFor(() => expect(sections().Finished).toEqual(['Plan the trip']))
  await chooseInMenu('Plan the trip', 'Mark as read')
  await waitFor(() => expect(Object.values($inboxOutcomes.get()).map(({ read }) => read)).toEqual([true, true]))
  expect(sections().Finished).toEqual(['Plan the trip'])

  arrive('f-header')
  expect(names()).toEqual(['Threads'])
})

it('Mark as read is offered for the label alone, and saves nothing where the gateway does not have the chat unread', async () => {
  // It was the open one, which gets no unread mark, and it was left before anyone looked.
  finishOpenChat()
  mount()
  arrive('f-header')
  expect(sections().Finished).toEqual(['Plan the trip'])
  saving = () => Promise.reject(new Error('400'))

  await chooseInMenu('Plan the trip', 'Mark as read')
  await waitFor(() => expect(names()).toEqual(['Threads']))
  expect($notifications.get()).toEqual([])
})

it.each([
  {
    marks: 'the list alone',
    turn: () => act(() => noteTurnEnded({ kind: 'failed', runtimeId: 'rt', storedSessionId: 'f-notes' }))
  },
  { marks: 'the list and this window', turn: () => finish('f-notes', 'failed') }
])('a refused Mark as read puts the chat back with its label, where $marks had it unread', async ({ turn }) => {
  $sessions.set(chats.map(row => ({ ...row, unread: true })))
  mount()
  turn()
  let refuse = (_: Error) => {}
  saving = () => new Promise((_, reject) => (refuse = reject))

  await chooseInMenu('Write the notes', 'Mark as read')
  await waitFor(() => expect(names()).toEqual(['Threads']))

  await act(async () => refuse(new Error('offline')))
  await waitFor(() => expect(sections().Finished).toEqual(['Write the notes']))
  expect(labelOf('Write the notes')).toBe('Failed')
  expect($notifications.get().map(({ kind }) => kind)).toEqual(['error'])
})

it('Mark as unread puts a chat that was read back in Finished with its label at once, and out again if that is refused', async () => {
  mount()
  finish('f-notes', 'failed')
  arrive('f-notes')
  arrive(null)
  expect(names()).toEqual(['Threads'])
  let refuse = (_: Error) => {}
  saving = () => new Promise((_, reject) => (refuse = reject))

  await chooseInMenu('Write the notes', 'Mark as unread')
  await waitFor(() => expect(sections().Finished).toEqual(['Write the notes']))
  expect(labelOf('Write the notes')).toBe('Failed')
  await act(async () => refuse(new Error('offline')))
  await waitFor(() => expect(names()).toEqual(['Threads']))

  saving = async () => {}
  await chooseInMenu('Write the notes', 'Mark as unread')
  // Nobody ever told of a turn of this one.
  await chooseInMenu('Plan the trip', 'Mark as unread')
  await waitFor(() => expect($unreadWriteGuard.get().get('f-trip')?.pending).toBe(false))
  expect(sections().Finished).toEqual(['Write the notes'])
})

it('another turn in the open chat takes it from Finished to Working at once, and back among the others once it has ended in view', () => {
  finish('f-notes', 'failed')
  arrive('f-notes')
  mount()
  expect(sections().Finished).toEqual(['Write the notes'])

  run('f-notes', { busy: true })
  expect(names()).toEqual(['Threads', 'Working'])
  expect(sections().Working).toEqual(['Write the notes'])

  run('f-notes', { busy: false })
  act(() => noteTurnEnded({ kind: 'finished', runtimeId: 'rt-f-notes', storedSessionId: 'f-notes' }))
  expect(names()).toEqual(['Threads'])
  expect(labelOf('Write the notes')).toBeUndefined()
})

it('settled while it is open, a finished chat comes back by Undo to where it was, and settled unread it is still unread', async () => {
  finish('f-notes')
  finish('f-header')
  arrive('f-notes')
  mount()
  const before = sections()
  expect(before.Finished).toEqual(['Fix the header', 'Write the notes'])

  for (const title of ['Write the notes', 'Fix the header']) {
    fireEvent.click(screen.getByRole('button', { name: `Settle: ${title}` }))
    await waitFor(() => expect($notifications.get()).toHaveLength(1))
    expect(sections().Finished).not.toContain(title)

    act(() => $notifications.get()[0].action!.onClick())
    await waitFor(() => expect(sections()).toEqual(before))
  }
})

it('has no Finished in a search and in Archived, and leaves out a hidden agent as the list does', async () => {
  $archivedSessions.set([chat('f-gone', 'Old header', 80, { archived: true })])
  mount()
  finish('f-header')
  finish('f-gone')
  finish('f-engines')
  expect(sections().Finished).toEqual(['Fix the header', 'Compare engines'])

  act(() => setSidebarAgentHidden({ connectionId: 'local', profile: 'scout' }, true))
  expect(sections().Finished).toEqual(['Fix the header'])
  expect(sections().Threads).not.toContain('Compare engines')

  fireEvent.click(screen.getByRole('button', { name: /search/i }))
  fireEvent.change(screen.getByLabelText(/search/i, { selector: 'input' }), { target: { value: 'header' } })
  await waitFor(() => expect(names()).toEqual(['Threads']))
  expect(sections().Threads).toContain('Fix the header')
  expect(labelOf('Fix the header')).toBe('Finished')

  fireEvent.change(screen.getByLabelText(/search/i, { selector: 'input' }), { target: { value: '' } })
  act(() => setSidebarShowArchived(true))
  expect(sections()).toEqual({ Threads: ['Old header'] })
  expect(labelOf('Old header')).toBe('Finished')
})

// ── One order for the hand and the keyboard ─────────────────────────────────────────────────────

const picked = () => titlesIn(document).filter(title => rowOf(title!).hasAttribute('data-selected'))
const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key })
/** The chat whose own button has the focus. */
const focusedTitle = () =>
  document.activeElement?.closest('.portal-session-open')?.querySelector('[data-slot="session-title"]')?.textContent

it('a range, the arrow keys, Home and End go through Finished in the order of the screen', () => {
  mount()
  finish('f-notes')
  finish('f-invoice')
  expect(Object.values(sections()).flat()).toEqual([
    'Write the notes',
    'Send the invoice',
    'Plan the trip',
    'Fix the header',
    'Compare engines'
  ])

  fireEvent.click(openButton('Send the invoice'), { metaKey: true })
  fireEvent.click(openButton('Fix the header'), { shiftKey: true })
  expect(picked()).toEqual(['Send the invoice', 'Plan the trip', 'Fix the header'])
  act(() => clearInboxSelection())

  act(() => openButton('Send the invoice').focus())
  press('ArrowDown')
  expect(focusedTitle()).toBe('Plan the trip')
  press('ArrowUp')
  press('ArrowUp')
  expect(focusedTitle()).toBe('Write the notes')
  // The last stop of all is the drawer under the chats.
  press('End')
  expect(document.activeElement?.textContent).toContain('Agents')
  press('ArrowUp')
  expect(focusedTitle()).toBe('Compare engines')
  press('Home')
  expect(focusedTitle()).toBe('Write the notes')
})

/** jsdom never reports :focus-visible, so say that it is the keyboard's focus. */
const focusIsVisible = () => {
  const { matches } = window.Element.prototype

  vi.spyOn(window.Element.prototype, 'matches').mockImplementation(function (this: Element, selector) {
    return selector === ':focus-visible' ? this === document.activeElement : matches.call(this, selector)
  })
}

it.each([
  { by: 'the keyboard', kept: 'Fix the header', use: () => fireEvent.keyDown(document.body, { key: 'Tab' }) },
  {
    by: 'a pointer',
    kept: undefined,
    use: () => {
      fireEvent.pointerDown(openButton('Fix the header'))
      // The press is also a drag's, which has Escape until it is over.
      fireEvent.pointerUp(openButton('Fix the header'))
    }
  }
])('a chat that $by put the focus on goes from section to section with it: $kept', ({ kept, use }) => {
  focusIsVisible()
  mount()
  use()
  act(() => openButton('Fix the header').focus())
  // The user goes to another app: the window has no focus, its chat keeps the one it had.
  fireEvent.blur(openButton('Fix the header'))

  const moves = [
    { section: 'Needs input', turn: () => run('f-header', { needsInput: true }) },
    { section: 'Working', turn: () => run('f-header', { busy: true, needsInput: false }) },
    { section: 'Finished', turn: () => finish('f-header') },
    { section: 'Threads', turn: () => act(() => $inboxOutcomes.set({})) }
  ]

  for (const { section, turn } of moves) {
    turn()
    expect(sections()[section]).toContain('Fix the header')
    expect(focusedTitle()).toBe(kept)
  }
})

const settleWays: Record<string, (title: string) => unknown> = {
  '✓': title => {
    const settle = screen.getByRole('button', { name: `Settle: ${title}` })
    act(() => settle.focus())
    fireEvent.click(settle, { detail: 0 })
  },
  'the menu': async title => {
    openMore(title)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Settle' }))
  },
  'the shortcut': title => {
    act(() => openButton(title).focus())
    act(() => void expect(runInboxShortcut('settle')).toBe(true))
  },
  'the strip': title => {
    fireEvent.click(openButton(title), { metaKey: true })
    const settle = within(screen.getByRole('toolbar')).getByRole('button', { name: 'Settle' })
    act(() => settle.focus())
    fireEvent.click(settle, { detail: 0 })
  }
}

it.each(Object.keys(settleWays))(
  'the last chat of all settled from the keyboard by %s leaves the focus on the list, not on the page',
  async way => {
    focusIsVisible()
    fireEvent.keyDown(document.body, { key: 'Tab' })
    $sessions.set([chat('f-only', 'The only chat', 100)])
    mount()

    await settleWays[way]('The only chat')
    await waitFor(() => expect(names()).toEqual([]))
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector('.portal-inbox-scroll')))
  }
)

it.each(Object.keys(settleWays))(
  'the only finished chat settled from the keyboard by %s leaves the focus on the chat after it, in the section below',
  async way => {
    focusIsVisible()
    fireEvent.keyDown(document.body, { key: 'Tab' })
    // Where it goes is on screen as well.
    $settledShelfOpen.set(true)
    mount()
    finish('f-invoice')
    expect(sections().Finished).toEqual(['Send the invoice'])

    await settleWays[way]('Send the invoice')
    await waitFor(() => expect(names()).toEqual(['Threads', 'Settled']))
    await waitFor(() => expect(focusedTitle()).toBe('Plan the trip'))
    expect(settled.mock.calls).toEqual([['f-invoice', true]])

    // And from then on it is that one's.
    run('f-trip', { needsInput: true })
    expect(names()).toEqual(['Needs input', 'Threads', 'Settled'])
    expect(focusedTitle()).toBe('Plan the trip')
  }
)

it.each([
  {
    event: 'Select is chosen next',
    happens: async () => {
      openMore('Plan the trip')
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Select' }))
    }
  },
  { event: 'the turn that it was refused for is heard of', happens: () => run('f-trip', { busy: true }) }
])('a refused Settle does not take the focus off its chat when $event', async ({ happens }) => {
  saving = () => Promise.reject(new Error('409: {"detail":"session_busy"}'))
  focusIsVisible()
  fireEvent.keyDown(document.body, { key: 'Tab' })
  mount()
  await settleWays['the menu']('Plan the trip')
  await waitFor(() => expect($notifications.get()).toHaveLength(1))

  await happens()
  await waitFor(() => expect(focusedTitle()).toBe('Plan the trip'))
})

it('a chat marked read from its menu by the keyboard takes the focus along to its new place', async () => {
  $sessions.set(chats.map(row => ({ ...row, unread: true })))
  mount()
  finish('f-invoice')
  openMore('Send the invoice')
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Mark as read' }))

  await waitFor(() => expect(names()).toEqual(['Threads']))
  await waitFor(() => expect(focusedTitle()).toBe('Send the invoice'))
})

// ── What a chat's row has open while the chat goes to another section ───────────────────────────

const askForName = async (title: string) => {
  await chooseInMenu(title, 'Rename…')
  const field = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Rename session' })
  await waitFor(() => expect(document.activeElement).toBe(field))

  return field
}

it('a chat goes to its section while it is being renamed, and the question stays, with what was typed and the focus', async () => {
  mount()
  const field = await askForName('Write the notes')
  fireEvent.change(field, { target: { value: 'Team' } })

  finish('f-notes')
  // The end of a chat's first turn is also when it is given a name.
  act(() => $sessions.set(chats.map(row => (row.id === 'f-notes' ? { ...row, title: 'Notes' } : row))))
  expect(sections().Finished).toEqual(['Notes'])
  expect([field.isConnected, field.value]).toEqual([true, 'Team'])
  expect(document.activeElement).toBe(field)

  fireEvent.change(field, { target: { value: 'Team notes' } })
  fireEvent.keyDown(field, { key: 'Enter' })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(renamed.mock.calls).toEqual([['f-notes', 'Team notes']])
  expect(sections().Finished).toEqual(['Team notes'])
})

it('a name that is still being saved does not close the question asked about the next chat', async () => {
  let save = () => {}
  saving = () => new Promise<void>(resolve => (save = resolve))
  mount()
  const first = await askForName('Write the notes')
  fireEvent.change(first, { target: { value: 'Team notes' } })
  fireEvent.keyDown(first, { key: 'Enter' })
  fireEvent.keyDown(document.body, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

  const field = await askForName('Fix the header')
  fireEvent.change(field, { target: { value: 'Head' } })
  await act(async () => save())
  expect(renamed.mock.calls).toEqual([['f-notes', 'Team notes']])
  expect([field.isConnected, field.disabled, field.value]).toEqual([true, false, 'Head'])
})

const menus = () => screen.queryAllByRole('menu', { hidden: true })

it.each([
  { from: 'its ⋯', has: 'its actions' },
  { from: 'its ⋯', has: 'Appearance' },
  { from: 'a right click', has: 'its actions' },
  { from: 'a right click', has: 'Move to project' }
])(
  'a menu opened from $from, showing $has, stays when the turn of its chat ends, which goes on with the focus once it is closed',
  async ({ from, has }) => {
    focusIsVisible()
    fireEvent.keyDown(document.body, { key: 'Tab' })
    run('f-notes', { busy: true })
    mount()
    expect(sections().Working).toEqual(['Write the notes'])

    if (from === 'its ⋯') {
      openMore('Write the notes')
    } else {
      act(() => openButton('Write the notes').focus())
      fireEvent.contextMenu(openButton('Write the notes'))
    }

    const item = await screen.findByRole('menuitem', { name: has === 'its actions' ? 'Pin' : has })

    if (has === 'its actions') {
      act(() => item.focus())
    } else {
      fireEvent.click(item)
      await waitFor(() => expect(menus()).toHaveLength(2))
    }

    const [open, held] = [menus(), document.activeElement!]
    expect(open.some(menu => menu.contains(held))).toBe(true)
    finish('f-notes')
    expect(labelOf('Write the notes')).toBe('Finished')
    expect(menus()).toEqual(open)
    expect(document.activeElement).toBe(held)

    fireEvent.keyDown(held, { key: 'Escape' })
    await waitFor(() => expect(sections()).toMatchObject({ Finished: ['Write the notes'] }))
    expect(names()).not.toContain('Working')
    expect(menus()).toEqual([])
    await waitFor(() => expect(focusedTitle()).toBe('Write the notes'))
  }
)

it('such a menu offers what the chat can do now, and does it to that chat', async () => {
  run('f-notes', { busy: true })
  mount()
  openMore('Write the notes')
  expect((await screen.findByRole('menuitem', { name: /^Settle/ })).getAttribute('aria-disabled')).toBe('true')

  finish('f-notes')
  fireEvent.click(screen.getByRole('menuitem', { name: 'Settle' }))
  await waitFor(() => expect(names()).toEqual(['Threads']))
  expect(settled.mock.calls).toEqual([['f-notes', true]])
  await waitFor(() => expect(focusedTitle()).toBe('Send the invoice'))
})

/** A chat's ⋯ menu, opened with the keyboard and with the focus in it. */
async function lookThroughMenu(title: string) {
  focusIsVisible()
  fireEvent.keyDown(document.body, { key: 'Tab' })
  openMore(title)
  const item = await screen.findByRole('menuitem', { name: 'Pin' })
  act(() => item.focus())

  return item
}

it('such a menu stays as well when the next turn of its chat begins, and is counted in its row', async () => {
  const count = (runtime_generation: number) =>
    act(() => $sessions.set(chats.map(row => ({ ...row, runtime_generation, unread: true }))))
  count(3)
  mount()
  const told = { id: 'f-notes', session_key: 'f-notes', status: 'idle' as const, turn: 3 }
  act(() => rehydrateLiveSessionStatuses({ sessions: [{ ...told, turn_outcome: 'completed' }] }))
  const item = await lookThroughMenu('Write the notes')

  run('f-notes', { busy: true })
  count(4)
  expect(document.activeElement).toBe(item)
  expect(sections().Finished).toEqual(['Write the notes'])

  fireEvent.keyDown(item, { key: 'Escape' })
  await waitFor(() => expect(sections().Working).toEqual(['Write the notes']))
  await waitFor(() => expect(focusedTitle()).toBe('Write the notes'))
})

it.each([
  {
    away: () => act(() => $pinnedSessionIds.set(['f-notes'])),
    kept: () => openButton('Write the notes'),
    what: 'was pinned, on its row there'
  },
  {
    away: () => act(() => $settledSessions.set([{ ...chats[2], settled_at: 900 }])),
    kept: () => document.querySelector('.portal-inbox-scroll'),
    what: 'was settled, on the list'
  },
  {
    away: () => act(() => $sessions.set(chats.filter(row => row.id !== 'f-notes'))),
    kept: () => document.querySelector('.portal-inbox-scroll'),
    what: 'was deleted, on the list'
  }
])('a menu that has to go with its row leaves the focus where the chat $what', async ({ away, kept }) => {
  mount()
  await lookThroughMenu('Write the notes')
  away()
  expect(menus()).toEqual([])
  await waitFor(() => expect(document.activeElement).toBe(kept()))
})

it('a chat that left the list with its menu open is where it belongs when it is back', async () => {
  run('f-notes', { busy: true })
  mount()
  openMore('Write the notes')
  await screen.findByRole('menu')
  act(() => $sessions.set(chats.filter(row => row.id !== 'f-notes')))
  expect(menus()).toEqual([])

  finish('f-notes')
  act(() => $sessions.set(chats))
  expect(sections().Finished).toEqual(['Write the notes'])
})
