/** The live poll is about the agent of the open chat. The Inbox has Finished chats of every agent it lists. */
import { JsonRpcGatewayError } from '@hermes/shared'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { NO_PANE_GROUP } from '@/components/pane-shell/pane-visibility'
import { createClientSessionState } from '@/lib/chat-runtime'
import { $inboxSidebarChoice, setInboxSidebar } from '@/store/chat-inbox'
import { noteGatewaySocketState } from '@/store/gateway-socket-states'
import { $inboxOutcomes, $shownOutcomes, noteTurnEnded, rowOutcome } from '@/store/inbox-outcomes'
import { isUnderWay } from '@/store/inbox-turns'
import { $sessionsChangeTick, notifySessionsChanged } from '@/store/live-sync'
import { $selectedStoredSessionId, $sessions, $unreadFinishedSessionIds } from '@/store/session'
import { $sessionDotStateById, rowDotState } from '@/store/session-dot-state'
import { showChat } from '@/store/session-focus'
import {
  $sessionStates,
  clearAllSessionStates,
  publishSessionState,
  recordSessionEventScope
} from '@/store/session-states'
import { $unreadFinishedMarkers } from '@/store/session-unread'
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
const ended = (id: string, turn_outcome = 'completed', turn = 5, runtime_revision = 9) => ({
  id,
  runtime_generation: turn,
  runtime_revision,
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

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const settle = () => (vi.isFakeTimers() ? pass(0) : act(async () => new Promise<void>(resolve => setTimeout(resolve))))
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
  $unreadFinishedMarkers.set({})
  $unreadFinishedSessionIds.set([])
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
    act(() => showChat(NO_PANE_GROUP, { id: 'busy', readable: true }))
    act(() => showChat(NO_PANE_GROUP))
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
    await list(chat('done'), chat('seen', { last_read_at: 100 }))
    expect(label('seen')).toBe('finished')
    await list(chat('done'), chat('seen', { last_read_at: 200, runtime_revision: 10, unread: false }))
    expect(label('seen')).toBeUndefined()

    // Another turn of it, read there as well, is told of along with a chat that is asked about.
    answers.work = () => [ended('done'), ended('seen', 'failed', 6, 12), ended('new')]
    const again = { last_read_at: 300, runtime_generation: 6, runtime_revision: 12, unread: false }
    await list(chat('done'), chat('seen', again), chat('new'))
    expect([label('new'), label('seen')]).toEqual(['finished', undefined])

    // Marked unread there, it has the label of that turn.
    await list(
      chat('done'),
      chat('seen', { ...again, last_read_at: 0, runtime_revision: 13, unread: true }),
      chat('new')
    )
    expect([label('seen'), asked.length]).toEqual(['failed', 2])
  })

  it('and asked whether a chat was read before its last turn ended, where its list cannot say', async () => {
    const own = chat('late', { last_read_at: 100, unread: false })
    await mount()
    await list(own)
    act(() => noteTurnEnded({ kind: 'failed', runtimeId: 'late', storedSessionId: 'late', turn: 6 }))
    const listed = { last_read_at: 200, runtime_generation: 6, unread: false }
    await list({ ...own, ...listed, runtime_revision: 10 })
    expect([label('late'), asked]).toEqual(['failed', ['work']])

    // It ended later than that, and now a list has it as read since.
    answers.work = () => [ended('late', 'failed', 6, 11)]
    await list({ ...own, ...listed, last_read_at: 300, runtime_revision: 12 })
    expect([label('late'), asked]).toEqual([undefined, ['work', 'work']])
  })

  it('also where it cannot say, until it has been away and is back', async () => {
    answers.work = () => Promise.reject(new JsonRpcGatewayError('Method not found', { code: -32601 }))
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

/** A turn ends some time after its last message, and no row tells of that. */
describe('a gateway that cannot tell yet how the turn of an unread chat ended', () => {
  const runs = (id: string, status = 'working') => ({ id, session_key: id, status, turn: 5 })
  const refuses = () => Promise.reject(new Error('timed out'))
  let seq = 0
  const news = (profile: string) => {
    const changes = [{ profile, seq: ++seq, session_ids: ['other'] }]
    act(() => notifySessionsChanged({ changes }, { connectionId: 'local' }))
  }

  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it.each([
    ['its turn runs', () => [runs('late')]],
    ['it waits for an answer', () => [runs('late', 'waiting')]],
    ['another one is queued', () => [runs('late', 'starting')]],
    ['the gateway did not answer', refuses]
  ])('is asked again where %s, until it has told', async (_why, first) => {
    answers.work = first
    await mount()
    await list(chat('late'))
    expect([label('late'), asked]).toEqual([undefined, ['work']])

    answers.work = () => [ended('late')]
    await pass(30_000)
    expect(label('late')).toBe('finished')
    asked = []
    await pass(20 * 60_000)
    expect(asked).toEqual([])
  })

  it.each([
    ['runs', 'working', 'working'],
    ['waits for an answer', 'waiting', 'needs-input']
  ])(
    'has a turn that %s say so on its row, and nothing settles the chat until that is over',
    async (_what, status, dot) => {
      const row = chat('late')
      const says = () => [
        rowDotState(row, $sessionDotStateById.get()),
        isUnderWay(row, $sessionDotStateById.get(), new Map())
      ]
      answers.work = () => [runs('late', status), runs('other', status)]
      await mount()
      await list(row, chat('other', { unread: false }))
      expect(says()).toEqual([dot, true])
      // Nobody asks about this one again, so nothing would ever take that off its row.
      expect($sessionStates.get().other).toBeUndefined()

      answers.work = () => [ended('late')]
      news('work')
      await settle()
      expect([says(), label('late')]).toEqual([['unread', false], 'finished'])
    }
  )

  it.each([
    ['', () => {}],
    // Such a one has a socket for each request alone. Of its gateway's news the default agent's tells.
    [', also where that agent has no socket of its own by then', () => void away.add('work')]
  ])('stops saying that a chat waits once it was read and answered in another app%s', async (_also, meanwhile) => {
    const read = { last_read_at: 200, runtime_revision: 10, unread: false }
    const says = () => rowDotState(chat('late'), $sessionDotStateById.get())
    answers.work = () => [runs('late', 'waiting')]
    await mount()
    await list(chat('late', { last_read_at: 100 }))
    await list(chat('late', read))
    await socketsMove(meanwhile)
    expect(says()).toBe('needs-input')

    answers.work = () => [ended('late', 'completed', 5, 11)]
    news('work')
    await settle()
    expect([says(), label('late')]).toEqual(['unread', 'finished'])
    await list(chat('late', { ...read, last_read_at: 300, runtime_revision: 12 }))
    expect(label('late')).toBeUndefined()
  })

  it('stops saying so also where this window had heard an earlier turn of that chat', async () => {
    const says = () => rowDotState(chat('late'), $sessionDotStateById.get())
    recordSessionEventScope({ connectionId: 'local', profile: 'work', session_id: 'late' })
    publishSessionState('late', createClientSessionState('late'))
    answers.work = () => [runs('late', 'waiting')]
    await mount()
    await list(chat('late', { last_read_at: 100 }))
    await list(chat('late', { last_read_at: 200, runtime_revision: 10, unread: false }))
    expect(says()).toBe('needs-input')

    answers.work = () => [ended('late', 'completed', 5, 11)]
    news('work')
    await settle()
    expect([says(), label('late')]).toEqual(['unread', 'finished'])
  })

  it('tells nothing that comes once the Inbox is off', async () => {
    let answer = () => {}
    answers.work = () => new Promise(resolve => (answer = () => resolve([runs('late', 'waiting')])))
    await mount()
    await list(chat('late'))
    expect(asked).toEqual(['work'])

    act(() => setInboxSidebar(false))
    answer()
    await settle()
    expect($sessionStates.get().late).toBeUndefined()
  })

  it('stops saying that a chat waits where its gateway, started anew, has no such turn any more', async () => {
    answers.work = () => [runs('late', 'waiting')]
    await mount()
    await list(chat('late'))
    expect(rowDotState(chat('late'), $sessionDotStateById.get())).toBe('needs-input')

    answers.work = () => []
    await socketsMove(() => void ['work', 'default'].forEach(profile => away.add(profile)))
    await socketsMove(() => away.clear())
    expect([rowDotState(chat('late'), $sessionDotStateById.get()), label('late')]).toEqual(['unread', undefined])
  })

  it('is asked about a chat that the poll had found waiting, once the reader has gone on to another agent', async () => {
    const row = chat('late', { unread: false })
    await mount()
    await list(row)
    // The poll goes to the agent of the open chat.
    act(() => $selectedStoredSessionId.set('late'))
    answers.default = () => [runs('late', 'waiting')]
    await pollAgain()
    expect([rowDotState(row, $sessionDotStateById.get()), asked]).toEqual(['needs-input', []])

    answers = { work: () => [ended('late')] }
    act(() => $selectedStoredSessionId.set(null))
    await settle()
    expect([rowDotState(row, $sessionDotStateById.get()), asked]).toEqual(['unread', ['work']])
  })

  it('is asked after growing pauses, and not for ever', async () => {
    const times: number[] = []
    // Queued. One that runs is checked on besides, as any turn is that the window shows and hears nothing of.
    answers.work = () => {
      times.push(Date.now())

      return [runs('late', 'starting')]
    }
    await mount()
    await list(chat('late'))
    await pass(60 * 60_000)

    const pauses = times.slice(1).map((time, at) => time - times[at])
    expect(pauses.length).toBeGreaterThan(3)
    expect(pauses.length).toBeLessThan(12)
    expect(pauses).toEqual(pauses.toSorted((a, b) => a - b))
    expect(pauses.at(-1)).toBeGreaterThan(60_000)
  })

  it('is asked at once as its connection has news of that agent, also after the last of those pauses', async () => {
    answers.work = () => [runs('late')]
    await mount()
    await list(chat('late'))
    news('home')
    await settle()
    expect(asked).toEqual(['work'])
    news('work')
    await settle()
    expect(asked).toEqual(['work', 'work'])

    await pass(60 * 60_000)
    asked = []
    answers.work = () => [ended('late')]
    news('work')
    await settle()
    expect([label('late'), asked]).toEqual(['finished', ['work']])
    news('work')
    await settle()
    expect(asked).toEqual(['work'])
  })

  it('is asked once more for the news that came while it was answering', async () => {
    let answer = () => {}
    answers.work = () => [runs('late')]
    await mount()
    await list(chat('late'))
    // The next question is a long pause away.
    await pass(2 * 60_000)
    asked = []
    answers.work = () => new Promise(resolve => (answer = () => resolve([runs('late')])))
    news('work')
    await settle()
    news('work')
    await settle()
    expect(asked).toEqual(['work'])

    answers.work = () => [ended('late')]
    answer()
    await settle()
    expect([label('late'), asked]).toEqual(['finished', ['work', 'work']])
  })

  it.each<[string, () => void]>([
    ['was read elsewhere', () => $sessions.set([chat('late', { last_read_at: 200, unread: false })])],
    ['left the list', () => $sessions.set([])],
    ['is not looked at, as the Inbox is off', () => setInboxSidebar(false)]
  ])('is left alone once the chat %s, where its row says of no turn', async (_what, change) => {
    answers.work = () => [runs('late', 'starting')]
    await mount()
    await list(chat('late'))
    asked = []
    act(change)
    news('work')
    await pass(20 * 60_000)
    expect(asked).toEqual([])
  })

  it('takes no label away that is of the very turn it says runs', async () => {
    answers.work = () => [ended('done'), runs('late')]
    await mount()
    await list(chat('done'), chat('late'))
    answers.work = () => [runs('done'), runs('late')]
    await pass(30_000)
    expect(label('done')).toBe('finished')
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
      recordSessionEventScope({ connectionId: 'local', profile: 'work', session_id: 'done' })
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
