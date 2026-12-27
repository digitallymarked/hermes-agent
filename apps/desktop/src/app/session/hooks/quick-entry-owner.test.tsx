// Quick Entry's "New chat" where several gateways each serve an agent of the same name: the chat and its prompt go to
// the gateway the new chat is meant for, or nowhere. The real path, from the capture window through the shell's relay to
// the main window's hooks, its request dispatcher and the gateway registry. Only the sockets are doubles.
import { useStore } from '@nanostores/react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useMemo, useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { useQuickEntryBridge } from '@/app/contrib/hooks/use-quick-entry-bridge'
import { createSessionRpcDispatcher } from '@/app/contrib/session-rpc-dispatcher'
import { useGatewayRequest } from '@/app/gateway/hooks/use-gateway-request'
import { QuickEntryApp } from '@/app/quick-entry/quick-entry-app'
import { HermesGateway } from '@/hermes'
import {
  closeSecondaryGateways,
  configureGatewayRegistry,
  pruneSecondaryGateways,
  SECONDARY_MIN_LIFETIME_MS,
  setPrimaryGateway,
  setPrimaryGatewayConnectionId
} from '@/store/gateway'
import {
  $activeGatewayProfile,
  $newChatProfile,
  $newChatRoute,
  captureNewChatSource,
  ensureGatewayAgent,
  ensureGatewayProfile,
  pinNewChatRoute
} from '@/store/profile'
import type { QuickEntryStatePush, QuickEntrySubmitPayload } from '@/store/quick-entry'
import {
  $activeSessionId,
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
import { $sessionStates, _resetSessionOwnerHoldsForTests, foregroundSessionScopes } from '@/store/session-states'
import { deferred } from '@/test/deferred'
import { makeSessionInfo } from '@/test/session-info'

import { createQuickEntrySubmitRelay } from '../../../../electron/quick-entry'

import { useSessionActions } from './use-session-actions'
import { useSessionStateCache } from './use-session-state-cache'

const net = vi.hoisted(() => ({
  /** The machine that does not answer the next dial. */
  away: '',
  /** What a machine waits for before it answers a `session.create`. */
  creating: Promise.resolve(),
  /** What each machine was asked, in order. */
  sent: [] as { machine: string; method: string; text?: unknown }[]
}))

vi.mock('@/hermes', async original => ({
  ...(await original<Record<string, unknown>>()),
  HermesGateway: class {
    connectionState = 'closed'
    machine = ''
    sessions = new Set<unknown>()

    close = () => void (this.connectionState = 'closed')
    onEvent = () => () => undefined
    onState = () => () => undefined

    connect = async (url: string) => {
      this.machine = new URL(url).hostname

      if (net.away === this.machine) {
        net.away = ''

        throw new Error(`${this.machine} does not answer`)
      }

      this.connectionState = 'open'
    }

    request = async (method: string, params: Record<string, unknown> = {}) => {
      const { machine } = this

      net.sent.push({ machine, method, text: params.text })

      if (method === 'session.create') {
        await net.creating
        this.sessions.add(`runtime-${machine}`)

        return { info: {}, session_id: `runtime-${machine}`, stored_session_id: `stored-${machine}` }
      }

      // A chat lives on the one connection that made it, until its first turn is stored.
      if (params.session_id && !this.sessions.has(params.session_id)) {
        throw new Error('session not found')
      }

      return {}
    }
  }
}))

const TEXT = 'Draft a reply to the landlord.'

/** The shell between the two windows, with a machine for each connection, and one for each agent that has none. */
function installShell() {
  const relay = createQuickEntrySubmitRelay({ onSuccess: () => undefined })
  const at = (machine: string, profile: string) => ({ mode: 'remote', profile, wsUrl: `ws://${machine}/ws` })

  let state: QuickEntryStatePush = { connected: false, sessions: [] }
  let toQuickEntry = (_state: QuickEntryStatePush) => {}
  let toMain = (_payload: QuickEntrySubmitPayload & { correlationId: string }) => {}

  window.hermesDesktop = {
    getConnection: async (profile: string) => at(profile, profile),
    getConnectionFor: async ({ connectionId, profile }: { connectionId: string; profile: string }) => ({
      ...at(connectionId, profile),
      connectionId
    }),
    quickEntry: {
      ackSubmit: relay.acknowledge,
      dismiss: () => undefined,
      onLateResult: () => () => undefined,
      onShown: () => () => undefined,
      onState: (callback: typeof toQuickEntry) => {
        toQuickEntry = callback
        callback(state)

        return () => undefined
      },
      onSubmit: (callback: typeof toMain) => {
        toMain = callback

        return () => undefined
      },
      pushState: (next: QuickEntryStatePush) => {
        state = next
        toQuickEntry(next)
      },
      submit: (payload: QuickEntrySubmitPayload) => relay.begin(correlationId => toMain({ ...payload, correlationId }))
    }
  } as never
}

/** The main window's part, put together as contrib/wiring does. */
function MainWindow() {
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

  const { submitTextToNewSession } = useSessionActions({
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

  useQuickEntryBridge({ submitText: () => false, submitTextToNewSession })

  return null
}

const draft = () => screen.getByRole<HTMLInputElement>('textbox')
const pressEnter = () => act(async () => void fireEvent.keyDown(draft(), { key: 'Enter' }))
const answered = () => waitFor(() => expect(draft().readOnly).toBe(false))

/** Sends the text to a new chat, as one does: pick, type, Enter. */
async function sendFromQuickEntry() {
  render(
    <>
      <MainWindow />
      <QuickEntryApp />
    </>
  )
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'new' } })
  fireEvent.change(draft(), { target: { value: TEXT } })
  await pressEnter()
}

