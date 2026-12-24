import assert from 'node:assert/strict'

import { test } from 'vitest'

import { buildSidebarSessionSliceParams, fetchAllProfilesSessionsPerProfile } from './profile-session-routing'
import { sessionListSortField } from './session-slice-assembly'

test('remote sidebar slices leave settled chats out of recents and messaging when the sidebar asks', () => {
  const slices = buildSidebarSessionSliceParams(new URLSearchParams({ settled: 'exclude' }))

  assert.equal(slices.recents.get('settled'), 'exclude')
  assert.equal(slices.messaging.get('settled'), 'exclude')
  assert.equal(slices.cron.get('settled'), null)
  assert.equal(buildSidebarSessionSliceParams(new URLSearchParams()).recents.get('settled'), null)
})

test('a merged settled page leads with the chat settled last, whichever profile was active most recently', async () => {
  const pages: Record<string, unknown> = {
    default: {
      sessions: [{ id: 'busy', profile: 'default', last_active: 900, settled_at: 1_000 }],
      profile_totals: { default: 1 }
    },
    work: {
      sessions: [{ id: 'months-old', profile: 'work', last_active: 10, settled_at: 2_000 }],
      profile_totals: { work: 1 }
    }
  }

  const page = (offset: number) =>
    fetchAllProfilesSessionsPerProfile(
      `/api/profiles/sessions?limit=1&offset=${offset}&settled=only`,
      ['default', 'work'],
      async profile => pages[profile]
    ) as Promise<any>

  assert.deepEqual(
    (await page(0)).sessions.map((s: any) => s.id),
    ['months-old']
  )
  assert.deepEqual(
    (await page(1)).sessions.map((s: any) => s.id),
    ['busy']
  )
  assert.equal(sessionListSortField(new URLSearchParams('settled=only&order=recent')), 'settled_at')
  assert.equal(sessionListSortField(new URLSearchParams('settled=exclude')), 'last_active')
  assert.equal(sessionListSortField(new URLSearchParams('order=created')), 'started_at')
})
