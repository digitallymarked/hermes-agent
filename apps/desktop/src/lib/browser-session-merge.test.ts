// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import { $connection } from '@/store/session'
import { clearWebappSession, seedWebappSession } from '@/test/webapp-session'

import { installBrowserDesktopBridge } from './browser-desktop-bridge'
import type { BrowserSavedConnections } from './browser-saved-connections'
import { fetchMergedBrowserSessions } from './browser-session-merge'
import type { BrowserBootstrap } from './browser-transport'

type ServedWindow = Window & { __HERMES_DASHBOARD_PROFILE__?: string; hermesDesktop?: Window['hermesDesktop'] }

const win = window as unknown as ServedWindow

// The gateway's own caps (hermes_cli/web_routers/profiles.py): the batched sidebar reads at most 500
// recents per profile and has no offset; the per-slice list pages by offset, 500 rows a page.
const SERVER_CAP = 500

function stubGateway(chats: Record<string, number>) {
  const rows = (profile: string) =>
    Array.from({ length: chats[profile] }, (_, n) => ({
      id: `${profile}-${n}`,
      last_active: 1_000_000 - n,
      profile,
      title: `${profile} ${n}`
    }))

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL) => {
      const params = url.searchParams
      const limit = Number(params.get('limit') ?? params.get('recents_limit'))

      if (url.pathname.endsWith('/api/profiles/sessions/sidebar')) {
        const cap = Math.min(limit, SERVER_CAP)
        const recents = Object.keys(chats).flatMap(profile => rows(profile).slice(0, cap))
        const truncated = Object.fromEntries(Object.keys(chats).map(profile => [profile, chats[profile] >= cap]))

        return Response.json({
          recents: { profiles_truncated: truncated, sessions: recents },
          cron: { sessions: [] },
          messaging: { sessions: [] }
        })
      }

      if (url.pathname.endsWith('/api/profiles/sessions')) {
        if (limit > SERVER_CAP) {
          return Response.json({ detail: 'limit too large' }, { status: 422 })
        }

        const offset = Number(params.get('offset') ?? 0)
        const all = rows(params.get('profile') ?? '')

        return Response.json({ sessions: all.slice(offset, offset + limit), total: all.length })
      }

      return Response.json({})
    })
  )
}

afterEach(() => {
  delete win.__HERMES_DASHBOARD_PROFILE__
  clearWebappSession()
  Reflect.deleteProperty(win, 'hermesDesktop')
  document.documentElement.removeAttribute('data-hermes-desktop-host')
  $connection.set(null)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('a Webapp Settled shelf read', () => {
  const bootstrapFor = (connectionId: string): BrowserBootstrap => ({
    authRequired: false,
    basePath: connectionId === 'local' ? '' : `/api/relay/${connectionId}`,
    privateSession: false,
    token: 'served-token'
  })

  const relays = (...saved: string[]) => {
    const gateways = saved.map(id => ({ id }))

    return { cachedGateways: () => null, gateways: async () => gateways } as unknown as BrowserSavedConnections
  }

  /** Each gateway answers with its own settled chats, newest settle first, a page at a time. */
  function stubShelves(shelves: Record<string, { id: string; last_active: number; settled_at?: number }[]>) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL) => {
        const rows = shelves[url.pathname.replace(/\/api\/profiles\/sessions$/, '')] ?? []
        const offset = Number(url.searchParams.get('offset') ?? 0)
        const sessions = rows.slice(offset, offset + Number(url.searchParams.get('limit')))

        return Response.json({ sessions: sessions.map(row => ({ ...row, profile: 'default' })), total: rows.length })
      })
    )
  }

  const read = (saved: string[], offset: number) =>
    fetchMergedBrowserSessions<{ sessions: { id: string }[]; total: number }>(
      { path: `/api/profiles/sessions?limit=1&offset=${offset}&order=recent&profile=all&settled=only` },
      relays(...saved),
      bootstrapFor
    )

  // The desktop app's merge (electron/profile-session-routing.settled.test.ts) holds the same order.
  it('leads with the chat settled last, whichever gateway was active most recently', async () => {
    stubShelves({
      '': [{ id: 'busy', last_active: 900, settled_at: 1_000 }],
      '/api/relay/studio': [{ id: 'months-old', last_active: 10, settled_at: 2_000 }]
    })

    // The first page keeps a page of each gateway; a later one is a window of the merged order.
    expect((await read(['studio'], 0)).sessions.map(row => row.id)).toEqual(['months-old', 'busy'])
    expect((await read(['studio'], 1)).sessions.map(row => row.id)).toEqual(['busy'])
  })

  it('neither lists nor counts the open chats of a gateway older than settling, which ignores what is asked', async () => {
    stubShelves({
      '': [
        { id: 'second', last_active: 10, settled_at: 2_000 },
        { id: 'first', last_active: 10, settled_at: 1_000 }
      ],
      '/api/relay/attic': [1, 2, 3].map(n => ({ id: `open-${n}`, last_active: 9_000 }))
    })
    const pages = [await read(['attic'], 0), await read(['attic'], 1)]

    expect(pages.map(page => page.sessions.map(row => row.id))).toEqual([['second'], ['first']])
    expect(pages.map(page => page.total)).toEqual([2, 2])
  })

  it('pages one gateway by settle time too', async () => {
    stubShelves({
      '': [
        { id: 'months-old', last_active: 10, settled_at: 2_000 },
        { id: 'busy', last_active: 900, settled_at: 1_000 }
      ]
    })

    expect((await read([], 1)).sessions.map(row => row.id)).toEqual(['busy'])
  })
})

describe('a Webapp sidebar read', () => {
  // Load more past the gateway's 500-row sidebar cap got 500 rows back for a 550-row page, which
  // reads as the end of the profile's history: its older chats could never be listed.
  it('pages a profile past the gateway cap, and only the profiles that have more', async () => {
    stubGateway({ default: 700, work: 10 })
    win.__HERMES_DASHBOARD_PROFILE__ = 'default'
    seedWebappSession('served-token')
    expect(installBrowserDesktopBridge()).toBe(true)

    const sidebar = await win.hermesDesktop!.api<{
      recents: { profiles_truncated: Record<string, boolean>; sessions: { profile: string }[] }
    }>({ path: '/api/profiles/sessions/sidebar?recents_profile=all&recents_limit=550&cron_limit=50&messaging_limit=100' })

    const count = (profile: string) => sidebar.recents.sessions.filter(row => row.profile === profile).length

    expect([count('default'), count('work')]).toEqual([550, 10])
    expect(sidebar.recents.profiles_truncated).toEqual({ default: true, work: false })
  })
})