/** The machines a chat was made on, and those that were given the text. */
const made = () => net.sent.filter(({ method }) => method === 'session.create').map(({ machine }) => machine)
const told = () => net.sent.filter(({ text }) => text === TEXT).map(({ machine }) => machine)

/** The window is on the studio machine, which is its primary gateway. */
beforeEach(async () => {
  net.away = ''
  net.creating = Promise.resolve()
  net.sent = []
  installShell()

  const studio = new HermesGateway()

  await studio.connect('ws://studio/ws')
  configureGatewayRegistry({ onEvent: () => undefined })
  setPrimaryGateway(studio, 'default')
  setPrimaryGatewayConnectionId('studio', 'remote')
  await ensureGatewayAgent('studio', 'default')
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  closeSecondaryGateways()
  setPrimaryGateway(null)
  setPrimaryGatewayConnectionId(null)
  setSessions([])
  $sessionStates.set({})
  setActiveSessionId(null)
  setSelectedStoredSessionId(null)
  setConnection(null)
  $newChatProfile.set(null)
  $newChatRoute.set(null)
  captureNewChatSource(null)
  $activeGatewayProfile.set('default')
  _resetSessionOwnerHintsForTests({ storage: true })
  _resetSessionOwnerHoldsForTests()
  Reflect.deleteProperty(window, 'hermesDesktop')
})

describe('a new chat from Quick Entry', () => {
  it('is made nowhere when its gateway does not answer, and the text stays to be sent once it does', async () => {
    net.away = 'home-office'
    pinNewChatRoute({ connectionId: 'home-office', profile: 'default' })
    await sendFromQuickEntry()
    await answered()

    expect(net.sent).toEqual([])
    expect(draft().value).toBe(TEXT)
    expect(screen.getByRole('alert').textContent).toBe('The prompt could not be sent.')

    await pressEnter()
    await answered()

    expect(made()).toEqual(['home-office'])
    expect(told()).toEqual(['home-office'])
    expect(draft().value).toBe('')
  })

  it.each([
    { on: 'studio', open: 'none' },
    { on: 'home-office', open: 'none' },
    { on: 'home-office', open: 'studio' },
    { on: 'studio', open: 'home-office' }
  ])('is made and sent on $on (open chat: $open)', async ({ on, open }) => {
    if (open !== 'none') {
      setSessions([makeSessionInfo({ connection_id: open, id: 'open-chat', profile: 'default' })])
      setSelectedStoredSessionId('open-chat')
    }

    pinNewChatRoute({ connectionId: on, profile: 'default' })
    await sendFromQuickEntry()
    await answered()

    expect(made()).toEqual([on])
    expect(told()).toEqual([on])
    expect(draft().value).toBe('')
  })

  it('gets its prompt where it was made when the window goes to another gateway meanwhile', async () => {
    const creating = deferred()

    net.creating = creating.promise
    pinNewChatRoute({ connectionId: 'home-office', profile: 'default' })
    await sendFromQuickEntry()
    await waitFor(() => expect(made()).toEqual(['home-office']))
    await act(() => ensureGatewayAgent('studio', 'default'))

    // What use-gateway-boot does as turns start and end: a socket that has been open for a while and that nobody needs
    // is closed.
    vi.useFakeTimers({ now: Date.now() + SECONDARY_MIN_LIFETIME_MS, toFake: ['Date'] })
    onTestFinished($sessionStates.listen(() => pruneSecondaryGateways(foregroundSessionScopes())))
    await act(async () => creating.resolve())
    await answered()

    expect(told()).toEqual(['home-office'])
    expect(draft().value).toBe('')
  })

  it('gets no prompt when the window goes to another agent meanwhile and no connection names its own', async () => {
    const creating = deferred()

    net.creating = creating.promise
    setPrimaryGatewayConnectionId(null)
    await sendFromQuickEntry()
    await waitFor(() => expect(made()).toEqual(['studio']))
    await act(() => ensureGatewayProfile('work'))
    await act(async () => creating.resolve())
    await answered()

    expect(told()).toEqual([])
    expect(draft().value).toBe(TEXT)
  })
})
