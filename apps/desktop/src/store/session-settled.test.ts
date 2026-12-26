import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setApiRequestConnection } from '@/api/client'
import { createClientSessionState } from '@/lib/chat-runtime'
import { deferred } from '@/test/deferred'
import { makeSessionInfo } from '@/test/session-info'
import { settleBackend } from '@/test/settle-backend'

import { isProjectSettled } from './project-settled'
import { $messagingSessions, $sessions, touchSessionActivity } from './session'
import { applySessionsChangeDelta } from './session-delta-patch'
import {
  $settledHasMore,
  $settledSessionKeys,
  $settledSessions,
  $settlingOwners,
  $shelvedSessions,
  forgetSettledSession,
  holdOwners,
  listOpenMessagingChats,
  listSettledChats,
  loadMoreSettledSessions,
  loadSettledSessions,
  resetSettledSessions,
  settledKey,
  settleSessions,
  settlesFor,
  stillStands,
  undoMoves,
  unsettleSessions
} from './session-settled'
import { clearAllSessionStates, publishSessionState, recordSessionEventScope } from './session-states'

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

let server = settleBackend(() => NOW)
let refused: Record<string, string> = {}
/** The chats the gateway can be asked for one by one, apart from what became of them there. */
let stored: ReturnType<typeof row>[] = []
let shelf: ReturnType<typeof row>[] = []
/** What the answer says it left out: `uncovered_connections`, `errors`. */
let coverage: object = {}
/** Holds an answer back until the test lets it go. */
let beforeWrite: (id: string) => Promise<void> | void = () => {}
let beforeRead: () => Promise<void> | void = () => {}

async function backend({ body, connectionId, method, path }: ApiRequest): Promise<unknown> {
  const url = new URL(path, 'http://backend')
  const id = url.pathname.split('/')[3] ?? ''

  if (url.pathname.endsWith('/mutation-snapshot')) {
    return server.snapshot(id)
  }

  if (method === 'PATCH') {
    if (refused[id]) {
      throw new Error(refused[id])
    }

    const receipt = server.patch(id, body ?? {}, connectionId)
    await beforeWrite(id)

    return receipt
  }

  if (url.pathname.startsWith('/api/sessions/')) {
    const { settledAt, settledWith } = server.chat(id)

    return { ...stored.find(chat => chat.id === id), settled_at: settledAt, settled_with: settledWith }
  }

  const limit = Number(url.searchParams.get('limit'))
  const offset = Number(url.searchParams.get('offset'))
  const answer = { errors: [], limit, offset, sessions: shelf.slice(offset, offset + limit), total: shelf.length }
  await beforeRead()

  return { ...answer, ...coverage }
}

const ids = (rows: readonly { id: string }[]) => rows.map(chat => chat.id)
const writtenIds = () => server.writes.map(write => write.id).sort()
const writtenOn = () => server.writes.map(write => write.connectionId)

beforeEach(() => {
  vi.useFakeTimers({ now: NOW * 1000, toFake: ['Date'] })
  vi.stubGlobal('window', { hermesDesktop: { api: backend } })
  setApiRequestConnection(null)
  server = settleBackend(() => Date.now() / 1000)
  refused = {}
  stored = []
  shelf = []
  coverage = {}
  beforeWrite = () => {}
  beforeRead = () => {}
  clearAllSessionStates()
  $sessions.set([])
  $messagingSessions.set([])
  resetSettledSessions()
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
    ['a', 'b', 'running', 'busy', 'broken'].map(id => row(id)).concat(row('kept', { pinned: true }))
  )

  expect(outcome.moved.map(move => move.row.id)).toEqual(['a', 'b'])
  expect(ids(outcome.live)).toEqual(['running', 'busy'])
  expect(ids(outcome.pinned)).toEqual(['kept'])
  expect(ids(outcome.failed)).toEqual(['broken'])
  expect(writtenIds()).toEqual(['a', 'b'])
  expect($settledSessionKeys.get()).toEqual(new Set([settledKey(row('a')), settledKey(row('b'))]))
})

