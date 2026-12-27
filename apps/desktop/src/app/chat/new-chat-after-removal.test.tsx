// Where new chats start once a machine was removed, in this window or in another: where the window is, by every way there
// is to start one, and never on the machine that is gone. The real path, from the shell's list of machines to what goes
// out on the sockets. Only the shell and the sockets are doubles.
import { useStore } from '@nanostores/react'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { useMemo, useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createSessionRpcDispatcher } from '@/app/contrib/session-rpc-dispatcher'
import { useFreshSessionRequest } from '@/app/contrib/wiring-effects'
import { takeGatewaySurvivor } from '@/app/gateway/hooks/gateway-hmr-survivor'
import { useGatewayBoot } from '@/app/gateway/hooks/use-gateway-boot'
import { useGatewayRequest } from '@/app/gateway/hooks/use-gateway-request'
import { useSessionActions } from '@/app/session/hooks/use-session-actions'
import { useSessionStateCache } from '@/app/session/hooks/use-session-state-cache'
import { disconnectSavedConnection } from '@/app/settings/disconnect-connection'
import { setInboxSidebar } from '@/store/chat-inbox'
import { $activeConnectionId, $connectionsRegistry, _resetConnectionsForTests } from '@/store/connections'
import { clearProfilePick } from '@/store/default-profile'
import { closeSecondaryGateways, setPrimaryGateway, setPrimaryGatewayConnectionId } from '@/store/gateway'
import { $notifications, clearNotifications } from '@/store/notifications'
import {
  $activeGatewayProfile,
  $gatewaySwapTarget,
  $newChatProfile,
  $newChatRoute,
  captureNewChatSource
} from '@/store/profile'
import {
  $activeSessionId,
  $gatewayState,
  $selectedStoredSessionId,
  _resetSessionOwnerHintsForTests,
  setActiveSessionId,
  setAwaitingResponse,
  setBusy,
  setConnection,
  setMessages,
  setSelectedStoredSessionId,
  setSessions
} from '@/store/session'
import { _resetSessionOwnerHoldsForTests, clearAllSessionStates, saveTiles } from '@/store/session-states'
import { $shellChoice } from '@/store/shell-variant'
import { REQUIRED_BACKEND_CONTRACT } from '@/store/updates'
import { FakeWebSocket } from '@/test/fake-gateway-socket'

import { giveDraftTo, useDraftAgents } from './draft-agent'
import { useOrchestrator } from './sidebar/inbox/use-orchestrator'
import { newSessionSplitTarget, startSimplifiedAgentSession } from './sidebar/simplified-new-session-model'

// It would dial every machine for as long as the worker lives.
vi.mock('@/store/gateway-persistence', () => ({ keepGatewaysConnected: () => undefined }))

/** The machines that a chat was made on, in order. */
let madeOn: string[] = []

/** A gateway that answers whatever it is asked. */
class Machine extends FakeWebSocket {
  send(data: string) {
    const { id, method } = JSON.parse(data) as { id: string; method: string }
    const n = madeOn.length

    if (method === 'session.create') {
      madeOn.push(new URL(this.url).hostname)
    }

    const result =
      method === 'session.create'
        ? {
            info: { desktop_contract: REQUIRED_BACKEND_CONTRACT },
            session_id: `live-${n}`,
            stored_session_id: `chat-${n}`
          }
        : {}

    queueMicrotask(() =>
      (this as unknown as { emit: (type: string, event: object) => void }).emit('message', {
        data: JSON.stringify({ id, jsonrpc: '2.0', result })
      })
    )
  }
}

type Shell = Window['hermesDesktop']
type Heard = Parameters<NonNullable<NonNullable<Shell['connections']>['onChanged']>>[0]

/** The shell, which tells every window of a machine that was removed. The office's gateway is this window's own, by its
 *  address. */
