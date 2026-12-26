/** The live poll is about the agent of the open chat. The Inbox has Finished chats of every agent it lists. */
import { JsonRpcGatewayError } from '@hermes/shared'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createClientSessionState } from '@/lib/chat-runtime'
import { $inboxSidebarChoice, setInboxSidebar } from '@/store/chat-inbox'
import { noteGatewaySocketState } from '@/store/gateway-socket-states'
import { $inboxOutcomes, $shownOutcomes, rowOutcome } from '@/store/inbox-outcomes'
import { $sessionsChangeTick } from '@/store/live-sync'
import { $selectedStoredSessionId, $sessions } from '@/store/session'
import { clearAllSessionStates, publishSessionState } from '@/store/session-states'
import { makeSessionInfo } from '@/test/session-info'
import type { SessionInfo } from '@/types/hermes'

import { resetLiveRuntimeTracking, useBackgroundSync } from './use-background-sync'

const gateway = vi.hoisted(() => ({
  ask: null as unknown as (profile: string) => Promise<unknown>,
  open: null as unknown as (profile: string) => boolean
}))

vi.mock('@/store/gateway', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  gatewayRouteState: (connectionId: null | string, profile: string) => ({
    gateway: null,
    key: `${connectionId ?? 'local'}:${profile}`,
    open: gateway.open(profile)
  }),
  requestGatewayForAgent: async (_connectionId: string, profile: string, method: string) =>
    method === 'session.active_list' ? gateway.ask(profile) : { sessions: [] }
}))

const noop = async () => undefined
const chat = (id: string, extra: Partial<SessionInfo> = {}) =>
  makeSessionInfo({
    connection_id: 'local',
    id,
    message_count: 2,
    profile: 'work',
    runtime_generation: 5,
    runtime_revision: 9,
    unread: true,
    ...extra
  })
const ended = (id: string, turn_outcome = 'completed', turn = 5) => ({
  id,
  session_key: id,
  status: 'idle',
  turn,
  turn_outcome
})
const label = (id: string) => {
  const row = $sessions.get().find(listed => listed.id === id)

  return row && rowOutcome($shownOutcomes.get(), row)
}

/** What each agent's gateway says of its chats, and which agents were asked besides the one on screen. */
let answers: Record<string, () => unknown[] | Promise<unknown[]>>
let asked: string[]
let away: Set<string>

const settle = () => act(async () => new Promise<void>(resolve => setTimeout(resolve)))
const list = async (...rows: SessionInfo[]) => {
  act(() => $sessions.set(rows))
  await settle()
}
const socketsMove = async (change: () => void) => {
  change()
  act(noteGatewaySocketState)
  await settle()
}

async function pollAgain() {
  act(() => $sessionsChangeTick.set($sessionsChangeTick.get() + 1))
  await settle()
}

/** The window, on an agent that has a chat of its own open. */
async function mount() {
  const poll = vi.fn(async () => ({ sessions: await (answers.default ?? (() => []))() }))
  renderHook(() =>
    useBackgroundSync({
      activeConnectionId: 'local',
      activeGatewayProfile: 'default',
      activeIsMessaging: false,
      activeSessionId: null,
      activeStoredSessionId: null,
      freshDraftReady: false,
      gatewayState: 'open',
      refreshActiveTranscript: noop,
      refreshCronJobs: noop,
      refreshCurrentModel: noop,
      refreshHermesConfig: noop,
      refreshMessagingSessions: noop,
      refreshSessions: noop,
      requestGateway: poll as never,
      updateSessionState: vi.fn()
    })
  )
  await settle()

  return poll
}

beforeEach(() => {
  setInboxSidebar(true)
  answers = {}
  asked = []
  away = new Set()
  gateway.open = profile => !away.has(profile)
  gateway.ask = async profile => {
    asked.push(profile)

    return { sessions: await (answers[profile] ?? (() => []))() }
  }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  $inboxSidebarChoice.set(null)
  $sessions.set([])
  $selectedStoredSessionId.set(null)
  $inboxOutcomes.set({})
  clearAllSessionStates()
  resetLiveRuntimeTracking()
})

it('an unread chat of an agent that is not on screen has its label too, once its gateway has told of its last turn', async () => {
  answers.work = () => [ended('done'), ended('broken', 'failed'), ended('stopped', 'interrupted')]
  await mount()
  await list(chat('done'), chat('broken'), chat('stopped'), chat('seen', { unread: false }))

  expect(['done', 'broken', 'stopped', 'seen'].map(label)).toEqual(['finished', 'failed', undefined, undefined])
  expect(asked).toEqual(['work'])
})

