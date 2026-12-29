// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { $connectionsRegistry } from '@/store/connection-registry-state'
import {
  $settledHasMore,
  $settleEra,
  $settleMarks,
  canSettle,
  loadSettledSessions,
  noteWoken,
  settleSessions,
  undoMoves,
  withMarks
} from '@/store/session-settled'
import { makeSessionInfo } from '@/test/session-info'
import type { SessionInfo } from '@/types/hermes'

/** The gateway: one chat's row, and what a PATCH does to it. */
interface Stored {
  busy?: boolean
  revision: number
  said: number
  settleRevision: number
  settledAt: null | number
}

interface Request {
  body?: Record<string, unknown>
  connectionId?: null | string
  expectedTransferSource?: string
  expectedTransferUrl?: string
  method?: string
  path: string
  profile?: null | string
}

const { hermesDesktop } = window
let chats: Record<string, Stored> = {}
let writes: Request[] = []
let onWrite: (request: Request) => void = () => {}
/** Throws in place of an answer that was already carried out. */
let loseAnswer = false
let shelf: SessionInfo[] = []
let clock = 100

const row = (id: string, extra: Partial<SessionInfo> = {}): SessionInfo =>
  makeSessionInfo({ id, last_message_id: 1, profile: 'default', settle_revision: 0, settled_at: null, ...extra })

function patch(id: string, request: Request) {
  const chat = chats[id]
  const body = request.body ?? {}
  writes.push(request)
  onWrite(request)

  if (body.expected_revision !== chat.revision) {
    throw new Error('409: {"detail":"revision_conflict"}')
  }

  const named = body.settle_revision
  const current = named === chat.settleRevision || ('seen_message_id' in body && named === -chat.settleRevision)
  const unseen = 'seen_message_id' in body && Number(body.seen_message_id) < chat.said
  const moves = body.settled !== (chat.settledAt !== null) && current && !unseen

  if (moves && body.settled && chat.busy) {
    throw new Error('409: {"detail":"session_busy"}')
  }

  if (moves) {
    chat.settleRevision = Math.abs(chat.settleRevision) + 1
    chat.settledAt = body.settled ? ++clock : null
    chat.revision += 1
  }

  if (loseAnswer) {
    throw new Error('net::ERR_CONNECTION_RESET')
  }

  return { settle_revision: chat.settleRevision, settled_at: chat.settledAt, settled_changed: moves }
}

async function api(request: Request) {
  const url = new URL(request.path, 'http://gateway')
  const id = url.pathname.split('/')[3]

  if (request.method === 'PATCH') {
    return patch(id, request)
  }

  if (url.pathname.endsWith('/mutation-snapshot')) {
    return { exists: true, runtime_generation: 0, runtime_revision: chats[id].revision, session_id: id }
  }

  const offset = Number(url.searchParams.get('offset'))

  return { sessions: shelf.slice(offset, offset + Number(url.searchParams.get('limit'))), total: shelf.length }
}

/** Another window, or a message. */
const say = (id: string) => {
  const chat = chats[id]
  Object.assign(chat, {
    revision: chat.revision + 1,
    said: chat.said + 1,
    settledAt: null,
    settleRevision: -Math.abs(chat.settleRevision)
  })
}

const isSettled = (listed: SessionInfo) => Boolean(withMarks([listed], $settleMarks.get())[0].settled_at)

beforeEach(() => {
  chats = Object.fromEntries(['a', 'b', 'c'].map(id => [id, { revision: 5, said: 1, settledAt: null, settleRevision: 0 }]))
  writes = []
  shelf = []
  loseAnswer = false
  onWrite = () => {}
  window.hermesDesktop = { ...hermesDesktop, api: vi.fn(api) } as never
})

afterEach(() => {
  $connectionsRegistry.set({ connections: [], primaryId: 'x' } as never)
  $connectionsRegistry.set(null)
  window.hermesDesktop = hermesDesktop
})

it('settles a chat as its row was seen, and Undo names that settle', async () => {
  const { moved, refused } = await settleSessions([row('a')], true)

  expect(refused).toEqual([])
  expect(writes[0].body).toMatchObject({ seen_message_id: 1, settle_revision: 0, settled: true })
  expect(isSettled(row('a'))).toBe(true)

  expect((await undoMoves(moved)).moved).toHaveLength(1)
  expect(writes[1].body).toMatchObject({ settle_revision: 1, settled: false })
  expect(isSettled(row('a'))).toBe(false)
})

it('leaves a chat that was written in since its row was read', async () => {
  say('a')

  const outcome = await settleSessions([row('a')], true)

  expect(outcome).toMatchObject({ moved: [], refused: [{ why: 'changed' }] })
  expect(chats.a.settledAt).toBeNull()
})

it('does not let a late Undo take back a newer settle', async () => {
  const { moved } = await settleSessions([row('a')], true)
  Object.assign(chats.a, { settledAt: 900, settleRevision: 3 })

  expect(await undoMoves(moved)).toMatchObject({ moved: [], refused: [{ why: 'changed' }] })
  expect(chats.a.settledAt).toBe(900)
})

it('claims nothing where the answer to a write was lost, and never sends it again', async () => {
  loseAnswer = true

  const outcome = await settleSessions([row('a')], true)

  expect(outcome).toMatchObject({ moved: [], refused: [{ why: 'unconfirmed' }] })
  expect(writes).toHaveLength(1)
  expect(isSettled(row('a'))).toBe(false)

  // The gateway did carry it out, and its next word on the chat is what shows.
  shelf = [row('a', { settle_revision: 1, settled_at: 101 })]
  await loadSettledSessions()
  expect(isSettled(row('a'))).toBe(true)
})