function installShell(kind: 'cloud' | 'remote') {
  const windows = new Set<Heard>()
  const row = (id: string) => ({
    id,
    kind: id === 'local' ? 'local' : kind,
    label: id,
    tokenPreview: null,
    tokenSet: false
  })
  let registry = {
    connections: ['local', 'office', 'studio'].map(row),
    primary: 'office',
    secureTokenStorage: true,
    version: 2
  }

  const at = (connectionId: string, profile?: null | string) => {
    if (!registry.connections.some(({ id }) => id === connectionId)) {
      throw new Error(`No connection with id "${connectionId}"`)
    }

    return {
      authMode: 'token',
      baseUrl: `http://${connectionId}`,
      connectionId,
      mode: connectionId === 'local' ? 'local' : 'remote',
      profile: profile || 'default',
      registryScoped: true,
      token: 'token',
      wsUrl: `ws://${connectionId}/api/ws?token=token`
    }
  }

  const hears = () => () => undefined

  window.hermesDesktop = {
    api: async () => ({ backends: [] }),
    connections: {
      list: async () => registry,
      onChanged: (heard: Heard) => {
        windows.add(heard)

        return () => windows.delete(heard)
      },
      remove: async (connectionId: string) => {
        const connections = registry.connections.filter(({ id }) => id !== connectionId)

        registry = { ...registry, connections, primary: 'local' }
        windows.forEach(heard => heard({ connectionId, reason: 'removed' }))

        return { ok: true, registry }
      },
      setLastUsed: async () => ({ ok: true, registry })
    },
    getBootProgress: async () => ({
      error: null,
      message: '',
      phase: 'init',
      progress: 0,
      running: true,
      timestamp: 0
    }),
    getConnection: async (profile?: null | string) => at('office', profile),
    getConnectionFor: async ({ connectionId, profile }: { connectionId: string; profile: string }) =>
      at(connectionId, profile),
    getGatewayWsUrl: async (connection?: { wsUrl?: string }) => connection?.wsUrl ?? at('office').wsUrl,
    onBackendExit: hears,
    onBootProgress: hears,
    onConnectionApplied: hears,
    onPowerResume: hears,
    onWindowStateChanged: hears,
    profile: { get: async () => ({ profile: 'default' }) },
    revalidateConnection: async () => ({ ok: true, rebuilt: false })
  } as never
}

/** The window's part, put together as contrib/wiring does. */
function useAppWindow() {
  useGatewayBoot({
    beforeConnectionSwitch: () => undefined,
    handleGatewayEvent: () => undefined,
    handleServerRequest: () => false,
    onConnectionReady: () => undefined,
    onGatewayReady: () => undefined,
    refreshHermesConfig: async () => undefined,
    refreshSessions: async () => undefined
  })

  const activeSessionId = useStore($activeSessionId)
  const selectedStoredSessionId = useStore($selectedStoredSessionId)
  const busyRef = useRef(false)

  const cache = useSessionStateCache({
    activeSessionId,
    busyRef,
    selectedStoredSessionId,
    setAwaitingResponse,
    setBusy,
    setMessages
  })

  const { runtimeIdByStoredSessionIdRef, selectedStoredSessionIdRef, sessionStateByRuntimeIdRef } = cache
  const { requestGateway: ambientRequest } = useGatewayRequest()

  const requestGateway = useMemo(
    () =>
      createSessionRpcDispatcher({
        ambientRequest,
        runtimeIdByStoredSessionIdRef,
        selectedStoredSessionIdRef,
        sessionStateByRuntimeIdRef
      }),
    [ambientRequest, runtimeIdByStoredSessionIdRef, selectedStoredSessionIdRef, sessionStateByRuntimeIdRef]
  )

  const actions = useSessionActions({
    ...cache,
    activeSessionId,
    busyRef,
    creatingSessionRef: useRef(false),
    getRouteToken: () => 'route',
    getRoutedStoredSessionId: () => null,
    navigate: vi.fn(),
    requestGateway,
    routedSessionId: null,
    selectedStoredSessionId
  })

  useDraftAgents(actions.openNewSessionTile)
  useFreshSessionRequest(actions.startFreshSessionDraft)

  return { ...actions, usual: useOrchestrator() }
}

let app: { current: ReturnType<typeof useAppWindow> }

/** Whatever the window is on its way to, it is there. */
const arrived = () => act(() => vi.waitFor(() => expect($gatewaySwapTarget.get()).toBeNull()))
const windowIsOn = (machine: string) => waitFor(() => expect($activeConnectionId.get()).toBe(machine))
const send = () => act(async () => void (await app.current.createBackendSessionForSend('Plan the week.')))

