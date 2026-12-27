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
  pinLegacyNewChatProfile,
  pinNewChatRoute
} from '@/store/profile'
import type { QuickEntryStatePush, QuickEntrySubmitPayload } from '@/store/quick-entry'
import {
  $activeSessionId,
  $connection,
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
  /** The machine that answers no dial. */
  away: '',
  /** What a machine waits for before it answers a `session.create`, and what its answer has instead. */
  creating: Promise.resolve({}) as Promise<object>,
  /** The machines that had a chat and closed it. */
  closed: [] as string[],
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
        throw new Error(`${this.machine} does not answer`)
      }

      this.connectionState = 'open'
    }

    request = async (method: string, params: Record<string, unknown> = {}) => {
      const { machine } = this

      net.sent.push({ machine, method, text: params.text })

      if (method === 'session.create') {
        const instead = await net.creating
        this.sessions.add(`runtime-${machine}`)

        return { info: {}, session_id: `runtime-${machine}`, stored_session_id: `stored-${machine}`, ...instead }
      }

      // A chat lives on the one connection that made it, until its first turn is stored.
      if (params.session_id && !this.sessions.has(params.session_id)) {
        throw new Error('session not found')
      }

      if (method === 'session.close') {
        this.sessions.delete(params.session_id)
        net.closed.push(machine)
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
    // With a list of machines, a chat that nobody is known to have is asked for nowhere.
    connections: { list: async () => null },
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

/** The main window has a chat in front, of this machine. */
const openChatOn = (connection_id?: string, id = 'open-chat') => {
  setSessions(chats => [makeSessionInfo({ connection_id, id, profile: 'default' }), ...chats])
  setSelectedStoredSessionId(id)
}

/** The window is on the studio machine, which is its primary gateway. */
beforeEach(async () => {
  net.away = ''
  net.creating = Promise.resolve({})
  net.closed = []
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

    net.away = ''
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
      openChatOn(open)
    }

    pinNewChatRoute({ connectionId: on, profile: 'default' })
    await sendFromQuickEntry()
    await answered()

    expect(made()).toEqual([on])
    expect(told()).toEqual([on])
    expect(draft().value).toBe('')
  })

  it('gets its prompt where it was made when the window goes to another gateway meanwhile', async () => {
    const creating = deferred<object>()

    net.creating = creating.promise
    pinNewChatRoute({ connectionId: 'home-office', profile: 'default' })
    await sendFromQuickEntry()
    await waitFor(() => expect(made()).toEqual(['home-office']))
    await act(() => ensureGatewayAgent('studio', 'default'))

    // What use-gateway-boot does as turns start and end: a socket that has been open for a while and that nobody needs
    // is closed.
    vi.useFakeTimers({ now: Date.now() + SECONDARY_MIN_LIFETIME_MS, toFake: ['Date'] })
    onTestFinished($sessionStates.listen(() => pruneSecondaryGateways(foregroundSessionScopes())))
    await act(async () => creating.resolve({}))
    await answered()

    expect(told()).toEqual(['home-office'])
    expect(draft().value).toBe('')
  })

  describe('that is for an agent by its name alone', () => {
    const nothingNamesTheMachine = async () => setPrimaryGatewayConnectionId(null)

    // The saved default without a machine: the window's own gateway, whichever it is on.
    const pinned = async () => {
      await ensureGatewayAgent('home-office', 'default')
      pinLegacyNewChatProfile('default')
    }

    // As with HERMES_DESKTOP_REMOTE_URL. What is in front is told to the registry as use-gateway-boot does.
    const backFromAnother = async () => {
      configureGatewayRegistry({
        activeConnectionId: () => $connection.get()?.connectionId ?? null,
        onEvent: () => undefined,
        primaryConnection: () => ({ mode: 'remote', profile: 'default' }) as never
      })
      await nothingNamesTheMachine()
      await pinned()
    }

    it.each([
      { inFront: undefined, whose: 'no chat', window: nothingNamesTheMachine },
      { inFront: [undefined], whose: 'a chat of the same gateway', window: nothingNamesTheMachine },
      { inFront: undefined, whose: 'no chat, and the window on another machine', window: pinned }
    ])('is made and sent on the window’s own gateway (in front: $whose)', async ({ inFront, window: isSet }) => {
      await isSet()
      inFront?.forEach(machine => openChatOn(machine))
      await sendFromQuickEntry()
      await answered()

      expect([made(), told()]).toEqual([['studio'], ['studio']])
      expect(draft().value).toBe('')
    })

    it.each([
      { how: 'no connection has a name', window: nothingNamesTheMachine },
      { how: 'the default has none', window: pinned },
      { how: 'the window’s own gateway has none, and it was on that machine before', window: backFromAnother }
    ])(
      'is made nowhere while another machine’s chat is in front, where $how, and the text stays',
      async ({ window: isSet }) => {
        await isSet()
        openChatOn('home-office')
        await sendFromQuickEntry()
        await answered()

        expect(net.sent).toEqual([])
        expect(draft().value).toBe(TEXT)
        expect(screen.getByRole('alert').textContent).toBe('The prompt could not be sent.')
      }
    )
  })

  const onHomeOffice = () => void pinNewChatRoute({ connectionId: 'home-office', profile: 'default' })
  const byNameAlone = () => setPrimaryGatewayConnectionId(null)

  it.each([
    { meant: onHomeOffice, meanwhile: () => openChatOn('studio'), on: 'home-office', what: 'another chat is opened' },
    { meant: byNameAlone, meanwhile: () => openChatOn(undefined), on: 'studio', what: 'another chat is opened' },
    {
      meant: byNameAlone,
      meanwhile: () => ensureGatewayProfile('work'),
      on: 'studio',
      what: 'the window goes elsewhere'
    },
    { answer: { stored_session_id: undefined }, meant: onHomeOffice, on: 'home-office', what: 'it cannot be stored' }
  ])('is closed again on $on where it was made, and gets no prompt, when $what meanwhile', async scenario => {
    const { answer = {}, meant, meanwhile = () => undefined, on } = scenario
    const creating = deferred<object>()

    net.creating = creating.promise
    meant()
    await sendFromQuickEntry()
    await waitFor(() => expect(made()).toEqual([on]))
    await act(async () => void (await meanwhile()))
    await act(async () => creating.resolve(answer))
    await answered()

    expect([net.closed, told()]).toEqual([[on], []])
    expect(draft().value).toBe(TEXT)
  })
})
