// @vitest-environment jsdom
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'

import { act, cleanup, render, within } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const gateway = vi.hoisted(() => ({ request: vi.fn() }))

vi.mock('@/store/gateway', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  gatewayRouteState: () => ({
    gateway: { projectSessionsPaging: true, settledSessions: true, waitForCapabilities: async () => {} },
    open: true
  }),
  requestGatewayForAgent: gateway.request
}))

import { setApiRequestConnection } from '@/api/client'
import { NotificationStack } from '@/components/notifications'
import { createClientSessionState } from '@/lib/chat-runtime'
import { agentSidebarKey } from '@/store/agent-sidebar-preferences'
import { $inboxSidebarChoice, setInboxSidebar } from '@/store/chat-inbox'
import { wipeSessionListsForGatewaySwitch } from '@/store/gateway-switch'
import { $notifications, clearNotifications, dismissNotification } from '@/store/notifications'
import {
  $portalAgentProjects,
  $portalProjectSessions,
  type PortalProject,
  portalProjectCacheKey
} from '@/store/portal-projects'
import {
  fetchPortalProjectSessions,
  loadMorePortalProjectSessions,
  syncPortalAgentProjects
} from '@/store/portal-projects-sync'
import { $messagingSessions, $sessions } from '@/store/session'
import { applySessionsChangeDelta } from '@/store/session-delta-patch'
import { $settledSessions, resetSettledSessions } from '@/store/session-settled'
import { clearAllSessionStates, publishSessionState } from '@/store/session-states'
import { deferred } from '@/test/deferred'
import { stubResizeObserver } from '@/test/jsdom'
import { makeSessionInfo } from '@/test/session-info'
import { settleBackend } from '@/test/settle-backend'

import { $inboxSelection, clearInboxSelection, startInboxPicking } from './inbox-selection'
import { reopenPicked, settleChat, settleChats, undoLastSettle } from './settle-actions'
import { resolveSettleCopy } from './settle-copy'

const NOW = 1_800_000_000
const copy = resolveSettleCopy('en')
const project: PortalProject = { backend: true, createdAt: 1, id: 'web', name: 'Website' }
const mine = { connectionId: 'local', profile: 'default' }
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

/** The gateways' own chats, and what they have come to there. */
let chats: Chat[] = []
let server = settleBackend(() => NOW)
/** Chats whose settle or reopen a gateway fails to save. */
let refused: string[] = []
/** What a gateway waits for before it answers a settle or a reopen of this chat. */
let saving: (id: string) => Promise<unknown> | undefined = () => undefined

const asListed = (row: Chat): Chat => {
  const { archived, pinned, said, settledAt, settleRevision } = server.chat(row.id)

  return { ...row, archived, last_message_id: said, pinned, settle_revision: settleRevision, settled_at: settledAt }
}

const listed = () => chats.map(asListed)
const ids = (rows: readonly { id: string }[]) => rows.map(row => row.id).sort()
const settledNow = () => ids(listed().filter(row => row.settled_at))
const sentWith = (settled: boolean) => ids(server.writes.filter(write => write.edit.settled === settled))
const sentOn = () => server.writes.map(write => write.connectionId)
const messages = () => $notifications.get().map(shown => shown.message)
const press = () => $notifications.get()[0].action!.onClick()

interface ApiRequest {
  body?: object
  connectionId?: null | string
  method?: string
  path: string
}

async function api({ body, connectionId, method, path }: ApiRequest) {
  const { pathname } = new URL(path, 'http://backend')
  const id = pathname.split('/')[3]

  if (pathname.endsWith('/mutation-snapshot')) {
    return server.snapshot(id)
  }

  if (method === 'PATCH') {
    await saving(id)

    if (refused.includes(id)) {
      throw new Error('409: {"detail":"revision_conflict"}')
    }

    return server.patch(id, body ?? {}, connectionId)
  }

  return asListed(chats.find(row => row.id === id)!)
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW * 1000, toFake: ['Date'] })
  chats = [desktopChat, telegramChat]
  server = settleBackend(() => Date.now() / 1000)
  refused = []
  saving = () => undefined
  $sessions.set([])
  $messagingSessions.set([])
  $portalProjectSessions.set({})
  $portalAgentProjects.set({ [agentSidebarKey(mine)]: { projects: [project], sessionProject: {} } })
  clearNotifications()
  clearAllSessionStates()
  resetSettledSessions()
  Object.defineProperty(window, 'hermesDesktop', { configurable: true, value: { api } })
  gateway.request.mockResolvedValue({ projects: [] })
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