describe('its gateway is asked once', () => {
  it('and again only for an unread chat that it was not asked about', async () => {
    answers.work = () => [ended('done')]
    await mount()
    await list(chat('done'), chat('silent'))
    await pollAgain()
    await list(chat('done'), chat('silent'))
    expect(asked).toEqual(['work'])

    await list(chat('done'), chat('silent'), chat('another'))
    expect(asked).toEqual(['work', 'work'])
  })

  it('and again as a turn ends that was running then, or that came after it', async () => {
    answers.work = () => [{ id: 'busy', session_key: 'busy', status: 'working', turn: 5 }]
    await mount()
    await list(chat('busy'))
    expect([label('busy'), asked]).toEqual([undefined, ['work']])

    answers.work = () => [ended('busy')]
    await list(chat('busy', { runtime_revision: 10 }))
    expect([label('busy'), asked]).toEqual(['finished', ['work', 'work']])

    // Read here, it has nothing to ask about until its next turn.
    vi.spyOn(window.document, 'hasFocus').mockReturnValue(true)
    act(() => $selectedStoredSessionId.set('busy'))
    act(() => $selectedStoredSessionId.set(null))
    await list(chat('busy', { runtime_revision: 10 }))
    expect([label('busy'), asked.length]).toEqual([undefined, 2])

    answers.work = () => [ended('busy', 'failed', 6)]
    await list(chat('busy', { runtime_generation: 6, runtime_revision: 11 }))
    expect([label('busy'), asked.length]).toEqual(['failed', 3])

    // Its label is of the turn before, until its gateway has told of this one.
    answers.work = () => [ended('busy', 'completed', 7)]
    await list(chat('busy', { runtime_generation: 7, runtime_revision: 13 }))
    expect([label('busy'), asked.length]).toEqual(['finished', 4])
  })

  it('and what it says of the chats that were read in another app gives them no label', async () => {
    answers.work = () => [ended('done'), ended('seen')]
    await mount()
    const seen = { last_read_at: 100, unread: false }
    await list(chat('done'), chat('seen', { ...seen, unread: true }))
    expect(label('seen')).toBe('finished')
    await list(chat('done'), chat('seen', { ...seen, last_read_at: 200 }))

    // Another turn of it, read there as well, is told of along with a chat that is asked about.
    answers.work = () => [ended('done'), ended('seen', 'completed', 6), ended('new')]
    const again = chat('seen', { ...seen, last_read_at: 300, runtime_generation: 6 })
    await list(chat('done'), again, chat('new'))
    expect([label('new'), label('seen')]).toEqual(['finished', undefined])

    // Marked unread there, it has the label of that turn, which nobody here had told of.
    answers.work = () => [ended('done'), ended('seen', 'failed', 6), ended('new')]
    await list(chat('done'), { ...again, last_read_at: 0, unread: true }, chat('new'))
    expect([label('seen'), asked.length]).toEqual(['failed', 3])
  })

  it.each([
    ['cannot say', () => Promise.reject(new JsonRpcGatewayError('Method not found', { code: -32601 }))],
    ['fails', () => Promise.reject(new Error('timed out'))]
  ])('also where it %s, until it has been away and is back', async (_what, answer) => {
    answers.work = answer
    await mount()
    await list(chat('done'))
    await pollAgain()
    await list(chat('done'))
    expect(asked).toEqual(['work'])

    answers.work = () => [ended('done')]
    await socketsMove(() => void ['work', 'default'].forEach(profile => away.add(profile)))
    expect(asked).toEqual(['work'])
    await socketsMove(() => away.clear())
    expect([label('done'), asked]).toEqual(['finished', ['work', 'work']])
  })
})

it('no gateway is dialed for it: one that is not connected is asked when it is', async () => {
  answers.work = () => [ended('done')]
  away.add('work')
  await mount()
  await list(chat('done'))
  expect(asked).toEqual([])

  await socketsMove(() => away.clear())
  expect([label('done'), asked]).toEqual(['finished', ['work']])

  // Its own socket was there for a moment only, on a gateway that is connected all along.
  await list(chat('done'), chat('silent'))
  asked = []
  await socketsMove(() => away.add('work'))
  await socketsMove(() => away.clear())
  expect(asked).toEqual([])
})

it('only a few gateways are asked at once, and the others after them', async () => {
  const agents = Array.from({ length: 10 }, (_, at) => `agent-${at}`)
  const waiting: (() => void)[] = []
  let most = 0

  for (const agent of agents) {
    answers[agent] = () =>
      new Promise(resolve => {
        waiting.push(() => resolve([ended(agent)]))
        most = Math.max(most, waiting.length)
      })
  }

  await mount()
  await list(...agents.map(agent => chat(agent, { profile: agent })))

  while (waiting.length > 0) {
    waiting.shift()?.()
    await settle()
  }

  expect(most).toBeLessThanOrEqual(4)
  expect(asked.toSorted()).toEqual(agents)
  expect(agents.map(label)).toEqual(agents.map(() => 'finished'))
})

it.each<[string, () => void]>([
  ['the agent has no unread chat', () => $sessions.set([chat('done', { unread: false })])],
  ['the only one has its label', () => $sessions.set([chat('told')])],
  ['the only one is of a messaging app', () => $sessions.set([chat('done', { source: 'telegram' })])],
  [
    'the only one runs in this window, which hears of its end',
    () => {
      publishSessionState('done', { ...createClientSessionState('done'), busy: true })
      $sessions.set([chat('done')])
    }
  ],
  [
    'the Inbox is off',
    () => {
      setInboxSidebar(false)
      $sessions.set([chat('done')])
    }
  ]
])('nobody is asked where %s', async (_why, arrange) => {
  answers.work = () => [ended('told'), ended('done')]
  await mount()
  await list(chat('told'))
  asked = []
  act(arrange)
  await settle()
  await pollAgain()
  expect(asked).toEqual([])
})

it('the agent on screen is asked by the poll alone', async () => {
  answers.default = () => [ended('own')]
  const poll = await mount()
  await list(chat('own', { profile: 'default' }), chat('silent', { profile: 'default' }))
  expect([label('own'), asked, poll.mock.calls.length]).toEqual(['finished', [], 1])
})
