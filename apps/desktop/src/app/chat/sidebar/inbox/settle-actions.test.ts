// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const gateway = vi.hoisted(() => ({ request: vi.fn() }))

vi.mock('@/store/gateway', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requestGatewayForAgent: gateway.request
}))

import { setApiRequestConnection } from '@/api/client'
import { createClientSessionState } from '@/lib/chat-runtime'
import { agentSidebarKey } from '@/store/agent-sidebar-preferences'
import { $inboxSidebarChoice, setInboxSidebar } from '@/store/chat-inbox'
import { wipeSessionListsForGatewaySwitch } from '@/store/gateway-switch'
import { $notifications, clearNotifications } from '@/store/notifications'
import { $portalAgentProjects, type PortalProject } from '@/store/portal-projects'
import { $messagingSessions, $sessions } from '@/store/session'
import { $settledSessions, resetSettledSessions } from '@/store/session-settled'
import { clearAllSessionStates, publishSessionState } from '@/store/session-states'
import { makeSessionInfo } from '@/test/session-info'

import { reopenPicked, settleChat, settleProject, undoLastSettle } from './settle-actions'
import { resolveSettleCopy } from './settle-copy'

const copy = resolveSettleCopy('en')
const project: PortalProject = { agents: ['default', 'scout'], backend: true, createdAt: 1, id: 'web', name: 'Website' }
const mine = { connectionId: 'local', profile: 'default' }
const scouts = { connectionId: 'local', profile: 'scout' }
const chat = (id: string, source: string, profile = 'default') =>
  makeSessionInfo({ id, last_active: 100, profile, project_id: 'web', source, started_at: 50, title: id })

const desktopChat = chat('desktop-chat', 'desktop')
const telegramChat = chat('telegram-chat', 'telegram')
const scoutChat = chat('scout-chat', 'desktop', 'scout')
/** The open messaging chats the gateways list for the sidebar's scope, and whose the answer had to leave out. */
let listing: { errors?: { error: string; profile: string }[]; sessions: ReturnType<typeof chat>[] } = { sessions: [] }
const patched: [id: string, settled: unknown][] = []
/** The connection each of those writes went to. */
const patchedOn: (string | undefined)[] = []
/** Chats whose settle or reopen the backend fails to save. */
let refused: string[] = []
const sentWith = (settled: boolean) =>
  patched
    .filter(([, value]) => value === settled)
    .map(([id]) => id)
    .sort()
/** The agents the project itself was settled for, or with `reopen` brought back for. */
const marked = (reopen: boolean) =>
  gateway.request.mock.calls
    .filter(([, , method, params]) => method === 'projects.settle' && Boolean(params.reopen) === reopen)
    .map(([, profile]) => profile)

beforeEach(() => {
  patched.length = 0
  patchedOn.length = 0
  refused = []
  listing = { sessions: [] }
  $sessions.set([])
  $messagingSessions.set([])
  $portalAgentProjects.set(
    Object.fromEntries(
      [mine, scouts].map(owner => [agentSidebarKey(owner), { projects: [project], sessionProject: {} }])
    )
  )
  clearNotifications()
  clearAllSessionStates()
  resetSettledSessions()
  Object.defineProperty(window, 'hermesDesktop', {
    configurable: true,
    value: {
      api: async ({
        body,
        connectionId,
        method,
        path
      }: {
        body?: { settled?: boolean }
        connectionId?: string
        method?: string
        path: string
      }) => {
        const { pathname } = new URL(path, 'http://backend')
        const id = pathname.split('/')[3] ?? ''

        if (pathname === '/api/profiles/sessions') {
          return { ...listing, total: listing.sessions.length }
        }

        if (method === 'PATCH') {
          if (refused.includes(id)) {
            throw new Error('could not be saved')
          }

          patched.push([id, body?.settled])
          patchedOn.push(connectionId)

          return { ok: true }
        }

        return { exists: true, runtime_generation: 0, runtime_revision: 0, session_id: id, sessions: [], total: 0 }
      }
    }
  })
  // The backend's own read of a project lists its local chats, not the messaging ones.
  gateway.request.mockImplementation(async (_connectionId: unknown, profile: unknown, method: string) =>
    method === 'projects.project_sessions' && profile === 'default'
      ? { project: { id: 'web', repos: [{ groups: [{ sessions: [desktopChat] }] }] } }
      : {}
  )
})

afterEach(() => {
  vi.useRealTimers()
  setApiRequestConnection(null)
  $inboxSidebarChoice.set(null)
  Reflect.deleteProperty(window, 'hermesDesktop')
  gateway.request.mockReset()
})

