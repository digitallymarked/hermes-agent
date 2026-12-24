import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { setApiRequestConnection } from '@/api/client'
import { createClientSessionState } from '@/lib/chat-runtime'
import { makeSessionInfo } from '@/test/session-info'

import { $sessions } from './session'
import {
  $settledHasMore,
  $settledSessionKeys,
  $settledSessions,
  $shelvedSessions,
  forgetSettledSession,
  listEverySettledSession,
  loadMoreSettledSessions,
  loadSettledSessions,
  settledKey,
  settleSessions,
  unsettleSessions
} from './session-settled'
import { clearAllSessionStates, publishSessionState } from './session-states'

interface ApiRequest {
  body?: Record<string, unknown>
  connectionId?: string
  method?: string
  path: string
}

const NOW = 1_800_000_000
const row = (id: string, overrides = {}) =>
  makeSessionInfo({ id, last_active: NOW - 500, profile: 'default', started_at: NOW - 900, title: id, ...overrides })

const setRunning = (id: string, busy: boolean) =>
  publishSessionState(`runtime-${id}`, { ...createClientSessionState(id), busy })

const patches = vi.fn<(id: string, body: Record<string, unknown>) => void>()
let patchedOn: (string | undefined)[] = []
let refused: Record<string, string> = {}
let shelf: ReturnType<typeof row>[] = []

async function backend({ body, connectionId, method, path }: ApiRequest): Promise<unknown> {
  const url = new URL(path, 'http://backend')
  const id = url.pathname.split('/')[3] ?? ''

  if (url.pathname.endsWith('/mutation-snapshot')) {
    return { exists: true, runtime_generation: 0, runtime_revision: 0, session_id: id }
  }

  if (method === 'PATCH') {
    if (refused[id]) {
      throw new Error(refused[id])
    }

    patches(id, body ?? {})
    patchedOn.push(connectionId)

    return { ok: true }
  }

  const limit = Number(url.searchParams.get('limit'))
  const offset = Number(url.searchParams.get('offset'))

  return { errors: [], limit, offset, sessions: shelf.slice(offset, offset + limit), total: shelf.length }
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW * 1000, toFake: ['Date'] })
  vi.stubGlobal('window', { hermesDesktop: { api: backend } })
  setApiRequestConnection(null)
  patches.mockClear()
  patchedOn = []
  refused = {}
  shelf = []
  clearAllSessionStates()
  $sessions.set([])
  $settledSessions.set([])
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('settles every idle chat of a batch and reports the ones it left alone', async () => {
  $sessions.set([row('running')])
  setRunning('running', true)
  refused = { broken: '500: Internal Server Error', busy: '409: {"detail":"session_busy"}' }

  const outcome = await settleSessions(
    ['a', 'b', 'running', 'busy', 'broken'].map(id => row(id)).concat(row('kept', { pinned: true })),
    { keepPinned: true }
  )

  expect(outcome.settled.map(chat => chat.id)).toEqual(['a', 'b'])
  expect(outcome.live.map(chat => chat.id)).toEqual(['running', 'busy'])
  expect(outcome.pinned.map(chat => chat.id)).toEqual(['kept'])
  expect(outcome.failed.map(chat => chat.id)).toEqual(['broken'])
  expect(patches.mock.calls.map(([id]) => id).sort()).toEqual(['a', 'b'])
  expect($settledSessionKeys.get()).toEqual(new Set([settledKey(row('a')), settledKey(row('b'))]))
})

it('brings a settled chat back as soon as it runs, and keeps it back once the turn ends', async () => {
  await settleSessions([row('chat')])
  $sessions.set([row('chat')])
  expect($settledSessionKeys.get().has(settledKey(row('chat')))).toBe(true)

  setRunning('chat', true)
  expect($settledSessionKeys.get().has(settledKey(row('chat')))).toBe(false)

  $sessions.set([row('chat', { last_active: NOW + 5 })])
  setRunning('chat', false)
  expect($settledSessionKeys.get().has(settledKey(row('chat')))).toBe(false)
})

it.each([{ profile: 'work' }, { connection_id: 'studio' }])(
  'activity in the same-id chat of %o does not bring a settled chat back',
  async owner => {
    await settleSessions([row('chat')])
    $sessions.set([row('chat', { ...owner, last_active: NOW + 5 })])

    expect($shelvedSessions.get().map(chat => chat.profile)).toEqual(['default'])
  }
)