it('leaves a chat as another window left it since it was listed: pinned, archived, or settled already', async () => {
  server.change('kept', { pinned: true })
  server.change('archived', { archived: true })
  server.change('settled', { settledAt: NOW - 60 })
  const outcome = await settleSessions(['kept', 'archived', 'settled', 'mine'].map(id => row(id)))

  expect(server.chat('kept')).toMatchObject({ pinned: true, settledAt: null })
  expect(ids(outcome.pinned)).toEqual(['kept'])
  expect(ids(outcome.changed)).toEqual(['archived'])
  // The other window's settle keeps its own time and is on the shelf there, but is not this batch's to report.
  expect(outcome.moved.map(move => move.row.id)).toEqual(['mine'])
  expect($shelvedSessions.get().map(chat => [chat.id, chat.settled_at])).toEqual([
    ['mine', NOW],
    ['settled', NOW - 60]
  ])
})

it('settles a chat it had to leave pinned once the pin is off', async () => {
  server.change('chat', { pinned: true })
  await settleSessions([row('chat')])
  server.change('chat', { pinned: false })
  await settleSessions([row('chat')])

  expect(server.chat('chat').settledAt).toBe(NOW)
})

it('a settle whose answer was lost offers no way back until it is known, and is then this window’s own', async () => {
  beforeWrite = () => {
    throw new Error('socket hang up')
  }
  const { failed, moved } = await settleSessions([row('chat')])
  expect([ids(failed), moved]).toEqual([['chat'], []])

  beforeWrite = () => {}
  const again = await settleSessions([row('chat')])
  expect(again.moved.map(move => [move.row.id, move.settledAt])).toEqual([['chat', NOW]])
  expect(writtenIds()).toEqual(['chat'])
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

it('a running chat of the same id under another agent leaves this one settled, and its own row running', async () => {
  const theirs = row('chat', { connection_id: 'studio', profile: 'work' })
  await settleSessions([row('chat')])
  $sessions.set([row('chat'), theirs])
  recordSessionEventScope({ connectionId: 'studio', profile: 'work', session_id: 'runtime-chat' })
  setRunning('chat', true)

  expect($shelvedSessions.get().map(chat => chat.profile)).toEqual(['default'])
  expect($settledSessionKeys.get().has(settledKey(theirs))).toBe(false)

  // Nor is one refused for the other's turn.
  await unsettleSessions($shelvedSessions.get())
  await settleSessions([row('chat')])
  expect(server.chat('chat').settledAt).not.toBeNull()
})

it('a chat that runs is left alone though its gateway knows its agent by another name than its row does', async () => {
  $sessions.set([row('chat')])
  recordSessionEventScope({ connectionId: 'studio', profile: 'work', session_id: 'runtime-chat' })
  setRunning('chat', true)

  expect(ids((await settleSessions([row('chat')])).live)).toEqual(['chat'])
})

it('a settled chat stays with the connection it was read from when another one is picked', async () => {
  setApiRequestConnection('laptop')
  await settleSessions([row('chat')])
  setApiRequestConnection('studio')
  await unsettleSessions($shelvedSessions.get())

  expect(writtenOn()).toEqual(['laptop', 'laptop'])
})

it.each([
  { listed: () => $settledSessions.get(), run: settleSessions, what: 'settle' },
  { listed: () => $sessions.get(), run: unsettleSessions, what: 'reopen' }
])('a batch to $what stays with the connection it began on, though another is picked while it runs', async test => {
  setApiRequestConnection('laptop')
  // More than are written at a time: the last ones wait for their turn.
  const batch = Array.from({ length: 9 }, (_, n) => row(`chat-${n}`))
  const saved = test.run(batch)
  setApiRequestConnection('studio')
  await saved

  expect(writtenOn()).toEqual(batch.map(() => 'laptop'))
  expect(test.listed().map(chat => chat.connection_id)).toEqual(batch.map(() => 'laptop'))
})

it.each([
  { run: settleSessions, what: 'settle' },
  { run: unsettleSessions, what: 'reopen' }
])(
  'a batch to $what begun on a primary without a name goes there to its end, and is not listed elsewhere',
  async test => {
    const batch = Array.from({ length: 9 }, (_, n) => row(`chat-${n}`, { settled_at: NOW - 10 }))
    batch.forEach(chat => server.change(chat.id, { settledAt: test.what === 'settle' ? null : NOW - 10 }))
    const saved = test.run(batch)
    setApiRequestConnection('studio')
    await saved

    expect(writtenIds()).toEqual(ids(batch))
    expect(writtenOn()).toEqual(batch.map(() => null))
    // Untagged, they would read as chats of the gateway that is active now.
    expect([...$settledSessions.get(), ...$sessions.get()]).toEqual([])
  }
)

it.each([
  { run: settleSessions, what: 'settle' },
  { run: unsettleSessions, what: 'reopen' }
])(
  'once the gateway is switched in Settings, a batch to $what sends nothing more and shows nothing of what it did',
  async test => {
    const batch = Array.from({ length: 9 }, (_, n) =>
      row(`chat-${n}`, n % 2 ? { connection_id: 'laptop', settled_at: NOW - 10 } : { settled_at: NOW - 10 })
    )
    batch.forEach(chat => server.change(chat.id, { settledAt: test.what === 'settle' ? null : NOW - 10 }))
    const answers = deferred<void>()
    beforeWrite = () => answers.promise
    const saved = test.run(batch)
    await vi.waitFor(() => expect(server.writes).toHaveLength(6))

    resetSettledSessions()
    setApiRequestConnection('next')
    answers.resolve()
    await saved

    expect(server.writes).toHaveLength(6)
    expect([...$settledSessions.get(), ...$sessions.get()]).toEqual([])
  }
)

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
  await unsettleSessions($shelvedSessions.get())

  expect(server.chat('chat').settledAt).toBeNull()
  expect($shelvedSessions.get()).toEqual([])
  expect($sessions.get().map(chat => chat.id)).toEqual(['chat'])
})

