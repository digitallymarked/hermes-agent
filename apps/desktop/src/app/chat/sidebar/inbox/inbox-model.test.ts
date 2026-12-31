import { expect, it } from 'vitest'

import type { SessionInfo } from '@/hermes'
import type { SessionDotState } from '@/store/session-dot-state'
import { makeSessionInfo } from '@/test/session-info'

import { arrangeInbox } from './inbox-model'

it('leaves what waits, is unread or quiet in the order given, and takes only running and settled chats out of it', () => {
  const states: Record<string, SessionDotState> = {
    asks: 'needs-input',
    quiet: 'idle',
    read: 'unread',
    runs: 'working',
    parked: 'delegating',
    settled: 'unread',
    settledLater: 'idle'
  }

  const settledAt: Record<string, number> = { asks: 5, runs: 6, settled: 10, settledLater: 20 }
  const rows = Object.keys(states).map(id => makeSessionInfo({ id, settled_at: settledAt[id] ?? null }))
  const sections = arrangeInbox(rows, row => states[row.id])

  expect(
    Object.fromEntries(Object.entries(sections).map(([name, chats]) => [name, chats.map((row: SessionInfo) => row.id)]))
  ).toEqual({
    chats: ['asks', 'quiet', 'read'],
    settled: ['settledLater', 'settled'],
    working: ['runs', 'parked']
  })
})