/** Every way there is to start another chat than the open one, up to its being made. */
const WAYS = {
  'New chat in the sidebar': async () => {
    act(() => startSimplifiedAgentSession(app.current.usual))
    await arrived()
    await send()
  },
  'New session of the menus': async () => {
    act(() => app.current.selectSidebarItem({ action: 'new-session' } as never))
    await arrived()
    await send()
  },
  'Quick Entry': () => act(async () => void (await app.current.submitTextToNewSession('Plan the week.'))),
  'a split from New chat': () =>
    act(async () => void (await app.current.openNewSessionTile('right', newSessionSplitTarget(app.current.usual)))),
  'the + of the tabs': () => act(async () => void (await app.current.openNewSessionTile('center')))
}

const originalWebSocket = globalThis.WebSocket
const quietly = () => undefined

beforeEach(() => {
  takeGatewaySurvivor()?.gateway.close()
  madeOn = []
  FakeWebSocket.mode = 'open'
  FakeWebSocket.instances = []
  globalThis.WebSocket = Machine as never
  vi.spyOn(console, 'error').mockImplementation(quietly)
  vi.spyOn(console, 'warn').mockImplementation(quietly)
  $shellChoice.set(true)
  setInboxSidebar(true)
  $gatewayState.set('idle')
  setConnection(null)
})

afterEach(() => {
  cleanup()
  takeGatewaySurvivor()?.gateway.close()
  closeSecondaryGateways()
  setPrimaryGateway(null)
  setPrimaryGatewayConnectionId(null)
  _resetConnectionsForTests()
  $connectionsRegistry.set(null)
  $activeGatewayProfile.set('default')
  saveTiles([])
  clearAllSessionStates()
  clearNotifications()
  setSessions([])
  setActiveSessionId(null)
  setSelectedStoredSessionId(null)
  setConnection(null)
  $newChatRoute.set(null)
  $newChatProfile.set(null)
  captureNewChatSource(null)
  clearProfilePick()
  _resetSessionOwnerHintsForTests({ storage: true })
  _resetSessionOwnerHoldsForTests()
  $shellChoice.set(null)
  globalThis.WebSocket = originalWebSocket
  Reflect.deleteProperty(window, 'hermesDesktop')
  vi.restoreAllMocks()
})

/** A window on the office's gateway, whose new chat is given an agent of its own, there or elsewhere. */
async function chooseAgentOn(connectionId: string, kind: 'cloud' | 'remote') {
  installShell(kind)
  app = renderHook(useAppWindow).result
  await waitFor(() => expect($gatewayState.get()).toBe('open'))
  await windowIsOn('office')
  await waitFor(() => expect($connectionsRegistry.get()?.connections).toHaveLength(3))
  act(() => giveDraftTo({ connectionId, profile: 'atlas' }))
  await arrived()
  await windowIsOn(connectionId)
  expect($activeGatewayProfile.get()).toBe('atlas')
}

const inSettings = () => disconnectSavedConnection('office', { activeConnectionId: $activeConnectionId.get() })
const inAnotherWindow = () => window.hermesDesktop.connections!.remove('office')

describe.each([
  { chosenOn: 'local', kind: 'remote', removed: 'in Settings', removes: inSettings, windowGoesTo: 'local' },
  { chosenOn: 'office', kind: 'remote', removed: 'in Settings', removes: inSettings, windowGoesTo: 'local' },
  { chosenOn: 'studio', kind: 'cloud', removed: 'as a cloud agent', removes: inSettings, windowGoesTo: 'studio' },
  { chosenOn: 'local', kind: 'remote', removed: 'in another window', removes: inAnotherWindow, windowGoesTo: 'local' }
] as const)(
  'the machine where new chats start is removed $removed, after an agent on $chosenOn was chosen for one',
  ({ chosenOn, kind, removes, windowGoesTo }) => {
    describe.each([
      { draft: 'is still unsent', then: async () => undefined },
      { draft: 'has been sent', then: send }
    ])('and that one $draft', ({ then }) => {
      it.each(Object.entries(WAYS))('%s starts where the window is', async (_way, start) => {
        await chooseAgentOn(chosenOn, kind)
        await then()
        await act(async () => void (await removes()))
        await waitFor(() => expect($connectionsRegistry.get()?.connections).toHaveLength(2))
        await arrived()
        await windowIsOn(windowGoesTo)
        madeOn = []

        await start()
        expect(madeOn).toEqual([windowGoesTo])
        expect($notifications.get()).toEqual([])
      })
    })
  }
)
