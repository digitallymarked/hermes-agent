// Which machine a new chat starts on, by every way there is to start one. Once a machine was removed, in this window or in
// another, it is where the window is, and never the one that is gone. With a default agent that was saved without its
// machine it is the app's own, and never the open chat's. The real path, from the shell's list of machines to what goes out
// on the sockets. Only the shell and the sockets are doubles.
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
import { $defaultProfileRoute, clearProfilePick } from '@/store/default-profile'
import { closeSecondaryGateways, setPrimaryGateway, setPrimaryGatewayConnectionId } from '@/store/gateway'
import { $notifications, clearNotifications } from '@/store/notifications'
import {
  $activeGatewayProfile,
  $gatewaySwapTarget,
  $newChatProfile,
  $newChatRoute,
  captureNewChatSource,
  ensureGatewayAgent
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
import { makeSessionInfo } from '@/test/session-info'

import { giveDraftTo, useDraftAgents } from './draft-agent'
import { useOrchestrator } from './sidebar/inbox/use-orchestrator'
import { newSessionSplitTarget, startSimplifiedAgentSession } from './sidebar/simplified-new-session-model'

// It would dial every machine for as long as the worker lives.
vi.mock('@/store/gateway-persistence', () => ({ keepGatewaysConnected: () => undefined }))

/** The machines that were asked for a chat, in order. */
let madeOn: string[] = []
/** Those that were given a text for one. */
let toldOn: string[] = []
/** Those that have no agent "work". */
let withoutWork: string[] = []
/** No two tests have a chat of the same id: the tabs of an agent that is not in front outlive a test. */
let chats = 0

/** A gateway that answers whatever it is asked. */
class Machine extends FakeWebSocket {
  send(data: string) {
    const { id, method, params } = JSON.parse(data) as { id: string; method: string; params?: { profile?: string } }
    const machine = new URL(this.url).hostname

    if (method === 'session.create') {
      chats += 1
      madeOn.push(machine)
    } else if (method === 'prompt.submit') {
      toldOn.push(machine)
    }

    const answer =
      params?.profile === 'work' && withoutWork.includes(machine)
        ? { error: { code: 4004, message: "Profile 'work' does not exist." } }
        : {
            result:
              method === 'session.create'
                ? {
                    info: { desktop_contract: REQUIRED_BACKEND_CONTRACT },
                    session_id: `live-${chats}`,
                    stored_session_id: `chat-${chats}`
                  }
                : {}
          }

    queueMicrotask(() =>
      (this as unknown as { emit: (type: string, event: object) => void }).emit('message', {
        data: JSON.stringify({ id, jsonrpc: '2.0', ...answer })
      })
    )
  }
}

type Shell = Window['hermesDesktop']
type Heard = Parameters<NonNullable<NonNullable<Shell['connections']>['onChanged']>>[0]

interface ShellSetup {
  kind?: 'cloud' | 'remote'
  machines?: string[]
  /** Where the app has its own gateway, which has every agent that is asked for by its name alone. */
  own?: string
  /** The machine that the list has for that. */
  primary?: string
}

/** The shell, which tells every window of a machine that was removed. */
function installShell({
  kind = 'remote',
  machines = ['local', 'office', 'studio'],
  own = 'office',
  primary = own
}: ShellSetup) {
  const windows = new Set<Heard>()
  const row = (id: string) => ({
    id,
    kind: id === 'local' ? 'local' : kind,
    label: id,
    tokenPreview: null,
    tokenSet: false
  })
  // One that is set by its address alone is in no list.
  const hasName = machines.includes(own)
  let registry = { connections: machines.map(row), primary, secureTokenStorage: true, version: 2 }

  const at = (connectionId: string, profile?: null | string) => {
    const isListed = registry.connections.some(({ id }) => id === connectionId)

    if (!isListed && (hasName || connectionId !== own)) {
      throw new Error(`No connection with id "${connectionId}"`)
    }

    return {
      authMode: 'token',
      baseUrl: `http://${connectionId}`,
      ...(isListed ? { connectionId, registryScoped: true } : {}),
      mode: connectionId === 'local' ? 'local' : 'remote',
      profile: profile || 'default',
      // One gateway has all the agents of the machine.
      sharedPrimary: connectionId === own && Boolean(profile) && profile !== 'default',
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
    getConnection: async (profile?: null | string) => at(own, profile),
    getConnectionFor: async ({ connectionId, profile }: { connectionId: string; profile: string }) =>
      at(connectionId, profile),
    getGatewayWsUrl: async (connection?: { wsUrl?: string }) => connection?.wsUrl ?? at(own).wsUrl,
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
  toldOn = []
  withoutWork = []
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
  $defaultProfileRoute.set(null)
  clearProfilePick()
  _resetSessionOwnerHintsForTests({ storage: true })
  _resetSessionOwnerHoldsForTests()
  $shellChoice.set(null)
  globalThis.WebSocket = originalWebSocket
  Reflect.deleteProperty(window, 'hermesDesktop')
  vi.restoreAllMocks()
})

async function openWindow(setup: ShellSetup) {
  installShell(setup)
  app = renderHook(useAppWindow).result
  await waitFor(() => expect($gatewayState.get()).toBe('open'))
  await waitFor(() => expect($connectionsRegistry.get()).not.toBeNull())
}

/** A window on the office's gateway, whose new chat is given an agent of its own, there or elsewhere. */
async function chooseAgentOn(connectionId: string, kind: 'cloud' | 'remote') {
  await openWindow({ kind })
  await windowIsOn('office')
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

describe('a default agent that was saved without its machine', () => {
  const { 'Quick Entry': fromQuickEntry, ...ownWays } = WAYS

  const openChatOf = async (connection_id: string) => {
    act(() => {
      setSessions([makeSessionInfo({ connection_id, id: 'open-chat', message_count: 2, profile: 'work' })])
      setSelectedStoredSessionId('open-chat')
    })
    await act(() => ensureGatewayAgent(connection_id, 'work'))
  }

  const newChat = async () => {
    act(() => startSimplifiedAgentSession(app.current.usual))
    await arrived()
  }

  /** Whether the chat was made or refused. */
  const tryTo = async (start: () => PromiseLike<void>) => {
    try {
      await start()
    } catch {
      // Told by who was asked for one.
    }
  }

  interface Scene {
    /** The machine whose chat is open. */
    chatOf: string
    /** The machines that have no agent of that name. */
    lacks?: string[]
    setup: ShellSetup & { own: string }
    where: string
    /** The machine that the window was opened on, where that is not the app's own (⌘⇧N there). */
    windowOf?: string
  }

  const SCENES: Scene[] = [
    { chatOf: 'local', setup: { machines: ['local'], own: 'local' }, where: 'there is one machine' },
    { chatOf: 'office', setup: { own: 'local' }, where: 'another has one of that name' },
    { chatOf: 'office', lacks: ['office'], setup: { own: 'local' }, where: 'another has none' },
    { chatOf: 'office', lacks: ['local'], setup: { own: 'local' }, where: 'only another has one' },
    // The Webapp's list is that of the machine it is served from. In the app it is so from "Make primary" to a restart.
    { chatOf: 'office', setup: { own: 'local', primary: 'office' }, where: 'the list has another for the app’s own' },
    { chatOf: 'office', setup: { own: 'local' }, where: 'the window was opened on another', windowOf: 'office' },
    { chatOf: 'studio', setup: { own: 'office' }, where: 'the app’s own gateway is on another' },
    { chatOf: 'office', setup: { own: 'lab', primary: 'local' }, where: 'the app’s own gateway has no name' }
  ]

  const enter = async ({ lacks = [], setup, windowOf }: Scene) => {
    withoutWork = lacks

    if (windowOf) {
      window.history.replaceState(null, '', `/?peer=1&profile=default&connectionId=${windowOf}`)
    }

    await openWindow(setup)
    act(() => $defaultProfileRoute.set({ connectionId: null, profile: 'work' }))
  }

  afterEach(() => {
    delete window.document.documentElement.dataset.hermesDesktopHost
    window.history.replaceState(null, '', '/')
  })

  describe.each(SCENES)('where $where', scene => {
    const { chatOf, lacks = [], setup } = scene

    beforeEach(() => enter(scene))

    it.each(Object.entries(ownWays))('starts on its own machine, whatever chat is open: %s', async (_way, start) => {
      await openChatOf(chatOf)
      await tryTo(start)

      expect(madeOn).toEqual([setup.own])
    })

    it.each(Object.entries(ownWays))('starts there after a new chat with it too: %s', async (_way, start) => {
      await newChat()
      await openChatOf(chatOf)
      await tryTo(start)

      expect(madeOn).toEqual([setup.own])
    })

    it('has the text from Quick Entry there too, or not at all', async () => {
      await newChat()
      await openChatOf(chatOf)
      await tryTo(fromQuickEntry)

      // By its name alone it is refused while another machine's chat is in front, and the text stays.
      const asked = setup.own === 'lab' ? [] : [setup.own]

      expect([madeOn, toldOn]).toEqual([asked, lacks.includes(setup.own) ? [] : asked])
    })
  })

  it('goes back to its own machine with the chat that was started with it, after a look at another', async () => {
    await enter({ chatOf: 'office', setup: { own: 'local' }, where: '' })
    await newChat()
    await openChatOf('office')
    act(() => setSelectedStoredSessionId(null))
    await send()

    expect(madeOn).toEqual(['local'])
  })

  it('is on the machine that serves the Webapp in a tab of it that was opened on another', async () => {
    window.document.documentElement.dataset.hermesDesktopHost = 'browser'
    window.history.replaceState(null, '', '/?peer=1&profileWindow=1&profile=default&connectionId=office')
    await enter({ chatOf: 'office', setup: { own: 'local', primary: 'office' }, where: '' })
    await openChatOf('office')
    await ownWays['New chat in the sidebar']()

    expect(madeOn).toEqual(['local'])
  })

  it('is on its own machine for the + of the tabs beside the sidebar by agent too', async () => {
    setInboxSidebar(false)
    await enter({ chatOf: 'office', setup: { own: 'local' }, where: '' })
    await openChatOf('office')
    await ownWays['the + of the tabs']()

    expect(madeOn).toEqual(['local'])
  })
})
