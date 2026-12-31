// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { $connectionsRegistry } from '@/store/connection-registry-state'
import {
  $settleEra,
  $settleMarks,
  holdsPin,
  loadSettledSessions,
  noteListed,
  noteWoken,
  pinAgain,
  SETTLED_STORAGE_KEY,
  settleSessions,
  undoMoves,
  UNPINNED_STORAGE_KEY,
  withMarks
} from '@/store/session-settled'
import { makeSessionInfo } from '@/test/session-info'
import type { SessionInfo } from '@/types/hermes'

const { hermesDesktop } = window
const requests: { method?: string; path: string }[] = []
let listed: SessionInfo[] = []
let answer: () => object = () => ({ sessions: listed, total: listed.length })

const row = (id: string, extra: Partial<SessionInfo> = {}): SessionInfo =>
  makeSessionInfo({ id, last_active: 100, message_count: 2, profile: 'default', ...extra })

const marks = (chat: SessionInfo) => withMarks([chat], $settleMarks.get())[0]
const isSettled = (chat: SessionInfo) => Boolean(marks(chat).settled_at)
const kept = () => withMarks([], $settleMarks.get())
const shelf = () => kept().flatMap(({ id, settled_at }) => (settled_at ? [id] : []))

/** What another window, or the next launch, finds. */
function otherWindow(change: (text: null | string) => null | string) {
  const text = change(localStorage.getItem(SETTLED_STORAGE_KEY))

  if (text === null) {
    localStorage.removeItem(SETTLED_STORAGE_KEY)
  } else {
    localStorage.setItem(SETTLED_STORAGE_KEY, text)
  }

  window.dispatchEvent(new StorageEvent('storage', { key: SETTLED_STORAGE_KEY }))
}

beforeEach(() => {
  requests.length = 0
  listed = []
  answer = () => ({ sessions: listed, total: listed.length })
  window.hermesDesktop = {
    ...hermesDesktop,
    api: vi.fn(async (request: { method?: string; path: string }) => {
      requests.push(request)

      return answer()
    })
  } as never
})

afterEach(() => {
  localStorage.removeItem(UNPINNED_STORAGE_KEY)
  otherWindow(() => null)
  $connectionsRegistry.set(null)
  window.hermesDesktop = hermesDesktop
  vi.restoreAllMocks()
})

it('settles, reopens and undoes without a single request', async () => {
  const chat = row('a')
  const settle = await settleSessions([marks(chat)], true)
  expect(isSettled(chat)).toBe(true)

  await undoMoves(settle.moved)
  expect(isSettled(chat)).toBe(false)

  await settleSessions([marks(chat)], true)
  const reopen = await settleSessions([marks(chat)], false)
  expect(isSettled(chat)).toBe(false)

  await undoMoves(reopen.moved)
  expect(isSettled(chat)).toBe(true)
  expect(requests).toEqual([])
})

it('is stored for the next launch, and follows another window', async () => {
  await settleSessions([marks(row('a'))], true)
  const stored = localStorage.getItem(SETTLED_STORAGE_KEY)
  otherWindow(() => null)
  expect(isSettled(row('a'))).toBe(false)
  otherWindow(() => stored)
  expect(isSettled(row('a'))).toBe(true)
})

it('keeps chats of one id apart by gateway connection and by profile', async () => {
  await settleSessions([marks(row('a'))], true)
  expect(isSettled(row('a', { profile: 'atlas' }))).toBe(false)
  expect(isSettled(row('a', { connection_id: 'elsewhere' }))).toBe(false)
  // The same thread after a compression gave it a new id.
  expect(isSettled(row('b', { _lineage_root_id: 'a' }))).toBe(true)
})

it.each([
  ['new activity', { last_active: 101 }],
  ['another message', { message_count: 3 }],
  ['a pin', { pinned: true }],
  ['archiving', { archived: true }]
])('brings a chat back on %s, for good', async (_what, news) => {
  await settleSessions([marks(row('a'))], true)
  expect(isSettled(row('a', news))).toBe(false)
  noteListed([row('a', news)])
  expect(shelf()).toEqual([])
  expect(isSettled(row('a'))).toBe(false)
})

it('brings a chat back when it runs', async () => {
  await settleSessions([marks(row('a'))], true)
  noteWoken([row('a')])
  expect(isSettled(row('a'))).toBe(false)
})

