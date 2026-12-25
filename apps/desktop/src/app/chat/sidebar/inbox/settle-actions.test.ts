// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const gateway = vi.hoisted(() => ({ request: vi.fn() }))

vi.mock('@/store/gateway', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  gatewayRouteState: () => ({
    gateway: { projectSessionsPaging: true, settledSessions: true, waitForCapabilities: async () => {} },
    open: true
  }),
  openGatewayForAgent: async () => {},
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
import { deferred } from '@/test/deferred'
import { makeSessionInfo } from '@/test/session-info'
import { settleBackend } from '@/test/settle-backend'

import { reopenPicked, reopenProject, settleChat, settleChats, settleProject, undoLastSettle } from './settle-actions'
import { resolveSettleCopy } from './settle-copy'

const NOW = 1_800_000_000
const copy = resolveSettleCopy('en')
const project: PortalProject = { agents: ['default', 'scout'], backend: true, createdAt: 1, id: 'web', name: 'Website' }
const mine = { connectionId: 'local', profile: 'default' }
const scouts = { connectionId: 'local', profile: 'scout' }
const chat = (id: string, overrides = {}) =>
  makeSessionInfo({
    id,
    last_active: NOW - 500,
    profile: 'default',
    project_id: 'web',
    source: 'desktop',
    started_at: NOW - 900,
    title: id,
    ...overrides
  })

type Chat = ReturnType<typeof chat>

const desktopChat = chat('desktop-chat')
const telegramChat = chat('telegram-chat', { source: 'telegram' })
const scoutChat = chat('scout-chat', { profile: 'scout' })

/** The gateways' own chats, and what they have come to there. */
let chats: Chat[] = []
let server = settleBackend(() => NOW)
/** When each agent's copy of the project was settled. */
let marks: Record<string, null | number> = {}
/** The agents whose chats a gateway fails to list. */
let unread: { error: string; profile: string }[] = []
/** Chats whose settle or reopen a gateway fails to save. */
let refused: string[] = []
/** What a gateway waits for before it answers a settle or a reopen. */
let saving: () => Promise<unknown> = async () => {}

/** False for a gateway from before the project that a chat was settled with was kept: its rows do not say. */
let keepsProject = true

const asListed = (row: Chat): Chat => {
  const { archived, pinned, settledAt, settledWith } = server.chat(row.id)

  return { ...row, archived, pinned, settled_at: settledAt, ...(keepsProject ? { settled_with: settledWith } : {}) }
}

const listed = () => chats.map(asListed)
const ids = (rows: readonly { id: string }[]) => rows.map(row => row.id).sort()
const settledNow = () => ids(listed().filter(row => row.settled_at))
const sentWith = (settled: boolean) => ids(server.writes.filter(write => write.edit.settled === settled))
const sentOn = () => server.writes.map(write => write.connectionId)
const messages = () => $notifications.get().map(shown => shown.message)
const press = () => $notifications.get()[0].action!.onClick()
/** The agents the project itself was settled for, or with `reopen` brought back for. */
const marked = (reopen: boolean) =>
  gateway.request.mock.calls
    .filter(([, , method, params]) => method === 'projects.settle' && Boolean(params.reopen) === reopen)
    .map(([, profile]) => profile)

interface ApiRequest {
  body?: object
  connectionId?: null | string
  method?: string
  path: string
}

async function api({ body, connectionId, method, path }: ApiRequest) {
  const { pathname, searchParams } = new URL(path, 'http://backend')
  const id = pathname.split('/')[3] ?? ''

  if (pathname === '/api/profiles/sessions') {
    const settled = searchParams.get('settled') === 'only'
    const sessions = listed().filter(
      row =>
        row.profile === searchParams.get('profile') &&
        !row.archived &&
        (settled ? row.settled_at : !row.settled_at && row.source === 'telegram')
    )

    return { errors: unread, sessions, total: sessions.length }
  }

  if (pathname.endsWith('/mutation-snapshot')) {
    return server.snapshot(id)
  }

  if (method === 'PATCH') {
    await saving()

    if (refused.includes(id)) {
      throw new Error('could not be saved')
    }

    return server.patch(id, body ?? {}, connectionId)
  }

  const [row] = chats.filter(item => item.id === id)

  if (!row) {
    throw new Error('404: {"detail":"Session not found"}')
  }

  return asListed(row)
}

/** The projects RPCs. The backend's own read of a project lists its local chats, not the messaging ones. */
async function projects(_connection: unknown, profile: string, method: string, params: Record<string, unknown>) {
  if (method === 'projects.project_sessions') {
    const sessions = listed().filter(
      row =>
        row.profile === profile && row.project_id === params.project_id && row.source === 'desktop' && !row.settled_at
    )

    return { project: { id: params.project_id, repos: [{ groups: [{ sessions }] }] } }
  }

  if (method === 'projects.settle') {
    if (!params.reopen) {
      marks[profile] = Date.now() / 1000
    } else if ((params.settled_at ?? marks[profile]) === marks[profile]) {
      marks[profile] = null
    }
  }

  return method === 'projects.settle' || method === 'projects.list'
    ? {
        projects: [
          { agents: project.agents, created_at: 1, id: 'web', name: 'Website', settled_at: marks[profile] },
          { created_at: 2, id: 'other', name: 'Other' }
        ]
      }
    : {}
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW * 1000, toFake: ['Date'] })
  chats = [desktopChat, telegramChat, scoutChat]
  server = settleBackend(() => Date.now() / 1000)
  marks = {}
  unread = []
  refused = []
  keepsProject = true
  saving = async () => {}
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
  Object.defineProperty(window, 'hermesDesktop', { configurable: true, value: { api } })
  gateway.request.mockImplementation(projects)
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
  press()
  await vi.waitFor(() => expect(sentWith(false)).toEqual(['desktop-chat']))
  expect(sentOn()).toEqual(['laptop', 'laptop'])
})

