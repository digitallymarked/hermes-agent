// Where the branch of a chat that is not open in main goes: into a tab of its own, or, with the Inbox, which has
// none, into the place of the open chat.
import { cleanup, render, waitFor } from '@testing-library/react'
import type { MutableRefObject } from 'react'
import { useEffect } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { getAllSessionMessages, type SessionInfo } from '@/hermes'
import { $inboxSidebarChoice, setInboxSidebar } from '@/store/chat-inbox'
import { $selectedStoredSessionId, setConnection, setSelectedStoredSessionId, setSessions } from '@/store/session'
import { $sessionTiles } from '@/store/session-states'

import { sessionRoute } from '../../../routes'
import type { ClientSessionState } from '../../../types'

import { useSessionActions } from './index'

vi.mock('@/hermes', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deleteSession: vi.fn(),
  getSession: vi.fn(),
  getAllSessionMessages: vi.fn(),
  getLatestSessionMessages: vi.fn(),
  listAllProfileSessions: vi.fn(),
  setApiRequestProfile: vi.fn(),
  setSessionArchived: vi.fn()
}))

vi.mock('@/store/profile', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureGatewayAgent: vi.fn().mockResolvedValue(undefined),
  ensureGatewayProfile: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('@/components/pane-shell/tree/store', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  noteActiveTreeGroup: vi.fn(),
  revealTreePane: vi.fn()
}))

const parent: SessionInfo = {
  ended_at: null,
  id: 'stored-parent',
  input_tokens: 0,
  is_active: false,
  last_active: 1,
  message_count: 1,
  model: null,
  output_tokens: 0,
  preview: null,
  source: 'desktop',
  started_at: 1,
  title: 'stored',
  tool_call_count: 0
}

type BranchStoredSession = (storedSessionId: string) => Promise<boolean>

function BranchHarness({
  navigate,
  onReady,
  requestGateway,
  selectedStoredSessionId
}: {
  navigate: ReturnType<typeof vi.fn>
  onReady: (branchStoredSession: BranchStoredSession) => void
  requestGateway: <T>(method: string, params?: Record<string, unknown>) => Promise<T>
  selectedStoredSessionId: string
}) {
  const ref = <T,>(value: T): MutableRefObject<T> => ({ current: value })

  const { branchStoredSession } = useSessionActions({
    activeSessionId: null,
    activeSessionIdRef: ref<string | null>(null),
    busyRef: ref(false),
    creatingSessionRef: ref(false),
    ensureSessionState: () => ({}) as ClientSessionState,
    getRouteToken: () => 'token',
    getRoutedStoredSessionId: () => null,
    navigate: navigate as never,
    requestGateway,
    resetViewSync: vi.fn(),
    routedSessionId: null,
    runtimeIdByStoredSessionIdRef: ref(new Map<string, string>()),
    selectedStoredSessionId,
    selectedStoredSessionIdRef: ref<string | null>(selectedStoredSessionId),
    sessionStateByRuntimeIdRef: ref(new Map<string, ClientSessionState>()),
    syncSessionStateToView: vi.fn(),
    updateSessionState: () => ({}) as ClientSessionState
  })

  useEffect(() => {
    onReady(branchStoredSession)
  }, [branchStoredSession, onReady])

  return null
}

beforeEach(() => setConnection({ mode: 'local' } as never))

afterEach(() => {
  cleanup()
  setSessions([])
  $sessionTiles.set([])
  setSelectedStoredSessionId(null)
  $inboxSidebarChoice.set(null)
  vi.restoreAllMocks()
})

/** The user is looking at "stored-other" and right-clicks a DIFFERENT, unrelated session ("stored-parent") in the
 *  sidebar to branch it. */
async function branchFromSidebar() {
  const requestGateway = vi.fn(async (method: string) => {
    if (method === 'session.create' || method === 'session.branch_stored') {
      return { session_id: 'branch-runtime', stored_session_id: 'branch-stored' } as never
    }

    if (method === 'session.resume') {
      return {
        info: {},
        message_count: 0,
        messages: [],
        resumed: 'branch-stored',
        session_id: 'branch-runtime',
        session_key: 'branch-stored'
      } as never
    }

    return {} as never
  })

  setSessions([parent])
  setSelectedStoredSessionId('stored-other')
  vi.mocked(getAllSessionMessages).mockResolvedValue({
    messages: [{ content: 'branch me', role: 'user', timestamp: 1 }],
    session_id: 'stored-parent'
  } as never)

  const navigate = vi.fn()
  let branchStoredSession: BranchStoredSession | null = null
  render(
    <BranchHarness
      navigate={navigate}
      onReady={branch => (branchStoredSession = branch)}
      requestGateway={requestGateway}
      selectedStoredSessionId="stored-other"
    />
  )
  await waitFor(() => expect(branchStoredSession).not.toBeNull())

  await expect(branchStoredSession!('stored-parent')).resolves.toBe(true)

  return navigate
}

it('keeps the current view when branching a different session from the sidebar (does not reintroduce #69750)', async () => {
  setInboxSidebar(false)
  const navigate = await branchFromSidebar()

  // Branching a session that is not the one currently open must not steal
  // the user's active view — "stored-other" stays selected.
  expect($selectedStoredSessionId.get()).toBe('stored-other')
  expect(navigate).not.toHaveBeenCalled()
  // The branch instead opens as its own tile.
  expect($sessionTiles.get().some(tile => tile.storedSessionId === 'branch-stored')).toBe(true)
})

it('with the Inbox the branch takes the place of the open chat, to which Back returns', async () => {
  setInboxSidebar(true)
  const navigate = await branchFromSidebar()

  expect($selectedStoredSessionId.get()).toBe('branch-stored')
  expect(navigate.mock.calls).toEqual([[sessionRoute('branch-stored'), { replace: false }]])
  expect($sessionTiles.get()).toEqual([])
})