it('Undo goes to the connection the chat was settled on, whichever is active by then', async () => {
  setApiRequestConnection('laptop')
  await settleChat(desktopChat, copy)

  setApiRequestConnection('studio')
  $notifications.get()[0].action!.onClick()
  await vi.waitFor(() => expect(sentWith(false)).toEqual(['desktop-chat']))
  expect(patchedOn).toEqual(['laptop', 'laptop'])
})

it('switching the gateway in Settings drops the shelf and the last Undo with the rest of its chats', async () => {
  await settleChat(desktopChat, copy)
  wipeSessionListsForGatewaySwitch()

  expect($settledSessions.get()).toEqual([])
  expect(undoLastSettle()).toBe(false)
  expect(patched).toHaveLength(1)
})

describe('with the Inbox off', () => {
  it('nothing on screen or by shortcut still takes a settle or a reopen back, and turning it on brings none of it again', async () => {
    await settleChat(desktopChat, copy)
    await reopenPicked([{ ...telegramChat, settled_at: 200 }], copy)
    expect($notifications.get().map(shown => shown.action?.label)).toEqual(['Undo', 'Undo'])
    patched.length = 0

    for (const on of [false, true]) {
      setInboxSidebar(on)
      expect($notifications.get()).toEqual([])
      expect(undoLastSettle()).toBe(false)
      expect($settledSessions.get()).toEqual([])
    }

    expect(patched).toEqual([])
  })

  it('a settle that was under way says how it went, with no way to take it back', async () => {
    const settling = settleChat(desktopChat, copy)
    setInboxSidebar(false)
    await settling
    expect($notifications.get().map(shown => [shown.message, shown.action])).toEqual([
      ['Settled “desktop-chat”.', undefined]
    ])

    setInboxSidebar(true)
    expect(undoLastSettle()).toBe(false)
  })
})

describe('reopening the picked chats', () => {
  const settled = ['a', 'b', 'c'].map(id => ({ ...chat(id, 'desktop'), settled_at: 200 }))

  it.each([
    { failing: [], message: 'Reopened 3 chats.', undo: true },
    { failing: ['b'], message: 'Reopened 2 chats. 1 could not be reopened. Try again.', undo: true },
    { failing: ['b', 'c'], message: 'Reopened 1 chat. 2 could not be reopened. Try again.', undo: true },
    { failing: ['a', 'b', 'c'], message: '3 could not be reopened. Try again.', undo: false }
  ])('with $failing.length of 3 failing, one message says so: $message', async ({ failing, message, undo }) => {
    vi.useFakeTimers()
    refused = failing

    expect((await reopenPicked(settled, copy)).map(row => row.id).sort()).toEqual(failing)
    expect($notifications.get().map(shown => [shown.message, Boolean(shown.action)])).toEqual([[message, undo]])

    // Undo is on offer for eight seconds; what failed stays said until it is closed.
    vi.advanceTimersByTime(7_900)
    expect($notifications.get()).toHaveLength(1)
    vi.advanceTimersByTime(100)
    expect($notifications.get()).toHaveLength(failing.length > 0 ? 1 : 0)
  })

  it('Undo settles the chats it reopened and no other, on the connection they are on, and says nothing more', async () => {
    setApiRequestConnection('laptop')
    refused = ['b']
    await reopenPicked(settled, copy)
    const [{ action }] = $notifications.get()
    clearNotifications()
    refused = []

    // The shortcut takes back a settle, and this is none.
    expect(undoLastSettle()).toBe(false)
    setApiRequestConnection('studio')
    action!.onClick()
    await vi.waitFor(() => expect(sentWith(true)).toEqual(['a', 'c']))
    await vi.waitFor(() =>
      expect(
        $settledSessions
          .get()
          .map(row => row.id)
          .sort()
      ).toEqual(['a', 'c'])
    )

    expect(patchedOn).toEqual(['laptop', 'laptop', 'laptop', 'laptop'])
    expect($notifications.get()).toEqual([])
    expect(undoLastSettle()).toBe(false)
  })

  it('an Undo that has to leave a chat open says which and why', async () => {
    await reopenPicked(settled, copy)
    const [{ action }] = $notifications.get()
    clearNotifications()
    publishSessionState('runtime-a', { ...createClientSessionState('a'), busy: true })
    refused = ['b']

    action!.onClick()
    await vi.waitFor(() => expect($notifications.get()).toHaveLength(1))
    expect(sentWith(true)).toEqual(['c'])
    expect($notifications.get()[0].message).toBe(
      '1 still running or waiting for you. 1 could not be settled. Try again.'
    )
    expect($notifications.get()[0].action).toBeUndefined()
  })
})

