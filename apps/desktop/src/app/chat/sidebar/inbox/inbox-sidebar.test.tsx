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
import { clearNotifications } from '@/store/notifications'
import {
  $pendingPortalProjectForNewChat,
  $portalAgentProjects,
  armPortalProjectNewChat,
  clearPendingPortalProjectNewChat
} from '@/store/portal-projects'
import { $profiles } from '@/store/profile'
import { $gatewayState, $selectedStoredSessionId, $sessions, $sessionsLoading } from '@/store/session'
import { clearAllSessionStates, publishSessionState } from '@/store/session-states'
import { setPortalPreferred } from '@/store/shell-variant'
import { $archivedSessions } from '@/store/sidebar-archive'
import { deferred } from '@/test/deferred'
import { stubResizeObserver } from '@/test/jsdom'
import { makeSessionInfo } from '@/test/session-info'
import type { SessionInfo } from '@/types/hermes'

import { InboxSidebar } from './inbox-sidebar'

vi.mock('@/plugins/hermes-bots/i18n', async original =>
  (await import('@/test/bots-screen-mocks')).botsI18nMock(original)
)

const { document, hermesDesktop } = window
const noop = () => {}
const onResumeSession = vi.fn()
const patched = vi.fn<(id: string, settled: unknown) => void>()
let shelf: SessionInfo[] = []
let archive: SessionInfo[] = []
let hits: object[] = []
let refusal: null | string = null
let revision = 0

const chat = (id: string, title: string, last_active: number, extra: Partial<SessionInfo> = {}) =>
  makeSessionInfo({
    id,
    last_active,
    last_message_id: 1,
    message_count: 1,
    profile: 'default',
    project_id: null,
    settle_revision: 0,
    settled_at: null,
    started_at: 50,
    title,
    ...extra
  })