/** The gateway names a chat that changed, and every window reads that one again. */
const reread = () =>
  applySessionsChangeDelta(
    [
      {
        connectionId: null,
        deletedIds: new Set(),
        fullRefresh: false,
        profile: 'default',
        sessionIds: new Set(['chat']),
        treeChanged: false
      }
    ],
    null
  )

describe.each([
  { list: $messagingSessions, source: 'telegram', what: 'a messaging chat' },
  { list: $sessions, source: 'desktop', what: 'an ordinary chat' }
])('$what, settled with its project and brought back,', ({ list, source }) => {
  const chat = row('chat', { message_count: 1, settled_at: null, settled_with: null, source })
  const listed = () => [...$sessions.get(), ...$messagingSessions.get()].map(({ id, settled_at }) => [id, settled_at])

  beforeEach(() => {
    stored = [chat]
    list.set([chat])
  })

  it('is listed as settled and then as open in another window', async () => {
    server.change('chat', { settledAt: NOW, settledWith: 'web' })
    await reread()
    expect(list.get()).toMatchObject([{ settled_at: NOW, settled_with: 'web' }])
    expect(ids($shelvedSessions.get())).toEqual(['chat'])

    server.change('chat', { settledAt: null, settledWith: null })
    await reread()
    expect(list.get()).toMatchObject([{ settled_at: null, settled_with: null }])
    expect($shelvedSessions.get()).toEqual([])
  })

  it('is open again, once and in its own list, in the window that did both, and stays so', async () => {
    const { moved } = await settleSessions([chat], { project: 'web' })
    await reread()
    expect(list.get()).toMatchObject([{ settled_at: NOW, settled_with: 'web' }])

    await undoMoves(moved, holdOwners())

    for (const read of [async () => {}, reread]) {
      await read()
      expect(list.get()).toMatchObject([{ settled_at: null, settled_with: null }])
      expect(listed()).toEqual([['chat', null]])
      expect($shelvedSessions.get()).toEqual([])
    }
  })

  it('goes back to its own list from the shelf where no list had it', async () => {
    server.change('chat', { settledAt: NOW - 10 })
    list.set([])
    await unsettleSessions([{ ...chat, settled_at: NOW - 10 }])

    expect(list.get()).toMatchObject([{ id: 'chat', settled_at: null }])
    expect(listed()).toEqual([['chat', null]])
  })
})