it('switching the gateway in Settings drops the shelf and the last Undo with the rest of its chats', async () => {
  await settleChat(desktopChat, copy)
  wipeSessionListsForGatewaySwitch()

  expect($settledSessions.get()).toEqual([])
  expect(undoLastSettle()).toBe(false)
  expect(server.writes).toHaveLength(1)
})

it.each([
  { act: () => settleChats([desktopChat, telegramChat], copy), what: 'a batch' },
  { act: () => settleProject([{ loaded: [], owner: mine, project }], copy, vi.fn()), what: 'a project' }
])('$what under way when the gateway is switched in Settings has nothing more to say or to take back', async test => {
  const answer = deferred<void>()
  const asked = vi.fn(() => answer.promise)
  saving = asked
  const acting = test.act()
  await vi.waitFor(() => expect(asked).toHaveBeenCalled())

  wipeSessionListsForGatewaySwitch()
  answer.resolve()
  await acting

  expect(messages()).toEqual([])
  expect(undoLastSettle()).toBe(false)
  expect($settledSessions.get()).toEqual([])
})

describe('with the Inbox off', () => {
  it('nothing on screen or by shortcut still takes a settle or a reopen back, and turning it on brings none of it again', async () => {
    server.change('telegram-chat', { settledAt: NOW })
    await settleChat(desktopChat, copy)
    await reopenPicked([asListed(telegramChat)], copy)
    expect($notifications.get().map(shown => shown.action?.label)).toEqual(['Undo', 'Undo'])
    const sent = server.writes.length

    for (const on of [false, true]) {
      setInboxSidebar(on)
      expect($notifications.get()).toEqual([])
      expect(undoLastSettle()).toBe(false)
      expect($settledSessions.get()).toEqual([])
    }

    expect(server.writes).toHaveLength(sent)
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

describe('the Undo of what was picked', () => {
  const picked = ['a', 'b', 'c'].map(id => chat(id))

  beforeEach(() => void (chats = picked))

  it('is used once, by the shortcut or by the button, and leaves what was settled since', async () => {
    await settleChats([picked[0]], copy)
    const first = $notifications.get()[0].action!.onClick
    expect(undoLastSettle()).toBe(true)
    await vi.waitFor(() => expect(settledNow()).toEqual([]))
    expect($notifications.get()).toEqual([])

    await settleChats([picked[0]], copy)
    first()
    // Long enough for a second Undo to reach the gateway, were there one.
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(server.writes.map(write => write.edit.settled)).toEqual([true, false, true])
    expect(messages()).toEqual(['Settled 1 chat.'])

    press()
    await vi.waitFor(() => expect(settledNow()).toEqual([]))
    expect(undoLastSettle()).toBe(false)
  })

  it('of one action leaves that of another on offer', async () => {
    await settleChats([picked[0]], copy)
    await settleChats([picked[1]], copy)
    expect(undoLastSettle()).toBe(true)
    await vi.waitFor(() => expect(settledNow()).toEqual(['a']))

    expect(messages()).toEqual(['Settled 1 chat.'])
    press()
    await vi.waitFor(() => expect(settledNow()).toEqual([]))
  })

  it('ends after eight seconds, by button and by shortcut, and leaves what failed on screen', async () => {
    vi.useFakeTimers({ now: NOW * 1000 })
    refused = ['b']
    await settleChats(picked, copy)
    const { onClick } = $notifications.get()[0].action!
    vi.advanceTimersByTime(7_900)
    expect($notifications.get()[0].action).toBeDefined()
    vi.advanceTimersByTime(100)

    expect(messages()).toEqual(['Settled 2 chats. 1 could not be settled. Try again.'])
    expect($notifications.get()[0].action).toBeUndefined()
    expect(undoLastSettle()).toBe(false)
    onClick()
    await vi.advanceTimersByTimeAsync(20)
    expect(sentWith(false)).toEqual([])
  })

  it('takes back neither another window’s settle nor one it made anew since, and says what it left', async () => {
    server.change('a', { settledAt: NOW - 60 })
    await settleChats(picked, copy)
    // The first was settled before this: it is not counted, and not this Undo's to reopen.
    expect(messages()).toEqual(['Settled 2 chats.'])

    server.change('b', { settledAt: NOW + 60 })
    press()
    await vi.waitFor(() => expect(messages()).toEqual(['1 changed since, left as is.']))
    expect(settledNow()).toEqual(['a', 'b'])
    expect(server.chat('a').settledAt).toBe(NOW - 60)
  })

  it('says which of the picked chats another window pinned meanwhile', async () => {
    server.change('b', { pinned: true })
    await settleChats(picked, copy)

    expect(messages()).toEqual(['Settled 2 chats. 1 pinned, left as is.'])
    expect(server.chat('b')).toMatchObject({ pinned: true, settledAt: null })
  })
})

describe('reopening the picked chats', () => {
  const picked = ['a', 'b', 'c'].map(id => chat(id, { settled_at: NOW - 200, settled_with: 'web' }))

  beforeEach(() => {
    chats = picked
    picked.forEach(row => server.change(row.id, { settledAt: NOW - 200, settledWith: 'web' }))
  })

  it.each([
    { failing: [], message: 'Reopened 3 chats.', undo: true },
    { failing: ['b'], message: 'Reopened 2 chats. 1 could not be reopened. Try again.', undo: true },
    { failing: ['b', 'c'], message: 'Reopened 1 chat. 2 could not be reopened. Try again.', undo: true },
    { failing: ['a', 'b', 'c'], message: '3 could not be reopened. Try again.', undo: false }
  ])('with $failing.length of 3 failing, one message says so: $message', async ({ failing, message, undo }) => {
    vi.useFakeTimers({ now: NOW * 1000 })
    refused = failing

    expect(ids((await reopenPicked(picked, copy)).failed)).toEqual(failing)
    expect($notifications.get().map(shown => [shown.message, Boolean(shown.action)])).toEqual([[message, undo]])

    // Undo is on offer for eight seconds; what failed stays said until it is closed.
    vi.advanceTimersByTime(7_900)
    expect($notifications.get()).toHaveLength(1)
    vi.advanceTimersByTime(100)
    expect($notifications.get().map(shown => shown.action)).toEqual(failing.length > 0 ? [undefined] : [])
  })

  it('Undo settles the chats it reopened and no other, on the connection they are on, and says nothing more', async () => {
    setApiRequestConnection('laptop')
    refused = ['b']
    await reopenPicked(picked, copy)
    refused = []

    // The shortcut takes back a settle, and this is none.
    expect(undoLastSettle()).toBe(false)
    setApiRequestConnection('studio')
    press()
    clearNotifications()
    await vi.waitFor(() => expect(sentWith(true)).toEqual(['a', 'c']))
    await vi.waitFor(() => expect(ids($settledSessions.get())).toEqual(['a', 'c']))

    expect(sentOn()).toEqual(['laptop', 'laptop', 'laptop', 'laptop'])
    expect($notifications.get()).toEqual([])
    expect(undoLastSettle()).toBe(false)
  })

  it('Undo leaves open a chat that was pinned, or had a turn, since it was reopened', async () => {
    await reopenPicked(picked, copy)
    server.change('a', { pinned: true })
    // The turn is over again: nothing about the chat says that it runs.
    server.change('b', { generation: 1 })
    press()

    await vi.waitFor(() => expect(messages()).toEqual(['1 pinned, left as is. 1 changed since, left as is.']))
    expect(settledNow()).toEqual(['c'])
    expect(server.chat('a').pinned).toBe(true)
  })

  it('an Undo that has to leave a chat open says which and why', async () => {
    await reopenPicked(picked, copy)
    publishSessionState('runtime-a', { ...createClientSessionState('a'), busy: true })
    refused = ['b']

    press()
    await vi.waitFor(() =>
      expect(messages()).toEqual(['1 still running or waiting for you. 1 could not be settled. Try again.'])
    )
    expect(sentWith(true)).toEqual(['c'])
    expect($notifications.get()[0].action).toBeUndefined()
  })
})

describe('settling a project', () => {
  const settle = (loaded: readonly Chat[] = []) => settleProject([{ loaded, owner: mine, project }], copy, vi.fn())

  it('takes its messaging chats along, on screen or not, and Undo reopens the same chats', async () => {
    chats = [
      desktopChat,
      telegramChat,
      chat('another-project', { project_id: 'other', source: 'telegram' }),
      chat('another-agent', { profile: 'scout', source: 'telegram' })
    ]

    expect(await settle([desktopChat])).toBe(true)
    expect(settledNow()).toEqual(['desktop-chat', 'telegram-chat'])
    expect(messages()).toEqual(['Settled Website with 2 chats.'])

    press()
    await vi.waitFor(() => expect(settledNow()).toEqual([]))
    await vi.waitFor(() => expect(marks).toEqual({ default: null }))
  })

  it('goes by what each chat has come to, not by the row on screen', async () => {
    const seen = ['here', 'moved', 'settled', 'kept', 'filed-away', 'deleted'].map(id => chat(id))
    chats = seen
      .filter(row => row.id !== 'deleted')
      .map(row => (row.id === 'moved' ? { ...row, project_id: 'other' } : row))
    server.change('settled', { settledAt: NOW - 60 })
    server.change('kept', { pinned: true })
    server.change('filed-away', { archived: true })

    expect(await settle(seen)).toBe(true)
    expect(messages()).toEqual(['Settled Website with 1 chat. 1 pinned, left as is.'])
    expect(settledNow()).toEqual(['here', 'settled'])
    expect(server.chat('settled')).toMatchObject({ settledAt: NOW - 60, settledWith: null })
    expect(server.chat('kept').pinned).toBe(true)
  })

  it('leaves a chat to the project this window filed it in, though the gateway lists it here by its folder', async () => {
    const local = { createdAt: 2, id: 'local-only', name: 'Notes' }
    chats = [desktopChat, chat('mine-elsewhere', { project_id: undefined })]
    gateway.request.mockImplementation(async (connection, profile, method, params) =>
      method === 'projects.project_sessions'
        ? { project: { id: 'web', repos: [{ groups: [{ sessions: listed() }] }] } }
        : projects(connection, profile, method, params)
    )
    $portalAgentProjects.set({
      [agentSidebarKey(mine)]: { projects: [project, local], sessionProject: { 'mine-elsewhere': 'local-only' } }
    })

    await settle()
    expect(settledNow()).toEqual(['desktop-chat'])
  })

  it.each([
    { note: ' Its messaging chats could not be checked, so some may still be open.', profile: 'default' },
    { note: '', profile: 'scout' }
  ])('says so when messaging chats of $profile could not be listed, if they are its own', async ({ note, profile }) => {
    chats = [desktopChat]
    unread = [{ error: 'database is locked', profile }]

    expect(await settle()).toBe(true)
    expect(messages()).toEqual([`Settled Website with 1 chat.${note}`])
  })

  it('changes nothing where its chats cannot all be read, and says that', async () => {
    gateway.request.mockImplementation(async (connection, profile, method, params) => {
      if (method === 'projects.project_sessions') {
        throw new Error('gateway unavailable')
      }

      return projects(connection, profile, method, params)
    })

    expect(await settle([desktopChat])).toBe(false)
    expect(server.writes).toEqual([])
    expect(marked(false)).toEqual([])
    expect($notifications.get()[0]).toMatchObject({
      kind: 'error',
      title: 'Not every chat of Website could be read, so nothing was changed. Try again.'
    })
  })

  it('Undo leaves the project settled where another window has settled it anew', async () => {
    chats = [desktopChat]
    await settle()
    marks.default = NOW + 60
    press()

    await vi.waitFor(() => expect(marked(true)).toEqual(['default']))
    expect(settledNow()).toEqual([])
    expect(marks.default).toBe(NOW + 60)
  })
})

describe('a project shared between agents', () => {
  const settle = () =>
    settleProject(
      [
        { loaded: [desktopChat], owner: mine, project },
        { loaded: [scoutChat], owner: scouts, project }
      ],
      copy,
      vi.fn()
    )

  beforeEach(() => void (chats = [desktopChat, scoutChat]))

  it('is settled for each of them, and stays for all while one of their chats runs', async () => {
    publishSessionState('runtime-scout', { ...createClientSessionState('scout-chat'), busy: true })

    expect(await settle()).toBe(false)
    expect(settledNow()).toEqual(['desktop-chat'])
    // Marked for both first, then taken back for both: the project is one, and it is not settled yet.
    expect(marked(false)).toEqual(['default', 'scout'])
    expect(marks).toEqual({ default: null, scout: null })
    expect(messages()).toEqual([
      'Settled 1 chat in Website. 1 still running or waiting for you. Website stays in the list until then.'
    ])

    press()
    await vi.waitFor(() => expect(settledNow()).toEqual([]))
  })

  it('keeps the mark of an agent that settled its copy before, through a refusal and through an Undo', async () => {
    const before = { loaded: [], owner: mine, project: { ...project, settledAt: 90 }, settled: true }
    const settleRest = () => settleProject([before, { loaded: [scoutChat], owner: scouts, project }], copy, vi.fn())
    marks.default = 90

    publishSessionState('runtime-scout', { ...createClientSessionState('scout-chat'), busy: true })
    expect(await settleRest()).toBe(false)
    expect(marks).toEqual({ default: 90, scout: null })

    clearAllSessionStates()
    clearNotifications()
    expect(await settleRest()).toBe(true)
    // The project is settled for both of them now, whichever settle did it.
    expect(messages()).toEqual(['Settled Website with 1 chat. Settled for all 2 agents that share it.'])

    press()
    await vi.waitFor(() => expect(settledNow()).toEqual([]))
    await vi.waitFor(() => expect(marks).toEqual({ default: 90, scout: null }))
  })

  it('is left unmarked for all, with nothing settled, where one of them cannot be marked', async () => {
    gateway.request.mockImplementation(async (connection, profile, method, params) => {
      if (method === 'projects.settle' && profile === 'scout') {
        throw new Error('no such project')
      }

      return projects(connection, profile, method, params)
    })

    await expect(settle()).rejects.toThrow('no such project')
    expect(server.writes).toEqual([])
    expect(marks).toEqual({ default: null })
    expect($notifications.get()).toEqual([])
  })
})

describe('reopening a project', () => {
  const own = chat('own')
  const [first, second] = [chat('first'), chat('second')]
  const reopen = () =>
    reopenProject([{ owner: mine, project: { ...project, settledAt: marks.default! } }], copy, vi.fn())

  /** The project settled with two chats, beside one that was settled on its own before. */
  beforeEach(async () => {
    chats = [own, first, second]
    await settleChats([own], copy)
    vi.setSystemTime((NOW + 60) * 1000)
    await settleProject([{ loaded: [], owner: mine, project }], copy, vi.fn())
    clearNotifications()
    expect(settledNow()).toEqual(['first', 'own', 'second'])
  })

  it('brings back the chats its settling put away and no other, whenever those were settled last', async () => {
    // Back for a moment, and settled again: later than the project now, but still on its own.
    await reopenPicked([asListed(own)], copy)
    press()
    await vi.waitFor(() => expect(settledNow()).toEqual(['first', 'own', 'second']))
    clearNotifications()

    await reopen()
    expect(settledNow()).toEqual(['own'])
    expect(marks.default).toBeNull()
    expect(messages()).toEqual([])
  })

  it('brings back a chat that was reopened alone and put back since', async () => {
    await reopenPicked([asListed(first)], copy)
    press()
    await vi.waitFor(() => expect(settledNow()).toEqual(['first', 'own', 'second']))

    await reopen()
    expect(settledNow()).toEqual(['own'])
  })

  it('goes by when each chat was settled on a gateway that does not say with which project', async () => {
    keepsProject = false
    await reopen()

    expect(settledNow()).toEqual(['own'])
    expect(marks.default).toBeNull()
  })

  it('leaves a chat that was moved to another project since', async () => {
    chats = [own, first, { ...second, project_id: 'other' }]

    await reopen()
    expect(settledNow()).toEqual(['own', 'second'])
  })

  it('stays settled while one of its chats could not be reopened, and its notice brings back the rest', async () => {
    refused = ['second']
    await reopen()
    expect(settledNow()).toEqual(['own', 'second'])
    expect(marks.default).not.toBeNull()
    expect($notifications.get().map(shown => [shown.message, shown.action?.label])).toEqual([
      ['1 could not be reopened. Try again.', 'Reopen']
    ])

    refused = []
    press()
    await vi.waitFor(() => expect(settledNow()).toEqual(['own']))
    await vi.waitFor(() => expect(marks.default).toBeNull())
  })

  it('changes nothing where its settled chats cannot all be read, and says that', async () => {
    unread = [{ error: 'disk I/O error', profile: 'default' }]
    const sent = server.writes.length
    await reopen()

    expect(server.writes).toHaveLength(sent)
    expect(marks.default).not.toBeNull()
    expect($notifications.get()[0]).toMatchObject({
      kind: 'error',
      title: 'Not every chat of Website could be read, so nothing was changed. Try again.'
    })
  })
})
