// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { rememberArchivedSession, resetArchiveUndoHistory, undoLastArchive } from '@/store/archive-undo'
import { $inboxSidebar } from '@/store/inbox-view'
import { $notifications, clearNotifications } from '@/store/notifications'
import { type SettleOutcome, type SettleRefusal, settleSessions, undoMoves } from '@/store/session-settled'
import { setPortalPreferred } from '@/store/shell-variant'
import { makeSessionInfo } from '@/test/session-info'

import { inboxListCopy } from './inbox-copy'
import { settleAndTell } from './settle-notice'

vi.mock('@/store/session-settled', async original => ({
  ...(await original<object>()),
  settleSessions: vi.fn(),
  undoMoves: vi.fn()
}))

const row = makeSessionInfo({ id: 'a', title: 'Plan the trip' })
const action = { copy: inboxListCopy('en'), refresh: () => {} }

const outcome = (settled: boolean, moved: number, ...refused: SettleRefusal[]): SettleOutcome => ({
  moved: Array.from({ length: moved }, () => ({
    era: 0,
    record: { active: 0, at: 0, count: 0, n: 1, row },
    row,
    settled
  })),
  refused: refused.map(why => ({ row, why }))
})

/** Begin an action; what is returned lets the answer to it come in. */
function begin(settled: boolean) {
  const { promise, resolve } = Promise.withResolvers<SettleOutcome>()
  vi.mocked(settleSessions).mockReturnValueOnce(promise)
  const told = settleAndTell([row], settled, {}, action)

  return async (moved: number, ...refused: SettleRefusal[]) => {
    resolve(outcome(settled, moved, ...refused))
    await told
  }
}

const settle = (moved: number, ...refused: SettleRefusal[]) => begin(true)(moved, ...refused)
const reopen = (moved: number, ...refused: SettleRefusal[]) => begin(false)(moved, ...refused)
const notices = () => $notifications.get().map(({ action: offer, kind, message }) => [kind, message, offer?.label])

beforeEach(() => {
  setPortalPreferred(true)
  $inboxSidebar.set(true)
})

afterEach(() => {
  clearNotifications()
  resetArchiveUndoHistory()
  vi.mocked(undoMoves).mockReset()
})

it('says nothing of the chats it settled', async () => {
  await settle(1)
  await settle(3)
  expect(notices()).toEqual([])
})

it.each<[SettleRefusal, string, string]>([
  ['busy', 'info', '1 still running or waiting for you.'],
  ['changed', 'info', '1 changed since, left as is.'],
  ['failed', 'warning', '1 could not be settled. Try again.'],
  ['unconfirmed', 'warning', 'No answer for 1. Check the list before you try again.']
])('says only what a settle left alone: %s', async (why, kind, message) => {
  await settle(2, why)
  expect(notices()).toEqual([[kind, message, undefined]])
})

it('says nothing of the chats it reopened, and takes away what was said of a failure once one goes through', async () => {
  await reopen(2)
  expect(notices()).toEqual([])

  await settle(0, 'failed')
  expect(notices()).toHaveLength(1)
  await reopen(1)
  expect(notices()).toEqual([])
})

it('keeps what a later action said up when an earlier one is answered', async () => {
  const settled = begin(true)
  await reopen(0, 'busy')
  await settled(1)
  expect(notices()).toEqual([['info', '1 still running or waiting for you.', undefined]])
})

const undoKey = () => undoLastArchive(vi.fn())

it('takes back the last settle or reopen with the shortcut, one at a time, without a word', async () => {
  await settle(2)
  await reopen(1)
  vi.mocked(undoMoves).mockResolvedValueOnce(outcome(true, 1)).mockResolvedValueOnce(outcome(false, 2))

  expect(undoKey()).toBe(true)
  expect(vi.mocked(undoMoves).mock.calls.map(([moves]) => [moves.length, moves[0].settled])).toEqual([[1, false]])
  expect(notices()).toEqual([])

  expect(undoKey()).toBe(true)
  expect(vi.mocked(undoMoves).mock.calls[1][0].map(move => move.settled)).toEqual([true, true])
  expect(notices()).toEqual([])
  expect(undoKey()).toBe(false)
})

it('says of an undone reopen only what could not be settled again', async () => {
  await reopen(1)
  vi.mocked(undoMoves).mockResolvedValueOnce(outcome(true, 0, 'changed'))
  undoKey()
  await vi.waitFor(() => expect(notices()).toEqual([['info', '1 changed since, left as is.', undefined]]))
})

it('leaves a chat archived since to be restored first', async () => {
  await settle(1)
  rememberArchivedSession({ sessionId: 'archived' })
  const restore = vi.fn(async () => true)

  undoLastArchive(restore)
  expect(restore).toHaveBeenCalledWith('archived', undefined)
  expect(undoMoves).not.toHaveBeenCalled()
})