it('a settled chat stays with the connection it was read from when another one is picked', async () => {
  setApiRequestConnection('laptop')
  await settleSessions([row('chat')])
  setApiRequestConnection('studio')
  await unsettleSessions($shelvedSessions.get())

  expect(patchedOn).toEqual(['laptop', 'laptop'])
})

it('drops a shelf read that a connection change overtook', async () => {
  setApiRequestConnection('laptop')
  shelf = [row('theirs', { settled_at: NOW - 10 })]
  const load = loadSettledSessions()
  setApiRequestConnection('studio')
  await load

  expect($settledSessions.get()).toEqual([])
})

it('reopening lists the chat again before the next refresh', async () => {
  await settleSessions([row('chat')])
  const failed = await unsettleSessions($shelvedSessions.get())

  expect(failed).toEqual([])
  expect(patches).toHaveBeenLastCalledWith('chat', expect.objectContaining({ settled: false }))
  expect($shelvedSessions.get()).toEqual([])
  expect($sessions.get().map(chat => chat.id)).toEqual(['chat'])
})

it('keeps a chat settled when reopening it fails', async () => {
  await settleSessions([row('chat')])
  refused = { chat: '500: Internal Server Error' }

  expect((await unsettleSessions($shelvedSessions.get())).map(chat => chat.id)).toEqual(['chat'])
  expect($shelvedSessions.get().map(chat => chat.id)).toEqual(['chat'])
})

it('shows only settled chats when an older backend ignores the filter', async () => {
  shelf = [row('done', { settled_at: NOW - 10 }), row('open'), row('woken', { last_active: NOW, settled_at: NOW - 10 })]
  await loadSettledSessions()

  expect($shelvedSessions.get().map(chat => chat.id)).toEqual(['done'])
})

it('lists by when each chat was settled, so a months-old chat settled now leads', async () => {
  shelf = [row('recent', { settled_at: NOW - 100 }), row('earlier', { settled_at: NOW - 300 })]
  await loadSettledSessions()
  await settleSessions([row('ancient', { last_active: NOW - 9_000_000, started_at: NOW - 9_000_900 })])

  expect($shelvedSessions.get().map(chat => chat.id)).toEqual(['ancient', 'recent', 'earlier'])

  // A reload keeps that order, and chats settled in the same instant keep one order however they arrive.
  const tied = ['b', 'a', 'c'].map(id => row(id, { settled_at: NOW - 200 }))
  shelf = [row('ancient', { last_active: NOW - 9_000_000, settled_at: NOW }), shelf[0], ...tied, shelf[1]]
  await loadSettledSessions()
  const order = $shelvedSessions.get().map(chat => chat.id)
  expect(order).toEqual(['ancient', 'recent', 'a', 'b', 'c', 'earlier'])

  shelf = [shelf[0], shelf[1], ...tied.toReversed(), shelf[5]]
  await loadSettledSessions()
  expect($shelvedSessions.get().map(chat => chat.id)).toEqual(order)

  await unsettleSessions([row('recent')])
  expect($shelvedSessions.get().map(chat => chat.id)).toEqual(['ancient', 'a', 'b', 'c', 'earlier'])
})

it('reaches settled chats past the first page, and keeps them through a reload', async () => {
  shelf = Array.from({ length: 501 }, (_, index) =>
    row(`chat-${index}`, { last_active: NOW - 800, settled_at: NOW - 10 - index })
  )
  await loadSettledSessions()

  expect($shelvedSessions.get()).toHaveLength(500)
  expect($settledHasMore.get()).toBe(true)

  await loadMoreSettledSessions()
  expect($shelvedSessions.get().at(-1)?.id).toBe('chat-500')
  expect($settledHasMore.get()).toBe(false)

  await loadSettledSessions()
  expect($shelvedSessions.get()).toHaveLength(501)
})

it('reads every settled chat for a batch, however few the shelf has loaded', async () => {
  shelf = Array.from({ length: 501 }, (_, index) =>
    row(`chat-${index}`, { last_active: NOW - 800, settled_at: NOW - 10 - index })
  )
  shelf.push(row('open'))

  expect((await listEverySettledSession()).map(chat => chat.id)).toEqual(shelf.slice(0, 501).map(chat => chat.id))
})

it('a chat that was pinned leaves the shelf', async () => {
  await settleSessions([row('chat')])
  forgetSettledSession(row('chat'))

  expect($settledSessionKeys.get().size).toBe(0)
})