describe('a chat just written to from a computer whose clock is a minute ahead of the gateway’s', () => {
  const chat = row('chat', { last_active: NOW - 70, message_count: 1, settled_at: null })
  /** Settled with it, by the gateway's clock. */
  const project = { createdAt: 1, id: 'web', name: 'Website', settledAt: NOW - 60 }

  beforeEach(() => {
    server = settleBackend(() => Date.now() / 1000 - 60)
    stored = [{ ...chat, last_active: NOW - 65 }]
    $sessions.set([chat])
    touchSessionActivity('chat')
  })

  describe.each([
    { settle: () => settleSessions($sessions.get()), window: 'in this window' },
    { settle: () => settleSessions(stored), window: 'in this window with its project, by the row its gateway has' },
    { settle: async () => server.change('chat', { settledAt: NOW - 60 }), window: 'in another one' }
  ])('and settled $window', ({ settle }) => {
    beforeEach(async () => {
      await settle()
      await reread()
    })

    it('is settled, whatever is read of it next', async () => {
      expect(ids($shelvedSessions.get())).toEqual(['chat'])
      expect(isProjectSettled(project, { openChats: 0, settledChats: $shelvedSessions.get() })).toBe(true)

      shelf = [{ ...stored[0], settled_at: NOW - 60 }]
      await loadSettledSessions()
      expect(ids($shelvedSessions.get())).toEqual(['chat'])
    })

    it.each([
      {
        message: 'a message from anywhere else',
        send: () => {
          stored = [{ ...chat, last_active: NOW - 58 }]

          return reread()
        }
      },
      {
        message: 'another one from here',
        send: async () => {
          vi.setSystemTime((NOW + 1) * 1000)
          touchSessionActivity('chat')
        }
      }
    ])('comes back at once with $message', async ({ send }) => {
      await send()
      expect($shelvedSessions.get()).toEqual([])
    })
  })

  it.each([
    { rows: () => $sessions.get(), what: 'the listed row' },
    { rows: () => stored, what: 'the row its gateway has, as its project is settled' }
  ])('is settled at once by $what, before anything is read again, and Undo stands', async ({ rows }) => {
    const { moved } = await settleSessions(rows())
    expect(ids($shelvedSessions.get())).toEqual(['chat'])
    expect(stillStands(moved, holdOwners())).toBe(true)
  })

  it('stays in the list with a message that came while it was on its way to be settled', async () => {
    beforeWrite = () => $sessions.set([{ ...chat, last_active: NOW - 59 }])
    await settleSessions(stored)
    expect($shelvedSessions.get()).toEqual([])
  })
})

it('a message that arrives while the settle is on its way keeps the chat in the list', async () => {
  $sessions.set([row('chat')])
  beforeWrite = () => $sessions.set([row('chat', { last_active: NOW + 1 })])
  await settleSessions([row('chat')])

  expect($shelvedSessions.get()).toEqual([])
})

it('keeps a chat settled when reopening it fails', async () => {
  await settleSessions([row('chat')])
  refused = { chat: '500: Internal Server Error' }
  await unsettleSessions($shelvedSessions.get())

  expect($shelvedSessions.get().map(chat => chat.id)).toEqual(['chat'])
})

it('a shelf read sent before a chat was reopened does not put it back, whoever waits for that read', async () => {
  shelf = [row('chat', { settled_at: NOW - 10 })]
  server.change('chat', { settledAt: NOW - 10 })
  await loadSettledSessions()
  const slow = deferred<void>()
  beforeRead = () => slow.promise
  const before = loadSettledSessions()

  await unsettleSessions($shelvedSessions.get())
  shelf = []
  // The refresh that follows a write asks for the same page, which is still on its way with the old answer.
  const after = loadSettledSessions()
  beforeRead = () => {}
  slow.resolve()
  await Promise.all([before, after])

  expect($shelvedSessions.get()).toEqual([])
})

