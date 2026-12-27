import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setApiRequestConnection } from '@/api/client'
import { createClientSessionState } from '@/lib/chat-runtime'
import { deferred } from '@/test/deferred'
import { makeSessionInfo } from '@/test/session-info'
import { settleBackend } from '@/test/settle-backend'

import { $primaryGatewayRoute } from './gateway-primary-route'
import { $messagingSessions, $sessions, touchSessionActivity } from './session'
import { applySessionsChangeDelta } from './session-delta-patch'
import {
  $settledHasMore,
  $settledSessionKeys,
  $settledSessions,
  $settledWrites,
  $settlingOwners,
  $shelvedSessions,
  asSeen,
  forgetSettledSession,
  holdOwners,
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
  connectionId?: null | string
  expectedTransferSource?: string
  method?: string
  path: string
}

const NOW = 1_800_000_000
const row = (id: string, overrides = {}) =>
  makeSessionInfo({
    id,
    last_active: NOW - 500,
    profile: 'default',
    settle_revision: 0,
    started_at: NOW - 900,
    title: id,
    ...overrides
  })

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
let beforeRow: () => void = () => {}
let beforeSnapshot: (id: string) => Promise<void> | void = () => {}
/** What went out, and to where. */
let requests: ApiRequest[] = []

async function backend({ body, connectionId, expectedTransferSource, method, path }: ApiRequest): Promise<unknown> {
  const url = new URL(path, 'http://backend')
  const id = url.pathname.split('/')[3] ?? ''

  requests.push({ connectionId, expectedTransferSource, method: method ?? 'GET', path })

  if (url.pathname.endsWith('/mutation-snapshot')) {
    await beforeSnapshot(id)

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
    beforeRow()
    const { settledAt, settleRevision } = server.chat(id)

    return { ...stored.find(chat => chat.id === id), settle_revision: settleRevision, settled_at: settledAt }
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
  requests = []
  beforeSnapshot = () => {}
  beforeWrite = () => {}
  beforeRead = () => {}
  beforeRow = () => {}
  $primaryGatewayRoute.set({ connectionId: null, mode: 'local' })
  clearAllSessionStates()
  $sessions.set([])
  $messagingSessions.set([])
  resetSettledSessions()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  $primaryGatewayRoute.set({ connectionId: null, mode: null })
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
  // It alone is asked about by its row: a refusal says what became of the chat.
  expect(requests.flatMap(({ path }) => /sessions\/(\w+)\?/.exec(path)?.[1] ?? [])).toEqual(['broken'])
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

describe('a settle whose answer was lost on the way', () => {
  /** The gateway saves it, this comes of the chat there meanwhile, and the answer is lost. */
  const loseAnswer = (since: () => void = () => {}) => {
    beforeWrite = () => {
      since()

      throw new Error('socket hang up')
    }
  }

  const thenReopened = () => server.change('chat', { settledAt: null })

  it.each([
    { number: 1, saved: ['moved', 1], since: () => {}, what: 'is this one, and can be taken back' },
    { number: 2, saved: ['changed'], since: thenReopened, what: 'was taken back by someone since' },
    { number: -1, saved: ['changed'], since: () => server.change('chat', { said: 1 }), what: 'was ended by a message' },
    {
      number: 3,
      saved: [],
      since: () => [thenReopened(), server.change('chat', { settledAt: NOW - 5 })],
      what: 'was made anew by someone'
    }
  ])('is not asked for again: the chat’s own row says that it $what', async ({ number, saved, since }) => {
    loseAnswer(since)
    const { changed, failed, moved } = await settleSessions([row('chat')])

    expect([...changed.map(() => 'changed'), ...moved.flatMap(move => ['moved', move.revision])]).toEqual(saved)
    expect([failed, server.writes.length, server.chat('chat').settleRevision]).toEqual([[], 1, number])
    expect(ids($shelvedSessions.get())).toEqual(server.chat('chat').settledAt ? ['chat'] : [])
  })

  it('puts no pin back that nobody says it took off', async () => {
    server.change('chat', { pinned: true })
    loseAnswer()
    const { moved } = await settleSessions([row('chat')], holdOwners(), { unpins: true })
    beforeWrite = () => {}
    await undoMoves(moved, holdOwners())

    expect(server.chat('chat')).toMatchObject({ pinned: false, settledAt: null })
  })

  it('has failed where the row is as it was, or cannot be read, and the next press is a settle of its own', async () => {
    refused = { chat: 'socket hang up' }
    expect(ids((await settleSessions([row('chat')])).failed)).toEqual(['chat'])

    beforeRow = () => {
      throw new Error('still no network')
    }
    expect(ids((await settleSessions([row('chat')])).failed)).toEqual(['chat'])
    expect($shelvedSessions.get()).toEqual([])

    refused = {}
    // Someone reads the chat, which the first two presses did not know of.
    server.change('chat', {})
    const { moved } = await settleSessions([row('chat')])
    expect([moved.map(move => move.revision), server.writes.length]).toEqual([[1], 1])
  })

  it('has failed where it never left, and is not taken for the one that someone else has made', async () => {
    server.change('chat', { settledAt: NOW })
    beforeSnapshot = () => {
      throw new Error('socket hang up')
    }
    const { failed, moved } = await settleSessions([row('chat')])

    expect([ids(failed), moved]).toEqual([['chat'], []])
  })
})

describe('the same settle asked for twice at once', () => {
  const twice = (chat: ReturnType<typeof row>, pick = {}) => [
    settleSessions([chat], holdOwners(), pick),
    settleSessions([chat], holdOwners(), pick)
  ]

  it('is one write with one answer, and an Undo of it stands whenever that comes to the second', async () => {
    const [first, second] = await Promise.all(twice(row('chat')))
    await undoMoves(first.moved, holdOwners())

    expect([first, second].map(({ moved }) => moved.map(move => move.revision))).toEqual([[1], [1]])
    expect(server.writes.map(write => write.edit.settled)).toEqual([true, false])
    expect(server.chat('chat')).toMatchObject({ settledAt: null, settleRevision: 2 })
  })

  it('settles the chat neither time where that has left its project', async () => {
    server.change('chat', { projectId: 'other' })
    const outcomes = await Promise.all(twice(row('chat', { project_id: 'web' }), { inProject: true }))

    expect(outcomes.map(({ changed, moved }) => [ids(changed), moved])).toEqual([
      [['chat'], []],
      [['chat'], []]
    ])
    expect(server.chat('chat').settledAt).toBeNull()
  })

  it('is two where the gateway is switched in Settings between them', async () => {
    const answers = deferred<void>()
    beforeSnapshot = () => answers.promise
    const before = settleSessions([row('chat')])
    resetSettledSessions()
    const after = settleSessions([row('chat')])
    answers.resolve()

    expect((await Promise.all([before, after])).map(({ moved }) => moved.length)).toEqual([0, 1])
  })
})

describe('a chat that is not what the person saw any more', () => {
  it.each([
    { inProject: false, row: { last_message_id: 4 }, since: [{ said: 6 }], what: 'has run a turn' },
    { inProject: false, row: {}, since: [{ said: 1 }], what: 'got its first message' },
    {
      inProject: false,
      row: {},
      since: [{ settledAt: NOW - 60 }, { settledAt: null }],
      what: 'was settled and reopened by someone else'
    },
    {
      inProject: true,
      row: { project_id: 'web' },
      since: [{ projectId: 'other' }],
      what: 'was moved out of the project'
    },
    { inProject: true, row: { project_id: null }, since: [{ projectId: 'other' }], what: 'was filed in another one' },
    { inProject: true, row: { project_id: null }, since: [{ projectId: '' }], what: 'was taken out of its folder’s' }
  ])('is not settled where it $what, and is counted as changed', async ({ inProject, since, ...picked }) => {
    since.forEach(change => server.change('chat', change))
    const outcome = await settleSessions([row('chat', picked.row)], holdOwners(), { inProject })

    expect(server.chat('chat').settledAt).toBeNull()
    expect([ids(outcome.changed), outcome.moved]).toEqual([['chat'], []])
    expect($shelvedSessions.get()).toEqual([])
  })

  it.each([
    { act: settleSessions, settledAt: null, what: 'settled' },
    { act: unsettleSessions, settledAt: NOW - 60, what: 'reopened' }
  ])('is $what wherever it was moved, where it was not picked for its project', async ({ act, settledAt }) => {
    server.change('chat', { settleRevision: 0, settledAt })
    server.change('chat', { projectId: 'other' })
    await act([row('chat', { project_id: 'web' })])

    expect(server.chat('chat').settledAt).toBe(settledAt ? null : NOW)
  })

  it('stays settled where it has left the project it was picked in to be reopened', async () => {
    server.change('chat', { projectId: 'web', settledAt: NOW - 60 })
    const picked = row('chat', { project_id: 'web', settle_revision: 1, settled_at: NOW - 60 })
    server.change('chat', { projectId: 'other' })
    const outcome = await unsettleSessions([picked], holdOwners(), { inProject: true })

    expect(server.chat('chat').settledAt).toBe(NOW - 60)
    expect([ids(outcome.changed), outcome.moved]).toEqual([['chat'], []])
  })

  it('stays settled where its row told of a settle from before those had numbers, and there is a newer one', async () => {
    const picked = row('chat', { settle_revision: 0, settled_at: NOW - 60 })
    ;[NOW - 60, null, NOW - 30].forEach(settledAt => server.change('chat', { settledAt }))
    await unsettleSessions([picked])

    expect(server.chat('chat').settledAt).toBe(NOW - 30)
  })

  it('is settled though it was opened or set up anew since: nothing was said in it', async () => {
    server.change('chat', { said: 4 })
    server.change('chat', { generation: 2 })
    await settleSessions([row('chat', { last_message_id: 4, runtime_generation: 1 })])

    expect(server.chat('chat').settledAt).toBe(NOW)
  })

  it('stays settled where it was settled anew since its row was read, and its row says so', async () => {
    for (const settledAt of [NOW - 60, null, NOW - 60]) {
      server.change('chat', { settledAt })
    }

    const outcome = await unsettleSessions([row('chat', { settle_revision: 1, settled_at: NOW - 60 })])

    expect(server.chat('chat').settledAt).toBe(NOW - 60)
    expect([ids(outcome.changed), outcome.moved]).toEqual([['chat'], []])
    expect($shelvedSessions.get().map(chat => chat.settle_revision)).toEqual([3])
  })
})

it('an answer that does not say what became of the chat is a failure, not a settle', async () => {
  // As an unreleased build of the gateway answered.
  server.patch = () => ({ execution_generation: 1, ok: true, revision: 1, settled: true, settled_at: NOW })
  const before = $settledWrites.get()
  const outcome = await settleSessions([row('chat')])

  expect([ids(outcome.failed), outcome.moved]).toEqual([['chat'], []])
  // The lists are read again for what did become of it.
  expect($settledWrites.get()).toBeGreaterThan(before)
})

it('a chat is settled where the answer does not say whether a pin went with it, and an Undo puts none back', async () => {
  const { patch } = server
  server.patch = (...asked) => ({ ...patch(...asked), unpinned: undefined })
  server.change('chat', { pinned: true })
  const { failed, moved } = await settleSessions([row('chat')], holdOwners(), { unpins: true })
  expect([failed, moved.length]).toEqual([[], 1])

  await undoMoves(moved, holdOwners())
  expect(server.chat('chat')).toMatchObject({ pinned: false, settledAt: null })
})

describe('a settle meant for this computer’s gateway', () => {
  it('says so in every request, for the main process to hold it there', async () => {
    await settleSessions([row('mine'), row('theirs', { connection_id: 'laptop' })])

    expect(requests.map(({ connectionId, expectedTransferSource }) => [connectionId, expectedTransferSource])).toEqual([
      [null, 'local'],
      ['laptop', undefined],
      [null, 'local'],
      ['laptop', undefined]
    ])
  })

  it('claims nothing of a gateway elsewhere that has no name', async () => {
    $primaryGatewayRoute.set({ connectionId: null, mode: 'remote' })
    await settleSessions([row('chat')])

    expect(requests.map(request => request.expectedTransferSource)).toEqual([undefined, undefined])
  })
})

it('the gateway is switched in Settings after a chat was looked up there: nothing is written, nor published', async () => {
  const answer = deferred<void>()
  beforeSnapshot = () => answer.promise
  const saved = settleSessions([row('chat')])

  resetSettledSessions()
  answer.resolve()
  const outcome = await saved

  expect([server.writes, outcome.moved, outcome.changed]).toEqual([[], [], []])
  expect([...$settledSessions.get(), ...$sessions.get()]).toEqual([])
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

it('a chat seen running stays off the shelf until that is read again, and is there where its gateway never had the turn', async () => {
  shelf = [row('chat', { settle_revision: 1, settled_at: NOW - 10 })]
  await loadSettledSessions()

  for (const busy of [true, false]) {
    setRunning('chat', busy)
    expect($shelvedSessions.get()).toEqual([])
  }

  await loadSettledSessions()
  expect(ids($shelvedSessions.get())).toEqual(['chat'])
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
  await settleSessions(asSeen([row('chat')]))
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

it('goes by the last settle or reopen that is known here, where the row it is given is from before that', async () => {
  // As a search has it, which lists a chat as it was found for as long as it stands.
  const hit = row('chat', { settle_revision: 0, settled_at: null })

  for (const act of [settleSessions, unsettleSessions, settleSessions]) {
    expect((await act(asSeen([hit]))).moved).toHaveLength(1)
    // The lists are read again, and an old chat is on none of their pages.
    $sessions.set([])
  }

  expect(server.chat('chat')).toMatchObject({ settledAt: NOW, settleRevision: 3 })

  // Another window, whose list has it.
  server.change('chat', { settledAt: null })
  $sessions.set([row('chat', { settle_revision: 4, settled_at: null })])
  expect((await settleSessions(asSeen([hit]))).moved).toHaveLength(1)
})

it('an Undo puts back the pin that its settle took off, and none that someone else had taken off before', async () => {
  server.change('mine', { pinned: true })
  const { moved } = await settleSessions([row('mine'), row('theirs')], holdOwners(), { unpins: true })
  await undoMoves(moved, holdOwners())

  expect(['mine', 'theirs'].map(id => server.chat(id).pinned)).toEqual([true, false])
})

it('reopens a chat that is settled without a number to name that by, as an earlier build can have left it', async () => {
  const settled = { settledAt: NOW - 10, settleRevision: -1 }
  server.change('chat', settled)
  const { moved } = await unsettleSessions([row('chat', { settle_revision: -1, settled_at: NOW - 10 })])

  expect([moved.length, server.chat('chat').settledAt]).toEqual([1, null])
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
])('$what, settled and brought back,', ({ list, source }) => {
  const chat = row('chat', { message_count: 1, settled_at: null, source })
  const listed = () => [...$sessions.get(), ...$messagingSessions.get()].map(({ id, settled_at }) => [id, settled_at])

  beforeEach(() => {
    stored = [chat]
    list.set([chat])
  })

  it('is listed as settled and then as open in another window', async () => {
    server.change('chat', { settledAt: NOW })
    await reread()
    expect(list.get()).toMatchObject([{ settled_at: NOW }])
    expect(ids($shelvedSessions.get())).toEqual(['chat'])

    server.change('chat', { settledAt: null })
    await reread()
    expect(list.get()).toMatchObject([{ settled_at: null }])
    expect($shelvedSessions.get()).toEqual([])
  })

  it('is open again, once and in its own list, in the window that did both, and stays so', async () => {
    const { moved } = await settleSessions([chat])
    await reread()
    expect(list.get()).toMatchObject([{ settled_at: NOW }])

    await undoMoves(moved, holdOwners())

    for (const read of [async () => {}, reread]) {
      await read()
      expect(list.get()).toMatchObject([{ settled_at: null }])
      expect(listed()).toEqual([['chat', null]])
      expect($shelvedSessions.get()).toEqual([])
    }
  })

  it('goes back to its own list from the shelf where no list had it', async () => {
    server.change('chat', { settledAt: NOW - 10 })
    list.set([])
    await unsettleSessions([{ ...chat, settle_revision: 1, settled_at: NOW - 10 }])

    expect(list.get()).toMatchObject([{ id: 'chat', settled_at: null }])
    expect(listed()).toEqual([['chat', null]])
  })
})

describe('a chat just written to from a computer whose clock is a minute ahead of the gateway’s', () => {
  const chat = row('chat', { last_active: NOW - 70, message_count: 1, settled_at: null })

  beforeEach(() => {
    server = settleBackend(() => Date.now() / 1000 - 60)
    stored = [{ ...chat, last_active: NOW - 65 }]
    $sessions.set([chat])
    touchSessionActivity('chat')
  })

  describe.each([
    { settle: () => settleSessions($sessions.get()), window: 'in this window' },
    { settle: async () => server.change('chat', { settledAt: NOW - 60 }), window: 'in another one' }
  ])('and settled $window', ({ settle }) => {
    beforeEach(async () => {
      await settle()
      await reread()
    })

    it('is settled, whatever is read of it next', async () => {
      expect(ids($shelvedSessions.get())).toEqual(['chat'])

      shelf = [{ ...stored[0], settle_revision: 1, settled_at: NOW - 60 }]
      await loadSettledSessions()
      expect(ids($shelvedSessions.get())).toEqual(['chat'])
    })

    it.each([
      {
        message: 'a message from anywhere else',
        send: () => {
          server.change('chat', { said: 1 })

          return reread()
        }
      },
      { message: 'another one from here', send: async () => setRunning('chat', true) }
    ])('comes back at once with $message', async ({ send }) => {
      await send()
      expect($shelvedSessions.get()).toEqual([])
    })
  })

  it('is settled at once, before anything is read again, and Undo stands', async () => {
    const { moved } = await settleSessions($sessions.get())
    expect(ids($shelvedSessions.get())).toEqual(['chat'])
    expect(stillStands(moved, holdOwners())).toBe(true)
  })
})

it('a message that arrives while the settle is on its way keeps the chat in the list', async () => {
  $sessions.set([row('chat')])
  // The gateway has saved the settle, and its answer comes after the list that knows of the message.
  beforeWrite = () => $sessions.set([row('chat', { settle_revision: -1, settled_at: null })])
  await settleSessions([row('chat')])

  expect([...$shelvedSessions.get(), ...$settledSessions.get()]).toEqual([])
  expect($sessions.get()).toMatchObject([{ settle_revision: -1, settled_at: null }])
})

it('the answer to a reopen changes no list that was read since, and has the chat settled anew by then', async () => {
  server.change('chat', { settledAt: NOW - 10 })
  shelf = [row('chat', { settle_revision: 1, settled_at: NOW - 10 })]
  await loadSettledSessions()
  const answer = deferred<void>()
  beforeWrite = () => answer.promise
  const reopening = unsettleSessions(shelf)
  await vi.waitFor(() => expect(server.writes).toHaveLength(1))

  server.change('chat', { settledAt: NOW })
  shelf = [row('chat', { settle_revision: 3, settled_at: NOW })]
  await loadSettledSessions()
  answer.resolve()
  await reopening

  expect($shelvedSessions.get().map(chat => chat.settle_revision)).toEqual([3])
  expect($sessions.get()).toEqual([])
})

it('of a chat on the shelf and in a list, the row that has come further is the later one', async () => {
  shelf = [row('chat', { settle_revision: 3, settled_at: NOW - 10 })]
  await loadSettledSessions()
  // The gateway's clock ran ahead as the chat was settled first, so by the times this row would be the newer one.
  $sessions.set([row('chat', { settle_revision: 1, settled_at: NOW + 3600 })])
  expect($shelvedSessions.get().map(chat => chat.settled_at)).toEqual([NOW - 10])

  $sessions.set([row('chat', { settle_revision: -3, settled_at: null })])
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
  shelf = [row('done', { settled_at: NOW - 10 }), row('open')]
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
  {
    answer: { uncovered_connections: ['studio'] },
    owner: { connection_id: 'studio' },
    whose: 'a gateway it did not reach'
  },
  {
    answer: { errors: [{ error: 'disk I/O error', profile: 'work' }] },
    owner: { profile: 'work' },
    whose: 'a profile it failed to read'
  },
  {
    answer: { errors: [{ connection_id: 'studio', error: 'disk I/O error', profile: 'work' }] },
    owner: { connection_id: 'studio', profile: 'work' },
    whose: 'an agent that a second gateway failed to read'
  },
  {
    answer: { errors: [{ connection_id: 'studio', error: 'unavailable', profile: 'all' }] },
    owner: { connection_id: 'studio', profile: 'work' },
    whose: 'a second gateway that answered for its default agent alone'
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

it('a listed chat that says settled is active while it runs, from then on until it is settled anew, and when pinned', () => {
  const settled = { settle_revision: 1, settled_at: NOW - 100 }
  $sessions.set([row('opened', settled), row('kept', { ...settled, pinned: true })])
  expect($shelvedSessions.get().map(chat => chat.id)).toEqual(['opened'])

  setRunning('opened', true)
  expect($shelvedSessions.get()).toEqual([])

  // The turn has ended and the list has not been read again: the row still says settled.
  setRunning('opened', false)
  expect($shelvedSessions.get()).toEqual([])

  $sessions.set([row('opened', { ...settled, settle_revision: 2 })])
  expect($shelvedSessions.get().map(chat => chat.id)).toEqual(['opened'])
})

it('a chat that was pinned leaves the shelf', async () => {
  await settleSessions([row('chat')])
  forgetSettledSession(row('chat'))

  expect($settledSessionKeys.get().size).toBe(0)
})