it('settling a backend project settles the messaging chats the sidebar files under it, and Undo reopens the same chats', async () => {
  const settled = await settleProject([{ loaded: [desktopChat, telegramChat], owner: mine, project }], copy, vi.fn())

  expect(settled).toBe(true)
  expect(sentWith(true)).toEqual(['desktop-chat', 'telegram-chat'])
  expect($notifications.get()[0].message).toBe('Settled Website with 2 chats.')

  $notifications.get()[0].action!.onClick()
  await vi.waitFor(() => expect(sentWith(false)).toEqual(['desktop-chat', 'telegram-chat']))
})

it('settles the messaging chats of the project that the sidebar has not loaded, or hides', async () => {
  listing.sessions = [
    telegramChat,
    { ...chat('another-project', 'telegram'), project_id: 'other' },
    chat('another-agent', 'telegram', 'scout')
  ]

  await settleProject([{ loaded: [desktopChat], owner: mine, project }], copy, vi.fn())

  expect(sentWith(true)).toEqual(['desktop-chat', 'telegram-chat'])
  expect($notifications.get()[0].message).toBe('Settled Website with 2 chats.')

  $notifications.get()[0].action!.onClick()
  await vi.waitFor(() => expect(sentWith(false)).toEqual(['desktop-chat', 'telegram-chat']))
})

it.each([
  { note: ' Its messaging chats could not be checked, so some may still be open.', profile: 'default' },
  { note: '', profile: 'scout' }
])('says so when messaging chats of $profile could not be listed, if they are its own', async ({ note, profile }) => {
  listing.errors = [{ error: 'database is locked', profile }]

  expect(await settleProject([{ loaded: [desktopChat], owner: mine, project }], copy, vi.fn())).toBe(true)
  expect($notifications.get()[0].message).toBe(`Settled Website with 1 chat.${note}`)
})

it('a project shared between agents is settled for each of them, and stays for all while one of their chats runs', async () => {
  publishSessionState('runtime-scout', { ...createClientSessionState('scout-chat'), busy: true })

  const settled = await settleProject(
    [
      { loaded: [desktopChat], owner: mine, project },
      { loaded: [scoutChat], owner: scouts, project }
    ],
    copy,
    vi.fn()
  )

  expect(settled).toBe(false)
  expect(sentWith(true)).toEqual(['desktop-chat'])
  // Marked for both first, then taken back for both: the project is one, and it is not settled yet.
  expect(marked(false)).toEqual(['default', 'scout'])
  expect(marked(true)).toEqual(['default', 'scout'])
  expect($notifications.get()[0].message).toBe(
    'Settled 1 chat in Website. 1 still running or waiting for you. Website stays in the list until then.'
  )

  $notifications.get()[0].action!.onClick()
  await vi.waitFor(() => expect(sentWith(false)).toEqual(['desktop-chat']))
})

it('an agent that settled its copy of a shared project before keeps that mark, through a refusal and through an Undo', async () => {
  const before = { loaded: [], owner: mine, project: { ...project, settledAt: 90 }, settled: true }
  const settle = () => settleProject([before, { loaded: [scoutChat], owner: scouts, project }], copy, vi.fn())

  publishSessionState('runtime-scout', { ...createClientSessionState('scout-chat'), busy: true })
  expect(await settle()).toBe(false)
  expect(marked(false)).toEqual(['scout'])
  expect(marked(true)).toEqual(['scout'])

  clearAllSessionStates()
  clearNotifications()
  gateway.request.mockClear()
  expect(await settle()).toBe(true)
  // The project is settled for both of them now, whichever settle did it.
  expect($notifications.get()[0].message).toBe('Settled Website with 1 chat. Settled for all 2 agents that share it.')

  $notifications.get()[0].action!.onClick()
  await vi.waitFor(() => expect(sentWith(false)).toEqual(['scout-chat']))
  expect(marked(false)).toEqual(['scout'])
  expect(marked(true)).toEqual(['scout'])
})

it('a project that cannot be marked for one of its agents is left unmarked for all, with nothing settled', async () => {
  gateway.request.mockImplementation(async (_connectionId: unknown, profile: unknown, method: string) => {
    if (method === 'projects.settle' && profile === 'scout') {
      throw new Error('gateway unavailable')
    }

    return {}
  })

  await expect(
    settleProject(
      [
        { loaded: [desktopChat], owner: mine, project },
        { loaded: [scoutChat], owner: scouts, project }
      ],
      copy,
      vi.fn()
    )
  ).rejects.toThrow('gateway unavailable')

  expect(patched).toEqual([])
  expect(marked(true)).toEqual(['default'])
  expect($notifications.get()).toEqual([])
})