it('a batch under way when the gateway is switched in Settings has nothing more to say or to take back', async () => {
  const answer = deferred<void>()
  const asked = vi.fn(() => answer.promise)
  saving = asked
  const acting = settleChats([desktopChat, telegramChat], copy)
  await vi.waitFor(() => expect(asked).toHaveBeenCalled())

  wipeSessionListsForGatewaySwitch()
  answer.resolve()
  await acting

  expect(messages()).toEqual([])
  expect(undoLastSettle()).toBe(false)
  expect($settledSessions.get()).toEqual([])
})

it('what waits for the Undo of a newer action has nothing more to say once the gateway is switched in Settings', async () => {
  const answer = deferred<void>()
  saving = id => (id === telegramChat.id ? answer.promise : undefined)
  refused = [telegramChat.id]
  const failing = settleChat(telegramChat, copy)
  await settleChat(desktopChat, copy)
  answer.resolve()
  await failing
  expect(messages()).toEqual(['Settled “desktop-chat”.'])

  wipeSessionListsForGatewaySwitch()
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(messages()).toEqual([])
})

describe('with the Inbox off', () => {
  it('nothing on screen or by shortcut still takes a settle or a reopen back, and turning it on brings none of it again', async () => {
    server.change('telegram-chat', { settledAt: NOW })

    for (const act of [() => settleChat(desktopChat, copy), () => reopenPicked([asListed(telegramChat)], copy)]) {
      setInboxSidebar(true)
      await act()
      expect($notifications.get().map(shown => shown.action?.label)).toEqual(['Undo'])
      const sent = server.writes.length

      for (const on of [false, true]) {
        setInboxSidebar(on)
        expect($notifications.get()).toEqual([])
        expect(undoLastSettle()).toBe(false)
        expect($settledSessions.get()).toEqual([])
      }

      expect(server.writes).toHaveLength(sent)
    }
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

  it('gives its place to that of the next action, which button and shortcut take then, and does not come back', async () => {
    await settleChats([picked[0]], copy)
    const [{ action, id }] = $notifications.get()
    await settleChats(picked.slice(1), copy)
    expect($notifications.get().map(shown => [shown.id, shown.message])).toEqual([[id, 'Settled 2 chats.']])

    action!.onClick()
    expect(undoLastSettle()).toBe(true)
    await vi.waitFor(() => expect(settledNow()).toEqual(['a']))
    expect(messages()).toEqual([])
    expect(undoLastSettle()).toBe(false)
  })

  it('is on a new card where the next action says the same, or nothing would seem to have happened', async () => {
    await settleChats([picked[0]], copy)
    const [{ id }] = $notifications.get()
    await settleChats([picked[1]], copy)
    expect(messages()).toEqual(['Settled 1 chat.'])
    expect($notifications.get()[0].id).not.toBe(id)
  })

  it('stays through an action that left all as it was, and says so beside it', async () => {
    await settleChats([picked[0]], copy)
    publishSessionState('runtime-b', { ...createClientSessionState('b'), busy: true })
    await settleChat(picked[1], copy)

    expect($notifications.get().map(shown => [shown.message, shown.action?.label])).toEqual([
      ['“b” is still running or waiting for you.', undefined],
      ['Settled 1 chat.', 'Undo']
    ])
    expect(undoLastSettle()).toBe(true)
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
  const picked = ['a', 'b', 'c'].map(id => chat(id, { settled_at: NOW - 200 }))

  beforeEach(() => {
    chats = picked
    picked.forEach(row => server.change(row.id, { settledAt: NOW - 200 }))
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
    server.change('b', { said: 1 })
    press()

    await vi.waitFor(() => expect(messages()).toEqual(['1 pinned, left as is. 1 changed since, left as is.']))
    expect(settledNow()).toEqual(['c'])
    expect(server.chat('a').pinned).toBe(true)
  })

  it('Undo leaves open a chat that was settled and reopened anew since, though no time has passed', async () => {
    await reopenPicked(picked.slice(0, 2), copy)
    server.change('a', { settledAt: NOW })
    server.change('a', { settledAt: null })

    press()
    await vi.waitFor(() => expect(messages()).toEqual(['1 changed since, left as is.']))
    expect(settledNow()).toEqual(['b', 'c'])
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

describe('what is picked, by the time it is acted on', () => {
  const rows = ['a', 'b', 'c'].map(id => chat(id))
  const picks = () => [...$inboxSelection.get().chats.values()]
  const pickAll = (kind: 'open' | 'settled') => listed().forEach(row => startInboxPicking({ key: row.id, kind, row }))

  beforeEach(() => void (chats = rows))
  afterEach(clearInboxSelection)

  it('a chat in which something was said since is left open and counted', async () => {
    pickAll('open')
    server.change('b', { said: 1 })
    $sessions.set(listed())
    await settleChats(picks(), copy)

    expect(settledNow()).toEqual(['a', 'c'])
    expect(messages()).toEqual(['Settled 2 chats. 1 changed since, left as is.'])
  })

  it('a chat that was settled anew since is left settled and counted', async () => {
    rows.forEach(row => server.change(row.id, { settledAt: NOW - 60 }))
    pickAll('settled')
    ;[null, NOW].forEach(settledAt => server.change('b', { settledAt }))
    $settledSessions.set(listed())
    await reopenPicked(picks(), copy)

    expect(settledNow()).toEqual(['b'])
    expect(messages()).toEqual(['Reopened 2 chats. 1 changed since, left as is.'])
  })
})

it('nothing is kept of an action whose notice has gone', async () => {
  setFlagsFromString('--expose-gc')
  const gc = runInNewContext('gc') as () => void
  // These words are in no store: only what is kept of the action has them.
  const spoken: WeakRef<object>[] = []
  const settle = (row: Chat) => {
    const words = { ...copy }
    spoken.push(new WeakRef(words))

    return settleChat(row, words)
  }

  await settle(desktopChat)
  await settle(telegramChat)
  clearNotifications()

  for (let pass = 0; pass < 3; pass += 1) {
    gc()
    await new Promise(resolve => setTimeout(resolve, 0))
  }

  // The last one can still be taken back by the shortcut.
  expect(spoken.map(ref => ref.deref() !== undefined)).toEqual([false, true])
})

describe('an Undo with nothing left to take back', () => {
  const picked = ['a', 'b', 'c'].map(id => chat(id))
  /** Meanwhile these chats came to this, and the sidebar reads that. */
  const meanwhile = (changed: string[], to: Parameters<typeof server.change>[1]) => {
    changed.forEach(id => server.change(id, to))
    $sessions.set(listed())
  }

  beforeEach(() => {
    chats = picked
    $sessions.set(picked)
  })

  it('goes, and its shortcut with it, once the chats it settled have come back by themselves, all of them', async () => {
    await settleChats(picked, copy)
    meanwhile(['a', 'b'], { said: 1 })
    expect(messages()).toEqual(['Settled 3 chats.'])

    meanwhile(['c'], { said: 1 })
    expect(messages()).toEqual([])
    expect(undoLastSettle()).toBe(false)
  })

  it('goes once the chats it reopened are settled again in another window', async () => {
    meanwhile(['a', 'b', 'c'], { settledAt: NOW - 200 })
    await reopenPicked(listed(), copy)
    meanwhile(['b', 'c'], { settledAt: NOW })
    expect(messages()).toEqual(['Reopened 3 chats.'])

    meanwhile(['a'], { settledAt: NOW })
    expect(messages()).toEqual([])
  })

  it('is not on offer at all where the chat was settled again before the answer came', async () => {
    meanwhile(['a'], { settledAt: NOW - 200 })
    const [answer, { patch }] = [deferred<void>(), server]
    server.patch = (...asked) => {
      const receipt = patch(...asked)

      return answer.promise.then(() => receipt)
    }
    const reopening = reopenPicked(listed().slice(0, 1), copy)
    await vi.waitFor(() => expect(settledNow()).toEqual([]))

    meanwhile(['a'], { settledAt: NOW })
    answer.resolve()
    await reopening
    expect($notifications.get().map(({ action, message }) => [message, action])).toEqual([
      ['Reopened 1 chat.', undefined]
    ])
  })

  it('leaves what it said of a chat that could not be settled, as the next action’s does', async () => {
    refused = ['c']
    await settleChats([picked[0], picked[2]], copy)
    const failed = 'Settled 1 chat. 1 could not be settled. Try again.'
    const shown = () => $notifications.get().map(({ action, message }) => [message, action?.label])
    expect(shown()).toEqual([[failed, 'Undo']])

    await settleChats([picked[1]], copy)
    expect(shown()).toEqual([
      ['Settled 1 chat.', 'Undo'],
      [failed, undefined]
    ])

    meanwhile(['b'], { said: 1 })
    expect(shown()).toEqual([[failed, undefined]])
  })

  it('stays where the chats are on a connection that is not the active one', async () => {
    setApiRequestConnection('laptop')
    await settleChats(picked, copy)
    setApiRequestConnection('studio')

    expect(messages()).toEqual(['Settled 3 chats.'])
    expect(undoLastSettle()).toBe(true)
    await vi.waitFor(() => expect(settledNow()).toEqual([]))
  })
})

describe('on screen, where the stack shows the one card in front', () => {
  const picked = ['a', 'b', 'c'].map(id => chat(id))
  const card = () => document.querySelector<HTMLElement>('[data-stack-active="true"]')

  const front = () => {
    const shown = card()

    return (
      shown && {
        says: within(shown).getByRole('status').querySelector('p')!.textContent,
        undo: within(shown).queryByText('Undo') !== null
      }
    )
  }

  const later = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
  /** A click where the Undo of the card in front is, if it has one. */
  const undo = () => act(async () => void (card() && within(card()!).queryByText('Undo')?.click()))
  const failed = '1 could not be settled. Try again.'

  const SAYS = {
    fails: (count: number) => `${count} could not be settled. Try again.`,
    'is refused': (count: number) => `${count} changed since, left as is.`,
    settles: (count: number) => `Settled ${count} ${count === 1 ? 'chat' : 'chats'}.`
  }

  /** Begin to settle these chats. What comes of it is known once the gateway answers. */
  const begin = (
    rows: Chat[],
    outcome: keyof typeof SAYS,
    does: (rows: Chat[]) => Promise<unknown> = chosen => settleChats(chosen, copy)
  ) => {
    const [answer, before, asked] = [deferred<void>(), saving, new Set(ids(rows))]
    saving = id => before(id) ?? (asked.delete(id) ? answer.promise : undefined)

    if (outcome === 'fails') {
      refused.push(...ids(rows))
    } else if (outcome === 'is refused') {
      rows.forEach(row => server.change(row.id, { said: 1 }))
    }

    const acting = does(rows)

    const answered = () =>
      act(async () => {
        answer.resolve()
        await acting
      })

    return { answered, notice: { says: SAYS[outcome](rows.length), undo: outcome === 'settles' } }
  }

  /** All that comes in front, in turn: what failed stays there until it is closed, and the rest goes by itself. */
  const inFront = async () => {
    const seen = []

    for (let shown = front(); shown && seen.length < 5; shown = front()) {
      seen.push(shown)
      const [{ action, id, kind }] = $notifications.get()

      if (kind === 'warning' && !action) {
        await act(async () => dismissNotification(id))
      }

      for (let seconds = 0; seconds < 8 && front()?.says === shown.says; seconds += 1) {
        await later(1_000)
      }
    }

    return seen
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW * 1000 })
    stubResizeObserver()
    chats = picked
    render(createElement(NotificationStack))
  })

  afterEach(cleanup)

  it('the Undo of the next action is in front of what failed before it, and what is left of that is there again after it', async () => {
    refused = ['b', 'c']
    await act(() => settleChats(picked, copy))
    expect(front()).toEqual({ says: 'Settled 1 chat. 2 could not be settled. Try again.', undo: true })

    refused = []
    await act(() => settleChats([picked[1]], copy))
    expect(front()).toEqual({ says: 'Settled 1 chat.', undo: true })

    await later(8_000)
    expect(front()).toEqual({ says: `Settled 1 chat. ${failed}`, undo: false })
  })

  it.each([
    { does: settleChats, done: 'Settled 1 chat.', not: failed },
    { does: reopenPicked, done: 'Reopened 1 chat.', not: '1 could not be reopened. Try again.' }
  ])('$not is not said again once a second try went through', async ({ does, done, not }) => {
    refused = ['a']
    server.change('a', { settledAt: does === reopenPicked ? NOW - 60 : null })
    const [row] = listed()
    await act(async () => void (await does([row], copy)))
    expect(front()).toEqual({ says: not, undo: false })

    refused = []
    await act(async () => void (await does([row], copy)))
    expect(await inFront()).toEqual([{ says: done, undo: true }])
  })

  it.each([
    { meanwhile: () => act(() => settleChats([picked[0]], copy)), says: ['Settled 1 chat.'], what: 'a second try' },
    {
      meanwhile: async () => {
        await act(() => settleChats([picked[0]], copy))
        await undo()
      },
      says: [],
      what: 'a second try that was taken back'
    },
    {
      meanwhile: async () => {
        server.change('a', { settledAt: NOW })
        act(() => $settledSessions.set(listed()))
      },
      says: ['Settled 2 chats.'],
      what: 'another window'
    }
  ])(
    'what failed late is not said at all where $what settled the chat before its turn',
    async ({ meanwhile, says }) => {
      const older = begin(picked.slice(0, 1), 'fails')
      const newer = begin(picked.slice(1), 'settles')
      await newer.answered()
      await older.answered()

      refused = []
      await meanwhile()
      expect((await inFront()).map(shown => shown.says)).toEqual(says)
    }
  )

  it('what failed on a gateway that is not the active one by then is said, though that has settled a chat of the same id', async () => {
    setApiRequestConnection('laptop')
    const older = begin(picked.slice(0, 1), 'fails')
    const newer = begin(picked.slice(1), 'settles')
    await newer.answered()
    await older.answered()

    act(() => {
      setApiRequestConnection('studio')
      $settledSessions.set([...$settledSessions.get(), { ...picked[0], settle_revision: 1, settled_at: NOW }])
    })
    expect(await inFront()).toEqual([newer.notice, older.notice])
  })

  it.each([
    { outcome: 'is refused', settled: [], what: 'each of them, one after the other' },
    { outcome: 'fails', settled: ['a'], what: 'only the one that is so by then' }
  ] as const)('of two older actions that wait for their turn it says $what', async ({ outcome, settled }) => {
    chats = [...picked, chat('d')]
    const waiting = [begin(chats.slice(0, 1), outcome), begin(chats.slice(1, 3), outcome)]
    const last = begin(chats.slice(3), 'settles')

    for (const action of [last, ...waiting]) {
      await action.answered()
    }

    settled.forEach(id => server.change(id, { settledAt: NOW }))
    act(() => $settledSessions.set(listed()))
    expect(await inFront()).toEqual([last, ...waiting.slice(settled.length)].map(action => action.notice))
  })

  it('that an older action settled a chat is not said once the newer notice is over, when the chat may be open again', async () => {
    const older = begin(picked.slice(0, 1), 'settles')
    const newer = begin(picked.slice(1), 'settles')
    await newer.answered()
    await older.answered()

    server.change('a', { said: 1 })
    act(() => $sessions.set(listed()))
    expect(await inFront()).toEqual([newer.notice])
  })

  it.each([
    { left: ['a', 'b', 'c'], over: () => later(8_000), what: 'its eight seconds' },
    {
      left: ['a', 'b'],
      over: async () => {
        await undo()
        await undo()
      },
      what: 'a double click on it'
    },
    { left: ['a', 'b'], over: () => act(async () => void [undoLastSettle(), undoLastSettle()]), what: 'its shortcut' }
  ])('no older Undo comes after that of the last action, be it over by $what', async ({ left, over }) => {
    const [first, second, last] = picked.map(row => begin([row], 'settles'))

    for (const action of [last, second, first]) {
      await action.answered()
      expect(front()).toEqual(last.notice)
    }

    await over()
    expect(front()).toBeNull()
    expect(undoLastSettle()).toBe(false)
    expect(settledNow()).toEqual(left)
  })

  /** As a chat's own row does it, where the strip has the same chat under way: another write than that one. */
  const byItsRow = ([row]: Chat[]) => settleChat(row, copy, { unpins: true })

  it.each([
    { does: undefined, what: 'the same way, which is the same write', writes: 1 },
    { does: byItsRow, what: 'by its row, which then has nothing to do', writes: 2 }
  ])(
    'settling a chat once more before the gateway has answered, $what, takes no Undo away',
    async ({ does, writes }) => {
      const first = begin(picked.slice(0, 1), 'settles')
      const again = begin(picked.slice(0, 1), 'settles', does)
      await first.answered()
      await again.answered()
      expect(server.writes).toHaveLength(writes)
      expect(await inFront()).toEqual([first.notice])
    }
  )

  it('that a chat could not be settled is over as the first try goes through after all', async () => {
    const [slow, second] = [begin(picked.slice(0, 1), 'settles'), begin(picked.slice(0, 1), 'fails', byItsRow)]
    await second.answered()
    expect(front()).toEqual(second.notice)

    refused = []
    await slow.answered()
    expect(settledNow()).toEqual(['a'])
    expect(front()).toBeNull()
  })

  it('the Undo of the next action is not covered by what failed late, which comes once it cannot be used any more', async () => {
    const older = begin(picked.slice(0, 1), 'fails')
    const newer = begin(picked.slice(1), 'settles')
    await newer.answered()
    await later(1_000)
    await older.answered()

    await later(6_900)
    expect(front()).toEqual(newer.notice)
    await later(100)
    expect(front()).toEqual(older.notice)
  })

  it('what failed late comes as that Undo is used too, and does not go with its card', async () => {
    const older = begin(picked.slice(0, 1), 'fails')
    refused.push('c')
    await act(() => settleChats(picked.slice(1), copy))
    await older.answered()
    expect(front()).toEqual({ says: `Settled 1 chat. ${failed}`, undo: true })

    await act(async () => within(card()!).getByText('Undo').click())
    expect(settledNow()).toEqual([])
    expect(await inFront()).toEqual([older.notice])
  })

  // Which of the two notices are in front, one after the other, where the older action is answered first and where last.
  describe.each([
    ['settles', 'settles', { first: ['newer'], last: ['newer'] }],
    ['settles', 'fails', { first: ['newer', 'older'], last: ['newer'] }],
    ['settles', 'is refused', { first: ['newer', 'older'], last: ['newer'] }],
    ['fails', 'settles', { first: ['newer', 'older'], last: ['newer', 'older'] }],
    ['fails', 'fails', { first: ['newer', 'older'], last: ['older', 'newer'] }],
    ['fails', 'is refused', { first: ['newer', 'older'], last: ['newer', 'older'] }],
    ['is refused', 'settles', { first: ['newer'], last: ['newer', 'older'] }],
    ['is refused', 'fails', { first: ['newer'], last: ['older', 'newer'] }],
    ['is refused', 'is refused', { first: ['newer'], last: ['newer', 'older'] }]
  ] as const)('an action %s, and a newer one %s', (older, newer, inTurn) => {
    it.each(['first', 'last'] as const)('with the older one answered %s', async place => {
      const actions = { older: begin(picked.slice(0, 1), older), ...{ newer: begin(picked.slice(1), newer) } }

      for (const which of place === 'first' ? (['older', 'newer'] as const) : (['newer', 'older'] as const)) {
        await actions[which].answered()
      }

      expect(await inFront()).toEqual(inTurn[place].map(which => actions[which].notice))
    })
  })

  it('is in front of every failure there was, also where the one in front was closed', async () => {
    refused = ['a', 'b']
    await act(() => settleChat(picked[0], copy))
    await act(() => settleChats(picked.slice(0, 2), copy))
    expect(front()).toEqual({ says: '2 could not be settled. Try again.', undo: false })

    act(() => dismissNotification($notifications.get()[0].id))
    expect(front()).toEqual({ says: failed, undo: false })

    await act(() => settleChats([picked[2]], copy))
    expect(front()).toEqual({ says: 'Settled 1 chat.', undo: true })
  })

  it.each([
    {
      says: '“b” is still running or waiting for you.',
      settle: async () => void (await settleChat(picked[1], copy)),
      what: 'one chat, left alone'
    },
    {
      says: '1 still running or waiting for you. 1 pinned, left as is.',
      settle: async () => void (await settleChats(picked.slice(1), copy)),
      what: 'several, all left alone'
    }
  ])('$what, says so in front of the settle before it, whose Undo is there again for its rest', async refusal => {
    await act(() => settleChats([picked[0]], copy))
    publishSessionState('runtime-b', { ...createClientSessionState('b'), busy: true })
    server.change('c', { pinned: true })
    await later(1_000)
    await act(refusal.settle)
    expect(front()).toEqual({ says: refusal.says, undo: false })

    await later(5_000)
    expect(front()).toEqual({ says: 'Settled 1 chat.', undo: true })

    await later(2_000)
    expect(messages()).toEqual([])
  })
})

describe.each([
  { filed: 'by hand', where: { project_id: 'web' } },
  { filed: 'by its folder', where: { cwd: '/work/site/docs', project_id: null } }
])('a chat filed $filed in a project whose older pages are loaded', ({ where }) => {
  const many = Array.from({ length: 80 }, (_, n) =>
    chat(`c-${n}`, { ...where, last_active: NOW - 1_000 - n, message_count: 1 })
  )
  const at = (...places: number[]) => places.map(n => many[n])
  const pages = () => $portalProjectSessions.get()[portalProjectCacheKey(mine, 'web')]
  const loaded = () => pages().sessions!.map(row => row.id)
  const inPlace = (...gone: number[]) => many.slice(0, 75).flatMap((row, n) => (gone.includes(n) ? [] : [row.id]))
  /** What the gateway waits for before it sends the chats it was asked for. */
  let sending: () => Promise<unknown> = async () => {}

  /** The gateway's own pages: the open chats as they were when it was asked, 25 at a time, the latest first. */
  const paged = async (_connection: unknown, _profile: string, method: string, params: Record<string, unknown>) => {
    if (method === 'projects.list') {
      return { projects: [{ created_at: 1, folders: [{ path: '/work/site' }], id: 'web', name: 'Website' }] }
    }

    if (method !== 'projects.tree' && method !== 'projects.project_sessions') {
      return {}
    }

    const open = listed().filter(row => !row.settled_at)
    const rest = open.filter(row => row.last_active! < Number(params.cursor ?? Infinity))
    const rows = rest.slice(0, 25)
    const node = {
      hasMore: rest.length > 25,
      id: 'web',
      nextCursor: rest.length > 25 ? `${rows.at(-1)!.last_active}` : null,
      previewSessions: rows,
      repos: [{ groups: [{ sessions: rows }] }],
      sessionCount: open.length,
      sessionIds: rows.map(row => row.id)
    }

    await sending()

    return method === 'projects.tree' ? { projects: [node] } : { project: node }
  }

  /** Settle a chat while what `ask` asks the gateway for is still on its way. */
  const settleDuring = async (ask: () => unknown, place: number) => {
    const answer = deferred<void>()
    const asked = vi.fn(() => answer.promise)
    sending = asked
    const asking = ask()
    await vi.waitFor(() => expect(asked).toHaveBeenCalled())
    await settleChats(at(place), copy)
    answer.resolve()
    await asking
  }

  /** Every read an action set off is through, and one more after them. */
  const readAgain = async () => {
    await syncPortalAgentProjects(mine)
    await syncPortalAgentProjects(mine)
  }

  beforeEach(async () => {
    sending = async () => {}
    chats = many
    $portalAgentProjects.set({
      [agentSidebarKey(mine)]: { projects: [{ ...project, folders: ['/work/site'] }], sessionProject: {} }
    })
    gateway.request.mockImplementation(paged)
    await syncPortalAgentProjects(mine)
    await loadMorePortalProjectSessions(mine, 'web')
    await loadMorePortalProjectSessions(mine, 'web')
    expect(loaded()).toEqual(inPlace())
  })

  it('leaves them as they are when it is settled, and is back in its place by Undo', async () => {
    await settleChats(at(60, 70), copy)
    await readAgain()
    expect(loaded()).toEqual(inPlace(60, 70))
    expect(pages().sessionCount).toBe(78)

    press()
    await vi.waitFor(() => expect(settledNow()).toEqual([]))
    await vi.waitFor(() => expect(loaded()).toEqual(inPlace()))
    await readAgain()
    expect(loaded()).toEqual(inPlace())
    expect(pages().sessionCount).toBe(80)
  })

  it('leaves them where another is settled before the project was read again for the first', async () => {
    await settleDuring(() => settleChats(at(60), copy), 61)
    await readAgain()
    expect(loaded()).toEqual(inPlace(60, 61))
  })

  it('leaves them where it is on none of them, as a search finds it', async () => {
    await settleChats(at(78), copy)
    await readAgain()
    expect(loaded()).toEqual(inPlace())
  })

  describe('in another window', () => {
    const reread = (id: string) =>
      applySessionsChangeDelta(
        [
          {
            connectionId: 'local',
            deletedIds: new Set(),
            fullRefresh: false,
            profile: 'default',
            sessionIds: new Set([id]),
            treeChanged: true
          }
        ],
        'local'
      )

    it('leaves them too', async () => {
      server.change('c-60', { settledAt: NOW })
      await reread('c-60')
      await readAgain()
      expect(loaded()).toEqual(inPlace(60))

      server.change('c-60', { settledAt: null })
      await reread('c-60')
      await readAgain()
      expect(loaded()).toEqual(expect.arrayContaining(inPlace(60)))
    })

    it('leaves them, and has none of them read again, where it is on none of them', async () => {
      server.change('c-78', { settledAt: NOW })
      expect((await reread('c-78')).stalePortalProjects).toEqual([])
    })
  })

  it('a further page that was on its way is there all the same', async () => {
    await settleDuring(() => loadMorePortalProjectSessions(mine, 'web'), 60)
    await vi.waitFor(() => expect(pages()).toMatchObject({ hasMore: false, loading: false, loadingMore: false }))
    expect(loaded()).toEqual(many.flatMap((row, n) => (n === 60 ? [] : [row.id])))
  })

  it('a project that was being opened opens all the same, though the tree of projects cannot be read', async () => {
    const answer = gateway.request.getMockImplementation()!
    gateway.request.mockImplementation(async (connection, profile, method, params) => {
      if (method === 'projects.tree') {
        throw new Error('timed out')
      }

      return answer(connection, profile, method, params)
    })
    $portalProjectSessions.set({})
    await settleDuring(() => fetchPortalProjectSessions(mine, 'web'), 3)
    await vi.waitFor(() => expect(pages()).toMatchObject({ loading: false, sessionCount: 79 }))
    expect(loaded()).toEqual(inPlace(3).slice(0, 25))
  })
})