it('shows only settled chats when an older backend ignores the filter', async () => {
  shelf = [row('done', { settled_at: NOW - 10 }), row('open'), row('woken', { last_active: NOW, settled_at: NOW - 10 })]
  await loadSettledSessions()

  expect($shelvedSessions.get().map(chat => chat.id)).toEqual(['done'])
})

it('beside a gateway that can settle, an older one adds no chats to the shelf and no further page', async () => {
  // The older gateway ignores the filter and answers with every chat it has.
  shelf = [
    row('done', { settled_at: NOW - 10 }),
    ...Array.from({ length: 600 }, (_, index) => row(`open-${index}`, { connection_id: 'old' }))
  ]
  await loadSettledSessions()

  expect($shelvedSessions.get().map(chat => chat.id)).toEqual(['done'])
  expect($settledHasMore.get()).toBe(false)
})

it('knows which agents can settle from the chats their gateways list', async () => {
  $sessions.set([row('here', { settled_at: null }), row('there', { connection_id: 'old' })])

  expect(settlesFor($settlingOwners.get(), row('another'))).toBe(true)
  expect(settlesFor($settlingOwners.get(), row('other', { connection_id: 'old' }))).toBe(false)
  expect(settlesFor($settlingOwners.get(), row('unlisted', { profile: 'empty' }))).toBe(false)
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

it('pages several gateways by when their chats were settled, whichever filled its first page', async () => {
  // The merge answers offset 0 with a page of each gateway, and a further offset with a window over them all.
  const settled = (id: string, at: number) => row(id, { last_active: NOW - 5_000, settled_at: at })
  const newer = Array.from({ length: 501 }, (_, n) => settled(`new-${n}`, NOW - n))
  const older = Array.from({ length: 500 }, (_, n) => ({
    ...settled(`old-${n}`, NOW - 1_000 - n),
    connection_id: 'b'
  }))
  const all = [...newer, ...older]
  vi.stubGlobal('window', {
    hermesDesktop: {
      api: async ({ path }: ApiRequest) => {
        const offset = Number(new URL(path, 'http://backend').searchParams.get('offset'))
        const sessions = offset === 0 ? [...newer.slice(0, 500), ...older] : all.slice(offset, offset + 500)

        return { errors: [], sessions, total: all.length }
      }
    }
  })

  for (const [pages, more] of [
    [1, true],
    [2, true],
    [3, false]
  ] as const) {
    await (pages === 1 ? loadSettledSessions() : loadMoreSettledSessions())
    expect($shelvedSessions.get().map(chat => chat.id)).toEqual(all.slice(0, pages * 500).map(chat => chat.id))
    expect($settledHasMore.get()).toBe(more)
  }
})

it.each([
  { from: { settled_at: NOW - 10 }, list: listSettledChats, other: {}, what: 'settled' },
  { from: { source: 'telegram' }, list: listOpenMessagingChats, other: { source: 'desktop' }, what: 'open messaging' }
])('lists every $what chat of one agent, past the page that is loaded and without its namesake', async test => {
  shelf = Array.from({ length: 501 }, (_, index) => row(`chat-${index}`, test.from))
  shelf.push(row('other', test.other), row('namesake', { ...test.from, connection_id: 'studio' }))
  // The Webapp answers with every gateway's chats, whichever was asked, and says of each what it could not read.
  coverage = {
    errors: [
      { error: 'disk I/O error', profile: 'work' },
      { connection_id: 'attic', error: 'unreachable', profile: 'all' }
    ],
    uncovered_connections: ['garage']
  }

  expect(ids(await test.list({ connectionId: null, profile: 'default' }, holdOwners()))).toEqual(
    ids(shelf.slice(0, 501))
  )
})

it.each([
  { agent: { connectionId: null, profile: 'work' }, whose: 'a profile that could not be read' },
  { agent: { connectionId: 'attic', profile: 'default' }, whose: 'a gateway that could not be read' },
  { agent: { connectionId: 'garage', profile: 'default' }, whose: 'a gateway it did not reach' }
])('does not pass off the chats of $whose as all there are', async ({ agent }) => {
  coverage = {
    errors: [
      { error: 'disk I/O error', profile: 'work' },
      { connection_id: 'attic', error: 'unreachable', profile: 'all' }
    ],
    uncovered_connections: ['garage']
  }

  await expect(listSettledChats(agent, holdOwners())).rejects.toThrow()
})

it('does not pass off a list that ends before its own count as all there is, nor doubt one that is read to its end', async () => {
  const agent = { connectionId: null, profile: 'default' }
  shelf = [row('only', { settled_at: NOW - 10 })]
  coverage = { total: 700 }
  await expect(listSettledChats(agent, holdOwners())).rejects.toThrow()

  // A compressed chat can count once more than it is listed.
  coverage = { total: 2 }
  expect(ids(await listSettledChats(agent, holdOwners()))).toEqual(['only'])
})

it.each([
  {
    answer: { uncovered_connections: ['studio'] },
    owner: { connection_id: 'studio' },
    whose: 'a gateway it did not reach'
  },
  {
    answer: { errors: [{ error: 'disk I/O error', profile: 'work' }] },
    owner: { profile: 'work' },
    whose: 'a profile it failed to read'
  }
])('a shelf read keeps the settled chats of $whose, so they do not come back as active', async ({ answer, owner }) => {
  const theirs = row('theirs', { ...owner, settled_at: NOW - 20 })
  shelf = [row('mine', { settled_at: NOW - 10 }), theirs]
  await loadSettledSessions()
  // The list still holds the row it read before the chat was settled: an owner that cannot be read keeps its rows.
  $sessions.set([row('theirs', owner)])

  // The next answer holds none of that owner's chats, and says so. A chat of an owner it did read is gone.
  shelf = []
  coverage = answer
  await loadSettledSessions()

  expect($shelvedSessions.get().map(chat => chat.id)).toEqual(['theirs'])
  expect($settledSessionKeys.get().has(settledKey(theirs))).toBe(true)

  // Read in full again, the owner's own answer decides.
  coverage = {}
  await loadSettledSessions()
  expect($shelvedSessions.get()).toEqual([])
})

it('a listed chat whose own row says settled is settled, wherever the shelf page ends', async () => {
  shelf = [row('recent', { settled_at: NOW - 10 }), row('earlier', { settled_at: NOW - 300 })]
  await loadSettledSessions()
  // Past the page, or read on its own when it was opened or renamed.
  const opened = row('opened', { settled_at: NOW - 100 })
  $sessions.set([opened, row('open')])

  expect($shelvedSessions.get().map(chat => chat.id)).toEqual(['recent', 'opened', 'earlier'])
  expect($settledSessionKeys.get().has(settledKey(opened))).toBe(true)
  expect($settledSessionKeys.get().has(settledKey(row('open')))).toBe(false)
})

it('a listed chat that says settled is active while it runs, after newer activity, and when pinned', () => {
  const settled = { settled_at: NOW - 100 }
  $sessions.set([row('opened', settled), row('kept', { ...settled, pinned: true })])
  expect($shelvedSessions.get().map(chat => chat.id)).toEqual(['opened'])

  setRunning('opened', true)
  expect($shelvedSessions.get()).toEqual([])

  // The turn has ended and the list has not been read again: the row still says settled.
  setRunning('opened', false)
  expect($shelvedSessions.get()).toEqual([])

  $sessions.set([row('opened', { ...settled, last_active: NOW + 5 })])
  expect($shelvedSessions.get()).toEqual([])
})

it('a chat that was pinned leaves the shelf', async () => {
  await settleSessions([row('chat')])
  forgetSettledSession(row('chat'))

  expect($settledSessionKeys.get().size).toBe(0)
})
