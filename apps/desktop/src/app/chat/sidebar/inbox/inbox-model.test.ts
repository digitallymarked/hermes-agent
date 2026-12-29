import { expect, it } from 'vitest'

import type { SessionDotState } from '@/store/session-dot-state'
import { makeSessionInfo } from '@/test/session-info'

import { arrangeInbox } from './inbox-model'

it('puts each chat in one section, a settled one that runs or waits in with the live ones', () => {
  const states: Record<string, SessionDotState> = {
    asks: 'needs-input',
    quiet: 'idle',
    read: 'unread',
    runs: 'working',
    settled: 'unread',
    settledLater: 'idle'
  }

  const settledAt: Record<string, number> = { asks: 5, runs: 6, settled: 10, settledLater: 20 }
  const rows = Object.keys(states).map(id => makeSessionInfo({ id, settled_at: settledAt[id] ?? null }))
  const sections = arrangeInbox(rows, row => states[row.id])

  expect(Object.fromEntries(Object.entries(sections).map(([name, chats]) => [name, chats.map(({ id }) => id)]))).toEqual({
    finished: ['read'],
    needsInput: ['asks'],
    rest: ['quiet'],
    settled: ['settledLater', 'settled'],
    working: ['runs']
  })
})