it('keeps a reopened chat in sight where no list has it, once', async () => {
  await settleSessions([marks(row('a'))], true)
  await settleSessions([marks(row('a'))], false)
  expect(kept().map(({ id, settled_at }) => [id, settled_at])).toEqual([['a', null]])
  expect(withMarks([row('a')], $settleMarks.get())).toHaveLength(1)
})

const pinned = row('p', { pinned: true })
const pinHeld = (chat = pinned) => holdsPin(chat, $settleMarks.get())

it('settles a pinned chat here alone, and reopens it without its pin', async () => {
  await settleSessions([marks(pinned)], true)
  expect([isSettled(pinned), pinHeld()]).toEqual([true, false])

  // The gateway goes on listing it as pinned.
  noteListed([pinned])
  expect(isSettled(pinned)).toBe(true)

  await settleSessions([marks(pinned)], false)
  expect([isSettled(pinned), pinHeld()]).toEqual([false, false])
  expect(requests).toEqual([])
})

it('puts the pin back with the undo of its settle, also past a reopen that is undone first', async () => {
  const settle = await settleSessions([marks(pinned)], true)
  const reopen = await settleSessions([marks(pinned)], false)
  await undoMoves(reopen.moved)
  expect([isSettled(pinned), pinHeld()]).toEqual([true, false])
  await undoMoves(settle.moved)
  expect([isSettled(pinned), pinHeld()]).toEqual([false, true])
})

it('takes a pin that is made again, here or on the gateway', async () => {
  await settleSessions([marks(pinned)], true)
  await settleSessions([marks(pinned)], false)
  expect(pinAgain(pinned)).toBe(true)
  expect(pinHeld()).toBe(true)
  expect(pinAgain(pinned)).toBe(false)

  await settleSessions([marks(pinned)], true)
  noteListed([row('p', { pinned: false })])
  expect(isSettled(row('p', { pinned: false }))).toBe(true)
  expect(isSettled(pinned)).toBe(false)
  expect(pinHeld()).toBe(true)
})

it('undoes only the settle it was offered for', async () => {
  const first = await settleSessions([marks(row('a'))], true)
  await settleSessions([marks(row('a'))], false)
  await settleSessions([marks(row('a'))], true)
  const { refused } = await undoMoves(first.moved)
  expect(refused.map(({ why }) => why)).toEqual(['changed'])
  expect(isSettled(row('a'))).toBe(true)
})

it('acts on nothing that was seen on another gateway', async () => {
  const era = $settleEra.get()
  const { moved } = await settleSessions([marks(row('a'))], true)
  $connectionsRegistry.set({ connections: [{ id: 'x', kind: 'remote', url: 'http://x' }], primaryId: 'x' } as never)
  expect((await settleSessions([marks(row('b'))], true, { era })).moved).toEqual([])
  expect((await undoMoves(moved)).refused).toHaveLength(1)
})

it('says so when the settle could not be stored', async () => {
  vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
    throw new DOMException('full', 'QuotaExceededError')
  })
  const { moved, refused } = await settleSessions([marks(row('a'))], true)
  expect([moved, refused.map(({ why }) => why)]).toEqual([[], ['failed']])
  expect(isSettled(row('a'))).toBe(false)
})

it('reads the lists to find what is back, renamed or gone, and writes nothing to the gateway', async () => {
  await settleSessions([marks(row('back')), marks(row('renamed')), marks(row('gone'))], true)
  listed = [row('back', { last_active: 200 }), row('renamed', { title: 'New name' })]
  await loadSettledSessions()

  expect(
    kept()
      .filter(({ settled_at }) => settled_at)
      .map(({ id, title }) => [id, title])
  ).toEqual([['renamed', 'New name']])
  expect(requests.length).toBeGreaterThan(0)
  expect(requests.every(({ method = 'GET', path }) => method === 'GET' && !path.includes('settled'))).toBe(true)
})

it('keeps every settle when the lists cannot be read whole', async () => {
  await settleSessions([marks(row('a'))], true)
  answer = () => ({ errors: [{ error: 'down', profile: 'default' }], sessions: [], total: 0 })
  await loadSettledSessions()
  expect(shelf()).toEqual(['a'])
  answer = () => {
    throw new Error('offline')
  }
  await loadSettledSessions()
  expect(shelf()).toEqual(['a'])
})
