import assert from 'node:assert/strict'

import { test } from 'vitest'

import { buildSidebarSessionSliceParams } from './profile-session-routing'
import { sessionListSortKey } from './session-slice-assembly'

test('the sidebar leaves settled chats out of recents and messaging only where it asks to', () => {
  const slices = buildSidebarSessionSliceParams(new URLSearchParams({ settled: 'exclude' }))

  assert.equal(slices.recents.get('settled'), 'exclude')
  assert.equal(slices.messaging.get('settled'), 'exclude')
  assert.equal(slices.cron.get('settled'), null)
  assert.equal(buildSidebarSessionSliceParams(new URLSearchParams()).recents.get('settled'), null)
})

test('merged settled chats go by when they were settled, before the open ones of an older gateway', () => {
  const rows = [
    { id: 'older-gateway', last_active: 9000, started_at: 9000 },
    { id: 'settled-first', last_active: 800, settled_at: 100, started_at: 1 },
    { id: 'settled-last', last_active: 10, settled_at: 300, started_at: 1 }
  ]

  const ordered = (params: Record<string, string>) => {
    const key = sessionListSortKey(new URLSearchParams(params))

    return rows.toSorted((a, b) => key(b) - key(a)).map(({ id }) => id)
  }

  assert.deepEqual(ordered({ settled: 'only' }), ['settled-last', 'settled-first', 'older-gateway'])
  assert.deepEqual(ordered({}), ['older-gateway', 'settled-first', 'settled-last'])
})
