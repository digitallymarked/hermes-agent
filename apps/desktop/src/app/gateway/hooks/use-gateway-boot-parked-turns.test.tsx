// With the Inbox, a turn a gateway went silent about is parked for that gateway's word
// (store/unanswered-turns.ts). The word comes over the gateway's own socket and nothing else: a question the
// agent asks, the turn's end with its notification and label. So the socket has to stay for as long as the
// turn waits. Real boot hook, registry, socket client and message stream; only the network and Electron are fakes.
import { QueryClient } from '@tanstack/react-query'
import { act, cleanup, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { useMessageStream } from '@/app/session/hooks/use-message-stream'
import type { ClientSessionState } from '@/app/types'
import { createClientSessionState } from '@/lib/chat-runtime'
import { $inboxSidebarChoice, setInboxSidebar } from '@/store/chat-inbox'
import { closeSecondaryGateways, openGatewayForAgent, SECONDARY_MIN_LIFETIME_MS } from '@/store/gateway'
import { $inboxOutcomes } from '@/store/inbox-outcomes'
import { __resetTrackedDesktopChatSessionsForTests, noteDesktopChatSession } from '@/store/native-notifications'
import { $activeGatewayProfile } from '@/store/profile'
import { clearAllPrompts } from '@/store/prompts'
import { $connection, $unreadFinishedSessionIds } from '@/store/session'
import { $sessionDotStateById } from '@/store/session-dot-state'
import {
  $sessionStates,
  $workingSessionIds,
  clearAllSessionStates,
  confirmReconnectSettlesExcept,
  parkedReconnects,
  publishSessionState
} from '@/store/session-states'
import { $shellChoice } from '@/store/shell-variant'
import { noteSilentTurnChecked, UNANSWERED_PATIENCE_MS } from '@/store/unanswered-turns'

import { FakeWebSocket } from '../../../test/fake-gateway-socket'

import { takeGatewaySurvivor } from './gateway-hmr-survivor'
import { useGatewayBoot } from './use-gateway-boot'

const primary = {
  authMode: 'token' as const,
  baseUrl: 'https://desk.example.com',
  connectionId: 'desk',
  profile: 'default',
  token: 't',
  wsUrl: 'wss://desk.example.com/api/ws?token=t'
}

const homelab = {
  ...primary,
  baseUrl: 'https://homelab.example.com',
  connectionId: 'homelab',
  profile: 'scout',
  wsUrl: 'wss://homelab.example.com/api/ws?token=t'
}

const noop = async () => undefined
const nothing = () => () => undefined
const notify = vi.fn(async () => true)
const originalWebSocket = globalThis.WebSocket

function Harness() {
  const states = useRef(new Map<string, ClientSessionState>())

  const stream = useMessageStream({
    activeSessionIdRef: useRef(null),
    hydrateFromStoredSession: noop,
    queryClient: useRef(new QueryClient()).current,
    refreshHermesConfig: noop,
    refreshSessions: noop,
    sessionStateByRuntimeIdRef: states,
    updateSessionState: (id, updater) => {
      const next = updater($sessionStates.get()[id] ?? createClientSessionState('chat'))
      states.current.set(id, next)
      publishSessionState(id, next)

      return next
    }
  })

  useGatewayBoot({
    beforeConnectionSwitch: () => undefined,
    handleGatewayEvent: stream.handleGatewayEvent,
    handleServerRequest: stream.handleServerRequest,
    onConnectionReady: () => undefined,
    onGatewayReady: () => undefined,
    refreshHermesConfig: noop,
    refreshSessions: noop
  })

  return null
}

const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const homelabSockets = () => FakeWebSocket.instances.filter(socket => socket.url === homelab.wsUrl)
const isOpen = (socket: FakeWebSocket) => socket.readyState === FakeWebSocket.OPEN
const receives = (socket: FakeWebSocket, frame: object) =>
  act(() => socket['emit']('message', { data: JSON.stringify({ jsonrpc: '2.0', ...frame }) }))

/** The gateway says something about the chat's turn. */
const says = (socket: FakeWebSocket, type: string, payload = {}) =>
  receives(socket, {
    method: 'event',
    params: { authority_epoch: 1, execution_generation: 1, payload, session_id: 'rt-1', type }
  })

function closeSurvivor() {
  takeGatewaySurvivor()?.gateway.close()
}

/** A chat runs in the background on a second gateway, past the grace the pruner gives a fresh socket. */
async function runOnHomelab(): Promise<FakeWebSocket> {
  render(<Harness />)
  await wait(0)
  const opened = openGatewayForAgent('homelab', 'scout')
  await wait(10)
  await opened
  const [socket] = homelabSockets()
  noteDesktopChatSession('rt-1')
  says(socket, 'message.start')
  expect($workingSessionIds.get()).toEqual(['chat'])
  await wait(SECONDARY_MIN_LIFETIME_MS + 1_000)

  return socket
}

beforeEach(() => {
  closeSurvivor()
  closeSecondaryGateways()
  clearAllSessionStates()
  notify.mockClear()
  vi.useFakeTimers()
  FakeWebSocket.mode = 'open'
  FakeWebSocket.instances = []
  $shellChoice.set(null)
  setInboxSidebar(true)
  $activeGatewayProfile.set('default')
  ;(globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket
  ;(window as { hermesDesktop?: unknown }).hermesDesktop = {
    getBootProgress: async () => ({ error: null, phase: 'init', progress: 0, running: true }),
    getConnection: async () => primary,
    getConnectionFor: async () => homelab,
    getGatewayWsUrl: async () => primary.wsUrl,
    getGatewayWsUrlFor: async () => homelab.wsUrl,
    notify,
    notifySupported: async () => true,
    onBackendExit: nothing,
    onBootProgress: nothing,
    onConnectionApplied: nothing,
    onPowerResume: nothing,
    onWindowStateChanged: nothing,
    profile: { get: async () => ({ profile: 'default' }) },
    revalidateConnection: async () => ({ ok: true, rebuilt: false })
  }
})

afterEach(() => {
  cleanup()
  closeSurvivor()
  closeSecondaryGateways()
  clearAllPrompts()
  clearAllSessionStates()
  __resetTrackedDesktopChatSessionsForTests()
  $activeGatewayProfile.set('default')
  $connection.set(null)
  $inboxOutcomes.set({})
  $inboxSidebarChoice.set(null)
  $unreadFinishedSessionIds.set([])
  vi.useRealTimers()
  ;(globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket
  delete (window as { hermesDesktop?: unknown }).hermesDesktop
})

it('a gateway that comes back minutes after its turn was let go is heard: what the agent asks, and how the turn ended', async () => {
  const socket = await runOnHomelab()
  FakeWebSocket.mode = 'fail'
  act(() => socket.drop())

  // Each check on the silent turn goes unanswered, until the Inbox lets it go.
  act(() => noteSilentTurnChecked('rt-1', 'unknown'))
  await wait(UNANSWERED_PATIENCE_MS)
  act(() => noteSilentTurnChecked('rt-1', 'unknown'))
  expect($workingSessionIds.get()).toEqual([])
  await wait(3 * 60_000)

  // The next redial is up to 15 s away, and the 4 s after it connects keep the system's notifications quiet.
  FakeWebSocket.mode = 'open'
  await wait(20_000)
  const back = homelabSockets().at(-1)!
  expect(isOpen(back)).toBe(true)

  receives(back, { id: 'srq-1', method: 'approval', params: { command: 'make', request_id: 'q1', session_id: 'rt-1' } })
  expect($sessionDotStateById.get().chat).toBe('needs-input')

  says(back, 'message.complete', { status: 'complete', text: 'Done' })
  expect(Object.values($inboxOutcomes.get()).map(outcome => outcome.kind)).toEqual(['finished'])
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'turnDone', sessionId: 'rt-1' }))
})

it('the socket stays for as long as a turn waits for its gateway’s word, and no longer', async () => {
  const socket = await runOnHomelab()
  act(() => socket.drop())
  await wait(16_000)
  // Back at once: its reconnect retired the claim, and what became of the turn is still to be said.
  expect([...parkedReconnects.keys()]).toEqual(['chat'])
  await wait(3 * 60_000)
  expect(homelabSockets().filter(isOpen)).toHaveLength(1)

  act(() => confirmReconnectSettlesExcept(new Set(), () => true))
  await wait(60_000)
  expect(homelabSockets().filter(isOpen)).toHaveLength(0)
})