async function api({ body, method, path }: { body?: { settled?: boolean }; method?: string; path: string }) {
  const url = new URL(path, 'http://gateway')
  const id = url.pathname.split('/')[3] ?? ''

  if (method === 'PATCH') {
    patched(id, body?.settled)

    if (refusal) {
      throw new Error(refusal)
    }

    revision += 1
    const marks = { settle_revision: revision, settled_at: body?.settled ? 1000 + revision : null }
    const row = [...$sessions.get(), ...shelf].find(item => item.id === id)!
    shelf = [...shelf.filter(item => item.id !== id), ...(body?.settled ? [{ ...row, ...marks }] : [])]

    return { ...marks, settled_changed: true }
  }

  if (url.pathname === '/api/sessions/search') {
    return { results: hits }
  }

  if (url.searchParams.get('settled') === 'only') {
    return { sessions: shelf, total: shelf.length }
  }

  if (url.searchParams.get('archived') === 'only') {
    return { sessions: archive, total: archive.length }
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

beforeEach(() => {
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
  $sidebarStatusFilter.set([])
  $archivedSessions.set([])
  // Another gateway: nothing settled in one test is known in the next.
  $connectionsRegistry.set({ connections: [], primaryId: 'x' } as never)
  $connectionsRegistry.set(null)
  shelf = []
  archive = []
  hits = []
  refusal = null
  patched.mockClear()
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

it('settles a chat from its row, and Undo brings it back', async () => {
  mount()
  press('Settle: Plan the trip')

  await waitFor(() => expect(drawer()).not.toBeNull())
  expect(within(drawer()!).getByText('Plan the trip')).toBeTruthy()

  press('Undo')
  await waitFor(() => expect(drawer()).toBeNull())
  expect(row('Plan the trip')).toBeTruthy()
  expect(patched.mock.calls).toEqual([
    ['trip', true],
    ['trip', false]
  ])
})

it('settles one chat on a double-click, whose second click can fall on the next one', async () => {
  mount()
  const settle = (title: string) => screen.getByRole('button', { name: `Settle: ${title}` })
  fireEvent.click(settle('Plan the trip'), { detail: 1 })
  fireEvent.click(settle('Fix the header'), { detail: 2 })

  await waitFor(() => expect(drawer()).not.toBeNull())
  expect(patched.mock.calls).toEqual([['trip', true]])
})

it('keeps a chat where it is, and offers no Undo, when the gateway refuses', async () => {
  refusal = '409: {"detail":"session_busy"}'
  mount()
  press('Settle: Plan the trip')

  expect(await screen.findByText(/still running or waiting/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
  expect(drawer()).toBeNull()
})

it('lists settled chats by when they were settled, the last one first', async () => {
  shelf = [
    chat('old', 'Settled first', 900, { settle_revision: 1, settled_at: 10 }),
    chat('new', 'Settled last', 1, { settle_revision: 1, settled_at: 20 })
  ]
  mount()

  await waitFor(() => expect(drawer()).not.toBeNull())
  expect([...drawer()!.querySelectorAll('.portal-session-title')].map(title => title.textContent)).toEqual([
    'Settled last',
    'Settled first'
  ])
})

it('brings a settled chat back to Working as soon as it runs', async () => {
  shelf = [chat('old', 'Settled chat', 900, { settle_revision: 1, settled_at: 10 })]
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

  press('Select chats')
  fireEvent.click(row('Fix the header'))
  fireEvent.click(row('Write the notes'))
  expect(onResumeSession).not.toHaveBeenCalled()
  expect(screen.getByRole('toolbar', { name: '2 selected' })).toBeTruthy()

  press('Settle')
  await waitFor(() => expect(drawer()).not.toBeNull())
  expect(patched.mock.calls.map(([id]) => id).sort()).toEqual(['header', 'notes'])
  expect(screen.queryByRole('toolbar')).toBeNull()
  expect(within(drawer()!).getAllByRole('button', { name: /^Reopen: / })).toHaveLength(2)
})

it('takes a range with Shift, and lets the picks go with Escape or as a chat is opened', () => {
  mount()
  fireEvent.click(row('Plan the trip'), { metaKey: true })
  fireEvent.click(row('Write the notes'), { shiftKey: true })
  expect(screen.getByRole('toolbar', { name: '3 selected' })).toBeTruthy()

  fireEvent.keyDown(row('Write the notes'), { key: 'Escape' })
  expect(screen.queryByRole('toolbar')).toBeNull()

  press('Select chats')
  fireEvent.click(row('Plan the trip'))
  press('Clear selection')
  fireEvent.click(row('Plan the trip'))
  expect(onResumeSession).toHaveBeenCalledOnce()
})

it('drops a picked chat that starts running', () => {
  mount()
  press('Select chats')
  fireEvent.click(row('Plan the trip'))
  fireEvent.click(row('Fix the header'))

  act(() => {
    publishSessionState('run-1', { ...createClientSessionState('trip'), busy: true })
  })

  expect(screen.getByRole('toolbar', { name: '1 selected' })).toBeTruthy()
})

it('names a picked chat as it was when it was picked', async () => {
  const sent = vi.fn()
  window.hermesDesktop = {
    ...hermesDesktop,
    api: vi.fn(async request => {
      sent(request.body?.seen_message_id)

      return api(request)
    })
  } as never
  mount()
  press('Select chats')
  fireEvent.click(row('Plan the trip'))
  act(() => $sessions.set($sessions.get().map(item => (item.id === 'trip' ? { ...item, last_message_id: 9 } : item))))
  press('Settle')

  await waitFor(() => expect(patched).toHaveBeenCalled())
  expect(sent).toHaveBeenCalledWith(1)
})

it('finds a settled chat in a search and says that it is settled', async () => {
  shelf = [chat('old', 'Settled chat', 900, { settle_revision: 1, settled_at: 10 })]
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
    chat('filed', 'Settled and archived', 10, { archived: true, settle_revision: 1, settled_at: 10 })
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
  await waitFor(() => expect(patched).toHaveBeenCalledTimes(4))
  expect(patched.mock.calls.map(([id]) => id).sort()).toEqual(['b1', 'b2', 'header', 'notes'])
})

it('lets go of a picked chat that a filter takes out of the list, one just reopened too', async () => {
  shelf = [chat('old', 'Settled chat', 900, { settle_revision: 1, settled_at: 10 })]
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
  await waitFor(() => expect(patched.mock.calls.at(-1)).toEqual(['read', true]))
  expect(patched).toHaveBeenCalledTimes(2)
})

const search = (value: string) => {
  act(() => void window.dispatchEvent(new Event(SESSION_SEARCH_FOCUS_EVENT)))
  fireEvent.change(screen.getByRole('textbox'), { target: { value } })
}

/** A hit on a chat that no list here has loaded. */
const hit = (id: string, title: string, extra: object = {}) => ({
  last_active: 5,
  last_message_id: 7,
  model: null,
  profile: 'default',
  project_id: null,
  role: null,
  session_id: id,
  session_started: 1,
  settle_revision: 0,
  settled_at: null,
  snippet: 'quokka',
  source: 'desktop',
  title,
  ...extra
})

it('reopens a settled chat that only a search has found', async () => {
  hits = [hit('far', 'Old quokka notes', { settle_revision: 1, settled_at: 10 })]
  mount()
  search('quokka')

  const reopen = await screen.findByRole('button', { name: 'Reopen: Old quokka notes' })
  expect(within(reopen.closest<HTMLElement>('.portal-session-item')!).getByText('Settled')).toBeTruthy()
  fireEvent.click(reopen)
  await waitFor(() => expect(patched).toHaveBeenCalledWith('far', false))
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

/** Holds back the answer to each write of a chat; its release takes what the gateway answers, or what went wrong. */
const holdAnswers = (...ids: string[]) => {
  const held = new Map(ids.map(id => [id, deferred<null | string>()]))
  window.hermesDesktop = {
    ...hermesDesktop,
    api: vi.fn(async request => {
      const answer = await api(request)
      const id = new URL(request.path, 'http://gateway').pathname.split('/')[3]
      const trouble = request.method === 'PATCH' ? await held.get(id)?.promise : null

      if (trouble) {
        throw new Error(trouble)
      }

      return answer
    })
  } as never

  return (id: string, trouble: null | string = null) => act(async () => held.get(id)!.resolve(trouble))
}

it('offers the Undo of the chat settled last, when an earlier one is answered after it', async () => {
  const release = holdAnswers('trip')
  mount()
  press('Settle: Plan the trip')
  await waitFor(() => expect(patched).toHaveBeenCalledWith('trip', true))
  press('Settle: Fix the header')
  await screen.findByText('Settled “Fix the header”.')

  await release('trip')
  await waitFor(() => expect(within(drawer()!).getByText('Plan the trip')).toBeTruthy())
  press('Undo')
  await waitFor(() => expect(patched.mock.calls.at(-1)).toEqual(['header', false]))
})

it('says what went wrong with an earlier settle beside the Undo of the last one', async () => {
  const release = holdAnswers('trip')
  mount()
  press('Settle: Plan the trip')
  await waitFor(() => expect(patched).toHaveBeenCalledWith('trip', true))
  press('Settle: Fix the header')
  await screen.findByText('Settled “Fix the header”.')

  await release('trip', '409: {"detail":"session_busy"}')
  expect(await screen.findByText(/still running or waiting/)).toBeTruthy()
  press('Undo')
  await waitFor(() => expect(patched.mock.calls.at(-1)).toEqual(['header', false]))
})

it('keeps the Undo of a chat settled while an earlier Undo was under way', async () => {
  mount()
  press('Settle: Plan the trip')
  await screen.findByText('Settled “Plan the trip”.')
  const release = holdAnswers('trip')
  press('Undo')
  await waitFor(() => expect(patched.mock.calls.at(-1)).toEqual(['trip', false]))
  // The notice has left the screen, its way out included.
  await waitFor(() => expect(screen.queryByRole('button', { hidden: true, name: 'Undo' })).toBeNull())
  press('Settle: Fix the header')
  await screen.findByText('Settled “Fix the header”.')

  await release('trip', '409: {"detail":"session_busy"}')
  expect(await screen.findByText(/still running or waiting/)).toBeTruthy()
  press('Undo')
  await waitFor(() => expect(patched.mock.calls.at(-1)).toEqual(['header', false]))
})
