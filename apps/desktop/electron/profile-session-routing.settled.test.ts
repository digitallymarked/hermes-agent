import assert from 'node:assert/strict'

import { test } from 'vitest'

import {
  buildSidebarSessionSliceParams,
  composeUnifiedSessionResponse,
  fetchAllProfilesSessionsPerProfile,
  fetchPrimaryProfileSessions,
  fetchProfileRemoteSessionList,
  mergeRegistrySessionRows
} from './profile-session-routing'
import { sessionListSortField } from './session-slice-assembly'

test('remote sidebar slices leave settled chats out of recents and messaging when the sidebar asks', () => {
  const slices = buildSidebarSessionSliceParams(new URLSearchParams({ settled: 'exclude' }))

  assert.equal(slices.recents.get('settled'), 'exclude')
  assert.equal(slices.messaging.get('settled'), 'exclude')
  assert.equal(slices.cron.get('settled'), null)
  assert.equal(buildSidebarSessionSliceParams(new URLSearchParams()).recents.get('settled'), null)
})

/** A gateway that has `rows`, all of one profile, and answers with a page of them. */
const gatewayWith = (rows: { profile: string }[]) => async (_target: unknown, path: string) => {
  const params = new URL(path, 'http://gateway').searchParams
  const offset = Number(params.get('offset'))

  return {
    profile_totals: { [rows[0].profile]: rows.length },
    sessions: rows.slice(offset, offset + Number(params.get('limit'))),
    total: rows.length
  }
}

/** One older than settling: it ignores the filter and lists its open chats. */
const older = gatewayWith(
  [1, 2, 3].map(n => ({ id: `open-${n}`, last_active: 9_000, profile: 'default', started_at: 9_000 }))
)

test('beside a gateway older than settling, every page of settled chats is of the other one', async () => {
  const settled = [3, 2, 1].map(n => ({ id: `settled-${n}`, last_active: 10, profile: 'work', settled_at: n * 100 }))

  // As main.ts puts the page together: the primary's own list, then each connected gateway's.
  const page = async (offset: number) => {
    const params = new URLSearchParams({ limit: '2', offset: String(offset), profile: 'all', settled: 'only' })
    const deep = new URLSearchParams({ limit: String(2 + offset), offset: '0', profile: 'all', settled: 'only' })
    const base = (await fetchPrimaryProfileSessions(params, older as never, { prefixForMerge: true })) as any
    const merged = [...base.sessions]
    const totals = { ...base.profile_totals }
    const sources = [{ backends: [{ descriptor: {}, profileLabel: null }], connectionId: 'studio', kind: 'remote' }]
    const added = await mergeRegistrySessionRows(sources as never, deep, gatewayWith(settled) as never, merged, totals)
    const order = sessionListSortField(params)
    merged.sort((a, b) => (b[order] ?? b.started_at ?? 0) - (a[order] ?? a.started_at ?? 0))

    return composeUnifiedSessionResponse(base, merged, offset, 2, base.total + added, totals, [], {
      perConnectionWindow: offset === 0
    }) as any
  }

  const pages = [await page(0), await page(2)]
  assert.deepEqual(
    pages.map(({ sessions }) => sessions.map((row: any) => row.id)),
    [['settled-3', 'settled-2'], ['settled-1']]
  )
  assert.deepEqual(
    pages.map(({ total }) => total),
    [3, 3]
  )
})

test('a remote profile on a gateway older than settling has no settled chats', async () => {
  const params = new URLSearchParams({ limit: '2', offset: '0', settled: 'only' })
  const { sessions, total } = await fetchProfileRemoteSessionList('work', params, older as never)

  assert.deepEqual({ sessions, total }, { sessions: [], total: 0 })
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