it('says a chat is unconfirmed where the gateway answers without a receipt', async () => {
  window.hermesDesktop = {
    ...hermesDesktop,
    api: vi.fn(async (request: Request) => (request.method === 'PATCH' ? { ok: true } : api(request)))
  } as never

  expect(await settleSessions([row('a')], true)).toMatchObject({ moved: [], refused: [{ why: 'unconfirmed' }] })
})

it('tries again after an unrelated edit, still for the chat as it was seen', async () => {
  onWrite = () => {
    onWrite = () => {}
    chats.a.revision += 1
  }

  expect((await settleSessions([row('a')], true)).moved).toHaveLength(1)
  expect(writes.map(({ body }) => body?.expected_revision)).toEqual([5, 6])
  expect(new Set(writes.map(({ body }) => body?.request_id)).size).toBe(2)

  onWrite = () => {
    onWrite = () => {}
    say('b')
  }

  expect(await settleSessions([row('b')], true)).toMatchObject({ moved: [], refused: [{ why: 'changed' }] })
})

it('reports each chat of a selection for itself', async () => {
  chats.b.busy = true
  say('c')

  const { moved, refused } = await settleSessions([row('a'), row('b'), row('c')], true)

  expect(moved.map(move => move.row.id)).toEqual(['a'])
  expect(refused.map(({ row: { id }, why }) => [id, why]).sort()).toEqual([
    ['b', 'busy'],
    ['c', 'changed']
  ])
})

it('sends one write where the same chat is asked for twice at once', async () => {
  await Promise.all([settleSessions([row('a')], true), settleSessions([row('a')], true)])

  expect(writes).toHaveLength(1)
})

it('names the project a chat was picked in, and only then', async () => {
  await settleSessions([row('a', { project_id: 'web' })], true, { inProject: true })
  await settleSessions([row('b', { project_id: '' })], true, { inProject: true })
  await settleSessions([row('c')], true)

  expect(writes.map(({ body }) => body?.seen_project)).toEqual([
    { project_id: 'web', state: 'assigned' },
    { state: 'detached' },
    undefined
  ])
})

const office = (url: string) =>
  ({ connections: [{ id: 'office', kind: 'remote', label: 'Office', url }], primaryId: 'office' }) as never

it('sends nothing more, and offers nothing back, once another machine has the connection', async () => {
  $connectionsRegistry.set(office('office.test'))
  const mine = row('a', { connection_id: 'office' })
  const { moved } = await settleSessions([mine], true)

  expect(writes[0]).toMatchObject({ connectionId: 'office', expectedTransferUrl: 'http://office.test' })
  const seen = $settleEra.get()

  $connectionsRegistry.set(office('studio.test'))

  expect(isSettled(mine)).toBe(false)
  await undoMoves(moved)
  // A chat that was picked before, and settled after.
  await settleSessions([row('b', { connection_id: 'office' })], true, { era: seen })
  expect(writes).toHaveLength(1)
})

it('drops an answer that comes once another machine has the connection', async () => {
  $connectionsRegistry.set(office('office.test'))
  onWrite = () => $connectionsRegistry.set(office('studio.test'))
  const mine = row('a', { connection_id: 'office' })

  expect(await settleSessions([mine, row('b', { connection_id: 'office' })], true)).toEqual({ moved: [], refused: [] })
  expect(writes).toHaveLength(1)
  expect(isSettled(mine)).toBe(false)
})

it('shows the further of a list and a write, whichever came last', async () => {
  await settleSessions([row('a')], true)

  // The list read from before the settle, then one from after a message in the chat.
  expect(isSettled(row('a'))).toBe(true)
  expect(isSettled(row('a', { settle_revision: -1 }))).toBe(false)
  // A project's page of an older gateway says nothing of settling.
  expect(isSettled(row('a', { settle_revision: undefined, settled_at: undefined }))).toBe(true)
})

it('takes a settled chat that runs for open until the gateway says otherwise', async () => {
  const settled = row('a', { settle_revision: 1, settled_at: 101 })
  shelf = [settled]
  await loadSettledSessions()

  noteWoken([settled])
  expect(isSettled(settled)).toBe(false)

  await loadSettledSessions()
  expect(isSettled(settled)).toBe(true)
})

it('reads the settled chats a page at a time, and none from a gateway that ignores the filter', async () => {
  shelf = Array.from({ length: 201 }, (_, index) => row(`s${index}`, { settle_revision: 1, settled_at: 1000 - index }))
  await loadSettledSessions()
  expect($settleMarks.get().rows).toHaveLength(200)
  expect($settledHasMore.get()).toBe(true)

  shelf = [row('a'), row('b')]
  await loadSettledSessions()
  expect($settleMarks.get().rows).toEqual([])
  expect($settledHasMore.get()).toBe(false)
})

it('keeps the settled chats it had where a read fails', async () => {
  shelf = [row('a', { settle_revision: 1, settled_at: 101 })]
  await loadSettledSessions()
  window.hermesDesktop = { ...hermesDesktop, api: vi.fn().mockRejectedValue(new Error('offline')) } as never
  await loadSettledSessions()

  expect($settleMarks.get().rows.map(({ id }) => id)).toEqual(['a'])
})

it('settles only a chat whose row says enough of it', () => {
  expect(canSettle(row('a'))).toBe(true)
  expect(canSettle(row('a', { settled_at: undefined }))).toBe(false)
  expect(canSettle(row('a', { archived: true }))).toBe(false)
  expect(canSettle(row('a', { provisional: true }))).toBe(false)
})
