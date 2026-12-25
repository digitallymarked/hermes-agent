// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const gateway = vi.hoisted(() => ({ request: vi.fn() }))

vi.mock('@/store/gateway', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requestGatewayForAgent: gateway.request
}))

import { createClientSessionState } from '@/lib/chat-runtime'
import { $notifications, clearNotifications } from '@/store/notifications'
import type { PortalProject } from '@/store/portal-projects'
import { resetSettledSessions } from '@/store/session-settled'
import { clearAllSessionStates, publishSessionState } from '@/store/session-states'
import { makeSessionInfo } from '@/test/session-info'

import { portalSettleCopy } from './portal-settle-copy'
import { settleProject } from './settle-actions'

const copy = portalSettleCopy('en')
const project: PortalProject = { agents: ['default', 'scout'], backend: true, createdAt: 1, id: 'web', name: 'Website' }
const mine = { connectionId: 'local', profile: 'default' }
const scouts = { connectionId: 'local', profile: 'scout' }
const chat = (id: string, source: string, profile = 'default') =>
  makeSessionInfo({ id, last_active: 100, profile, project_id: 'web', source, started_at: 50, title: id })

const desktopChat = chat('desktop-chat', 'desktop')
const telegramChat = chat('telegram-chat', 'telegram')
const scoutChat = chat('scout-chat', 'desktop', 'scout')
const patched: [id: string, settled: unknown][] = []
const sentWith = (settled: boolean) =>
  patched
    .filter(([, value]) => value === settled)
    .map(([id]) => id)
    .sort()
/** The agents the project itself was settled for, or with `reopen` brought back for. */
const marked = (reopen: boolean) =>
  gateway.request.mock.calls
    .filter(([, , method, params]) => method === 'projects.settle' && Boolean(params.reopen) === reopen)
    .map(([, profile]) => profile)

beforeEach(() => {
  patched.length = 0
  clearNotifications()
  clearAllSessionStates()
  resetSettledSessions()
  Object.defineProperty(window, 'hermesDesktop', {
    configurable: true,
    value: {
      api: async ({ body, method, path }: { body?: { settled?: boolean }; method?: string; path: string }) => {
        const id = new URL(path, 'http://backend').pathname.split('/')[3] ?? ''

        if (method === 'PATCH') {
          patched.push([id, body?.settled])

          return { ok: true }
        }

        return { exists: true, runtime_generation: 0, runtime_revision: 0, session_id: id, sessions: [], total: 0 }
      }
    }
  })
  // The backend's own read of a project lists its local chats, not the messaging ones.
  gateway.request.mockImplementation(async (_connectionId: unknown, profile: unknown, method: string) =>
    method === 'projects.project_sessions' && profile === 'default'
      ? { project: { id: 'web', repos: [{ groups: [{ sessions: [desktopChat] }] }] } }
      : {}
  )
})

afterEach(() => {
  Reflect.deleteProperty(window, 'hermesDesktop')
  gateway.request.mockReset()
})

it('settling a backend project settles the messaging chats the sidebar files under it, and Undo reopens the same chats', async () => {
  const settled = await settleProject([{ loaded: [desktopChat, telegramChat], owner: mine, project }], copy, vi.fn())

  expect(settled).toBe(true)
  expect(sentWith(true)).toEqual(['desktop-chat', 'telegram-chat'])
  expect($notifications.get()[0].message).toBe('Settled Website with 2 chats.')

  $notifications.get()[0].action!.onClick()
  await vi.waitFor(() => expect(sentWith(false)).toEqual(['desktop-chat', 'telegram-chat']))
})

it('a project shared between agents is settled for each of them, and stays for all while one of their chats runs', async () => {
  publishSessionState('runtime-scout', { ...createClientSessionState('scout-chat'), busy: true })

  const settled = await settleProject(
    [
      { loaded: [desktopChat], owner: mine, project },
      { loaded: [scoutChat], owner: scouts, project }
    ],
    copy,
    vi.fn()
  )

  expect(settled).toBe(false)
  expect(sentWith(true)).toEqual(['desktop-chat'])
  // Marked for both first, then taken back for both: the project is one, and it is not settled yet.
  expect(marked(false)).toEqual(['default', 'scout'])
  expect(marked(true)).toEqual(['default', 'scout'])
  expect($notifications.get()[0].message).toBe(
    'Settled 1 chat in Website. 1 still running or waiting for you. Website stays in the list until then.'
  )

  $notifications.get()[0].action!.onClick()
  await vi.waitFor(() => expect(sentWith(false)).toEqual(['desktop-chat']))
})

it('a project that cannot be marked for one of its agents is left unmarked for all, with nothing settled', async () => {
  gateway.request.mockImplementation(async (_connectionId: unknown, profile: unknown, method: string) => {
    if (method === 'projects.settle' && profile === 'scout') {
      throw new Error('gateway unavailable')
    }

    return {}
  })

  await expect(
    settleProject(
      [
        { loaded: [desktopChat], owner: mine, project },
        { loaded: [scoutChat], owner: scouts, project }
      ],
      copy,
      vi.fn()
    )
  ).rejects.toThrow('gateway unavailable')

  expect(patched).toEqual([])
  expect(marked(true)).toEqual(['default'])
  expect($notifications.get()).toEqual([])
})
