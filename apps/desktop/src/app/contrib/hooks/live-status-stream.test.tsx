import { type GatewayEvent, JsonRpcGatewayError } from '@hermes/shared'
import { QueryClient } from '@tanstack/react-query'
import { act, cleanup, render, renderHook } from '@testing-library/react'
import { useRef } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const testOverrides = vi.hoisted(() => ({
  gatewayRouteState: null as null | ((...args: unknown[]) => unknown),
  requestGatewayForAgent: null as null | ((...args: unknown[]) => Promise<unknown>),
  resolveSessionOwner: null as null | ((id: null | string) => Promise<unknown>)
}))

vi.mock('@/app/session/hooks/use-session-actions/utils', async importOriginal => {
  const actual = await importOriginal<Record<string, (...args: unknown[]) => Promise<unknown>>>()

  return {
    ...actual,
    resolveSessionOwner: (id: null | string) =>
      testOverrides.resolveSessionOwner ? testOverrides.resolveSessionOwner(id) : actual.resolveSessionOwner(id)
  }
})

vi.mock('@/store/gateway', async importOriginal => {
  const actual = await importOriginal<Record<string, (...args: unknown[]) => Promise<unknown>>>()

  return {
    ...actual,
    gatewayRouteState: (...args: unknown[]) =>
      testOverrides.gatewayRouteState ? testOverrides.gatewayRouteState(...args) : actual.gatewayRouteState(...args),
    requestGatewayForAgent: (...args: unknown[]) =>
      testOverrides.requestGatewayForAgent
        ? testOverrides.requestGatewayForAgent(...args)
        : actual.requestGatewayForAgent(...args)
  }
})

import { DOCK_AFTER_MS } from '@/app/chat/sidebar/inbox/inbox-model'
import { SimplifiedSessionList } from '@/app/chat/sidebar/simplified-session-list'
import { useMessageStream } from '@/app/session/hooks/use-message-stream'
import { stoppedTurnState } from '@/app/session/hooks/use-prompt-actions/stop-turn'
import { captureSubmissionDestination } from '@/app/session/hooks/use-prompt-actions/submission-destination'
import { useSessionStateCache } from '@/app/session/hooks/use-session-state-cache'
import { StableNavigateProvider } from '@/app/stable-navigate'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import { setInboxSidebar } from '@/store/chat-inbox'
import { $clarifyRequests, setClarifyRequest } from '@/store/clarify'
import { $backgroundStatusBySession, reconcileBackgroundProcesses } from '@/store/composer-status'
import { $gateway, setPrimaryGateway, setPrimaryGatewayConnectionId } from '@/store/gateway'
import { $inboxOutcomes } from '@/store/inbox-outcomes'
import { $inboxTurns, watchInboxTurns } from '@/store/inbox-turns'
import { $sessionsChangeTick } from '@/store/live-sync'
import { $approvalRequests, clearAllPrompts, setApprovalRequest } from '@/store/prompts'
import {
  $activeSessionId,
  $connection,
  $gatewayState,
  $selectedStoredSessionId,
  $sessions,
  $unreadFinishedSessionIds,
  setAwaitingResponse,
  setBusy,
  setMessages
} from '@/store/session'
import { recordSessionSubmitScope } from '@/store/session-live-source'
import { isLiveChat } from '@/store/session-settled'
import {
  $sessionStates,
  $sessionTiles,
  clearAllSessionStates,
  LIVE_TURN_EVENT_SILENCE_MS,
  parkedReconnects,
  reconcileBusyStatesOnReconnect,
  recordSessionEventScope,
  writeSessionState
} from '@/store/session-states'
import { $sessionSeenCounts, $unreadFinishedMarkers } from '@/store/session-unread'
import { $shellChoice, setPortalPreferred } from '@/store/shell-variant'
import { $subagentsBySession, upsertSubagent } from '@/store/subagents'
import { makeSessionInfo } from '@/test/session-info'

import { createSessionRpcDispatcher } from '../session-rpc-dispatcher'

import { rehydrateLiveSessionStatuses, resetLiveRuntimeTracking, useBackgroundSync } from './use-background-sync'
import { useSessionTileDelegate } from './use-session-tile-delegate'

const noop = async () => undefined
const id = 'background'
const foreground = 'elsewhere'
const tool = { name: 'todo_list', tool_id: 'first' }

function setup(profile = 'default') {
  const chat = makeSessionInfo({ id, title: id, profile, source: 'local', message_count: 2 })
  $activeSessionId.set(foreground)
  $selectedStoredSessionId.set(foreground)
  $sessions.set([chat])
  const queryClient = new QueryClient()
  const { result } = renderHook(() => {
    const cache = useSessionStateCache({
      activeSessionId: foreground,
      selectedStoredSessionId: foreground,
      busyRef: useRef(false),
      setBusy,
      setAwaitingResponse,
      setMessages
    })
    useSessionTileDelegate({
      ...cache,
      archiveSession: noop,
      branchLoadedSession: async () => false,
      branchStoredSession: noop,
      executeSlashCommand: async () => false,
      removeSession: noop,
      requestGateway: vi.fn()
    })
    const stream = useMessageStream({
      ...cache,
      queryClient,
      hydrateFromStoredSession: noop,
      refreshHermesConfig: noop,
      refreshSessions: noop
    })
    return { cache, stream }
  })
  const { container } = render(
    <MemoryRouter>
      <StableNavigateProvider>
        <RootTooltipProvider>
          <SimplifiedSessionList
            activeSessionId={foreground}
            ambiguousIds={new Set()}
            onArchiveSession={noop}
            onBranchSession={noop}
            onDeleteSession={noop}
            onResumeSession={noop}
            onUpdate={noop}
            pinnedIds={new Set()}
            sessions={[chat]}
          />
        </RootTooltipProvider>
      </StableNavigateProvider>
    </MemoryRouter>
  )
  const cached = () => result.current.cache.sessionStateByRuntimeIdRef.current.get(id)
  const event = (type: GatewayEvent['type'], payload: GatewayEvent['payload'] = {}, generation = 2) =>
    act(() =>
      result.current.stream.handleGatewayEvent({
        session_id: id,
        admission_id: 'turn',
        authority_epoch: 1,
        execution_generation: generation,
        type,
        payload
      })
    )
  const start = () => {
    result.current.cache.ensureSessionState(id, id)
    event('message.start')
  }
  const poll = (
    status: 'working' | 'waiting' | 'idle' | 'absent',
    baseline = $sessionStates.get(),
    connectionId: null | string = null
  ) => {
    const sessions = status === 'absent' ? [] : [{ id, session_key: id, status }]
    act(() => rehydrateLiveSessionStatuses({ sessions }, Date.now(), 'default', baseline, connectionId))
  }
  const mark = () => container.querySelector('.portal-row-mark')?.getAttribute('data-state')
  const check = (step: string, row: 'working' | 'needs-input' | 'unread' | 'idle', cold = false) => {
    const busy = row === 'working' || row === 'needs-input'
    const unread = row === 'unread'
    const actual = {
      row: mark(),
      busy: $sessionStates.get()[id]?.busy,
      cached: cached()?.busy,
      unread: $unreadFinishedSessionIds.get().includes(id),
      marker: $unreadFinishedMarkers.get()[profile]?.includes(id) ?? false
    }
    expect.soft(actual, step).toEqual({ row, busy, cached: cold ? undefined : busy, unread, marker: unread })
  }
  return { cache: result.current.cache, cached, check, event, mark, poll, start }
}

/** Mount the hook that owns the live-status poll on the production dispatcher, and let its first poll settle. */
async function mountBackgroundSync(
  cache: ReturnType<typeof setup>['cache'],
  { activeConnectionId, focused = null }: { activeConnectionId: string; focused?: null | string }
) {
  const ambientRequest = async () => ({ sessions: [] }) as never
  const requestGateway = createSessionRpcDispatcher({ ...cache, ambientRequest })
  renderHook(() =>
    useBackgroundSync({
      activeConnectionId,
      activeGatewayProfile: 'default',
      activeIsMessaging: false,
      activeSessionId: focused,
      activeStoredSessionId: focused,
      freshDraftReady: false,
      gatewayState: 'open',
      refreshActiveTranscript: noop,
      refreshCronJobs: noop,
      refreshCurrentModel: noop,
      refreshHermesConfig: noop,
      refreshMessagingSessions: noop,
      refreshSessions: noop,
      requestGateway,
      updateSessionState: cache.updateSessionState
    })
  )
  await settlePolls()
}

let timersFaked = false
let stopDock = () => {}

/** Fake every timer, for a test that waits out the app's own (a silent turn's check, the Working dock). */
function fakeTimers() {
  vi.useFakeTimers()
  timersFaked = true
}

/** Let `ms` pass on the faked timers, with everything that is due in it. */
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

const settlePolls = () => (timersFaked ? wait(0) : act(async () => new Promise<void>(resolve => setTimeout(resolve))))

/** The gateway broadcast that makes the window read its live statuses again. */
async function pollAgain() {
  act(() => $sessionsChangeTick.set($sessionsChangeTick.get() + 1))
  await settlePolls()
}

// The sidebar by agent, unless a test turns the Inbox on.
beforeEach(() => setInboxSidebar(false))

afterEach(() => {
  stopDock()
  stopDock = () => {}
  timersFaked = false
  cleanup()
  vi.useRealTimers()
  $shellChoice.set(null)
  $inboxOutcomes.set({})
  testOverrides.gatewayRouteState = null
  testOverrides.requestGatewayForAgent = null
  testOverrides.resolveSessionOwner = null
  setPrimaryGateway(null)
  setPrimaryGatewayConnectionId(null)
  vi.unstubAllGlobals()
  clearAllPrompts()
  $clarifyRequests.set({})
  clearAllSessionStates()
  resetLiveRuntimeTracking()
  $sessions.set([])
  $sessionTiles.set([])
  $activeSessionId.set(null)
  $connection.set(null)
  $selectedStoredSessionId.set(null)
  $unreadFinishedMarkers.set({})
  $sessionSeenCounts.set({})
  $unreadFinishedSessionIds.set([])
  $backgroundStatusBySession.set({})
  $subagentsBySession.set({})
  $gateway.set(null)
  $gatewayState.set('idle')
  // Submit records outlive all of the above; one that names no gateway forgets the last.
  recordSessionSubmitScope(id, { connectionId: '', profile: '' })
})

it.each(['normal', 'reconnected', 'snapshot only', 'bound only'])('keeps Working through tool writes: %s', mode => {
  const { cache, cached, check, event, poll, start } = setup()
  if (mode === 'bound only') {
    cache.ensureSessionState(id, id)
  } else if (mode !== 'snapshot only') {
    start()
    check('message.start', 'working')
  }
  if (mode === 'reconnected') {
    act(() => reconcileBusyStatesOnReconnect())
    check('socket reset', 'idle')
  }
  poll('working')
  check('live snapshot', 'working', mode === 'snapshot only')
  event('tool.start', tool)
  check('tool.start', 'working')
  expect.soft(cached()?.storedSessionId).toBe(id)
  poll('working')
  event('tool.complete', { ...tool, result: 'ok' })
  check('tool.complete', 'working')
  expect(cached()?.messages.length).toBeGreaterThan(0)
  const stale = $sessionStates.get()
  event('message.complete', { text: 'Done' })
  check('message.complete', 'unread')
  poll('working', stale)
  check('stale working', 'unread')
})

it('keeps an idle snapshot settled through a late tool write', () => {
  const { check, event, poll, start } = setup()
  start()
  event('tool.start', tool)
  poll('idle')
  check('idle snapshot', 'unread')
  event('tool.complete', { ...tool, result: 'ok' })
  check('late completion', 'unread')
})

it('carries a cold waiting claim into the first tool event without resuming the chat', () => {
  const { cache, check, event, poll } = setup()
  poll('waiting')
  check('waiting snapshot', 'needs-input', true)
  event('tool.start', tool)
  check('waiting tool', 'needs-input')
  expect(cache.getRuntimeIdForStoredSession(id)).toBeNull()
  poll('working')
  check('resumed', 'working')
  cache.ensureSessionState(id, id)
  expect(cache.getRuntimeIdForStoredSession(id)).toBe(id)
})

it('keeps waiting through progress and settles a reaped turn even when a tool arrives late', () => {
  const { check, event, poll, start } = setup()
  start()
  poll('waiting')
  event('tool.start', tool)
  check('waiting', 'needs-input')
  poll('working')
  check('resumed', 'working')
  const stale = $sessionStates.get()
  event('tool.start', { ...tool, tool_id: 'second' })
  poll('absent', stale)
  check('stale absence', 'working')
  poll('absent')
  check('reaped', 'unread')
  event('tool.complete', { ...tool, result: 'ok' })
  check('late tool', 'unread')
})

it('does not settle another gateway’s same-id turn from a local snapshot', () => {
  const { check, poll, start } = setup()
  start()
  poll('working')
  recordSessionEventScope({ session_id: id, connectionId: 'other', profile: 'default' })
  poll('waiting')
  check('different owner', 'working')
  poll('absent')
  check('different owner disappeared', 'working')
  poll('waiting', $sessionStates.get(), 'other')
  check('own snapshot', 'needs-input')
  poll('absent')
  check('unrelated empty snapshot', 'needs-input')
})

it('waits for the reconnecting owner’s poll even when the focused row only names a profile', async () => {
  const { cache, check, event, poll, start } = setup()
  const connectionId = 'homelab'
  const request = vi.fn(async () => ({ sessions: [{ id, session_key: id, status: 'working' }] }))
  act(() => {
    setPrimaryGateway({ connectionState: 'open', request } as never, 'default')
    setPrimaryGatewayConnectionId(connectionId, 'remote')
    $sessions.set([...$sessions.get(), makeSessionInfo({ id: foreground, profile: 'default' })])
    recordSessionEventScope({ session_id: id, connectionId, profile: 'default' })
  })
  start()
  act(() => reconcileBusyStatesOnReconnect({ connectionId, primary: true }))
  check('socket reset', 'idle')
  poll('absent', $sessionStates.get(), 'other')
  check('foreign poll cannot confirm completion', 'idle')

  await mountBackgroundSync(cache, { activeConnectionId: connectionId, focused: foreground })
  expect(request).toHaveBeenCalledWith('session.active_list', {})
  check('primary snapshot', 'working')
  event('tool.start', tool)
  check('primary stream', 'working')
})

it('does not give a recycled runtime another chat’s live status', () => {
  const { cache, cached, poll } = setup()
  poll('waiting')
  const expected = { storedSessionId: 'different', busy: false, needsInput: false }
  expect(cache.ensureSessionState(id, 'different')).toMatchObject(expected)
  poll('working')
  expect(cached()).toMatchObject(expected)
  poll('absent')
  expect($unreadFinishedSessionIds.get()).not.toContain('different')
})

it('does not seed an incoming foreign runtime from a same-id snapshot', () => {
  const { cache, poll } = setup()
  poll('working')
  recordSessionEventScope({ session_id: id, connectionId: 'other', profile: 'default' })
  expect(cache.ensureSessionState(id)).toMatchObject({ busy: false, storedSessionId: null })
})

it('keeps Stop latched until a new execution starts and ignores stale tool frames', () => {
  const { cache, cached, event, poll, start } = setup()
  start()
  act(() => {
    cache.updateSessionState(id, stoppedTurnState)
  })
  poll('working')
  expect($sessionStates.get()[id]).toMatchObject({ busy: false, interrupted: true })
  event('message.start', {}, 3)
  expect(cached()).toMatchObject({ busy: true, interrupted: false })
  const running = cached()
  event('tool.start', tool, 2)
  expect(cached()).toBe(running)
})

it.each([
  { answer: 'an empty list', polled: 'remote-a', row: 'idle' },
  { answer: 'method not found', polled: 'remote-a', row: 'idle' },
  { answer: 'method not found', polled: 'local', row: 'unread' },
  { answer: 'a server error', polled: 'local', row: 'idle' },
  { answer: 'a dropped socket', polled: 'local', row: 'idle' }
] as const)('leaves a parked local turn $row when $polled answers active_list with $answer', async scenario => {
  const { cache, check, poll, start } = setup()
  act(() => {
    recordSessionEventScope({ session_id: id, connectionId: 'local', profile: 'default' })
    $selectedStoredSessionId.set('hidden')
  })
  start()
  act(() => reconcileBusyStatesOnReconnect({ connectionId: 'local', primary: true }))
  check('parked local turn', 'idle')

  // The owner is unknown when the poll is sent; the dispatcher finds it first.
  testOverrides.resolveSessionOwner = vi.fn(async () => ({ connectionId: scenario.polled, profile: 'default' }))
  const agentRequest = vi.fn(async (connectionId: unknown, _profile: unknown, method: unknown) => {
    if (connectionId !== scenario.polled || method !== 'session.active_list') {
      return new Promise(() => {})
    }
    if (scenario.answer === 'method not found') {
      throw new JsonRpcGatewayError('Method not found', { code: -32601 })
    }
    if (scenario.answer === 'a server error') {
      throw new JsonRpcGatewayError('Internal error', { code: -32603 })
    }
    if (scenario.answer === 'a dropped socket') {
      throw new Error('WebSocket closed')
    }
    return { sessions: [] }
  })
  testOverrides.requestGatewayForAgent = agentRequest

  await mountBackgroundSync(cache, { activeConnectionId: 'local' })
  expect(agentRequest).toHaveBeenCalledWith(scenario.polled, 'default', 'session.active_list', {})
  // A gateway that just failed to answer waits for the next poll.
  const asked = agentRequest.mock.calls.filter(
    ([connectionId, , method]) => connectionId === scenario.polled && method === 'session.active_list'
  )
  expect(asked).toHaveLength(1)
  check('first poll', scenario.row)
  poll('absent', $sessionStates.get(), 'local')
  check('own empty list', 'unread')
})

it.each([
  { turn: 'finished while disconnected', rows: [], row: 'unread' },
  { turn: 'is still running', rows: [{ id, session_key: id, status: 'working' }], row: 'working' }
] as const)('asks for a parked turn of another profile on the shared gateway: it $turn', async ({ row, rows }) => {
  const { cache, check, event, start } = setup('work')
  // `work` also runs a turn this window never tracked; nothing here would ever clear it again.
  const work = { sessions: [...rows, { id: 'untracked', session_key: 'untracked', status: 'working' }] }
  const request = vi.fn(async (_method: string, params: { profile?: string }) =>
    params.profile === 'work' ? work : { sessions: [] }
  )
  const asked = () => request.mock.calls.filter(([, params]) => params.profile === 'work').length
  vi.stubGlobal('hermesDesktop', { getConnectionFor: async () => ({ sharedRemote: true }) })
  act(() => {
    setPrimaryGateway({ connectionState: 'open', request } as never, 'default')
    setPrimaryGatewayConnectionId('homelab', 'remote')
    $sessions.set([...$sessions.get(), makeSessionInfo({ id: foreground, profile: 'default' })])
    recordSessionEventScope({ session_id: id, connectionId: 'homelab', profile: 'work' })
  })
  start()
  act(() => reconcileBusyStatesOnReconnect({ connectionId: 'homelab', primary: true }))
  check('socket reset', 'idle')

  await mountBackgroundSync(cache, { activeConnectionId: 'homelab', focused: foreground })
  expect(request).toHaveBeenCalledWith('session.active_list', {})
  check('own profile answered', row)
  expect($sessionStates.get().untracked).toBeUndefined()
  expect(asked()).toBe(1)

  // Settled or revived, the turn no longer waits on an answer.
  await pollAgain()
  expect(asked()).toBe(1)
  if (row === 'working') {
    event('tool.start', tool)
    check('tool event', 'working')
    event('message.complete', { text: 'Done' })
    check('completion', 'unread')
  }
})

it('settles only the parked turn from a parked-only read and leaves its neighbour to the next full read', () => {
  const { cache, check, start } = setup()
  const neighbour = 'neighbour'
  const read = (working: string[], parkedOnly: boolean) =>
    act(() => {
      const sessions = working.map(key => ({ id: key, session_key: key, status: 'working' as const }))
      const askedFor = parkedOnly ? new Set(parkedReconnects.values()) : undefined
      rehydrateLiveSessionStatuses({ sessions }, Date.now(), 'default', $sessionStates.get(), 'homelab', askedFor)
    })
  start()
  read([id, neighbour], false)
  act(() => reconcileBusyStatesOnReconnect())
  // The neighbour's stream resumes before the read answers, so it is no longer parked.
  act(() => {
    cache.updateSessionState(neighbour, state => ({ ...state, busy: true }), neighbour)
  })

  read([], true)
  check('parked turn', 'unread')
  expect($sessionStates.get()[neighbour]?.busy).toBe(true)
  read([], false)
  expect($sessionStates.get()[neighbour]?.busy).toBe(false)
})

it.each([
  { selected: 'keeps failing', resolve: async () => ({ connectionId: 'remote-a', profile: 'default' }) },
  { selected: 'cannot be named', resolve: async () => Promise.reject(new Error('Profile lookup failed')) }
])('settles a parked turn from its own gateway while the selected one $selected', async ({ resolve }) => {
  const { cache, check, start } = setup()
  act(() => {
    recordSessionEventScope({ session_id: id, connectionId: 'local', profile: 'default' })
    $selectedStoredSessionId.set('hidden')
  })
  start()
  act(() => reconcileBusyStatesOnReconnect({ connectionId: 'local', primary: true }))

  testOverrides.resolveSessionOwner = resolve
  const own = vi.fn<() => Promise<unknown>>().mockRejectedValueOnce(new Error('WebSocket closed'))
  testOverrides.requestGatewayForAgent = vi.fn(async (connectionId: unknown, _profile: unknown, method: unknown) => {
    if (connectionId === 'local' && method === 'session.active_list') {
      return own()
    }
    throw new Error('Hermes gateway unavailable')
  })

  await mountBackgroundSync(cache, { activeConnectionId: 'local' })
  expect(own).toHaveBeenCalledOnce()
  check('neither gateway answered', 'idle')
  own.mockResolvedValue({ sessions: [] })
  await pollAgain()
  check('own gateway answered', 'unread')
})

it.each(['submitted', 'polled'])(
  'asks this device about a %s local turn, not a remote primary of the same name',
  async known => {
    const { cache, check } = setup()
    const working = { sessions: [{ id, session_key: id, status: 'working' as const }] }
    const remote = vi.fn(async () => ({ sessions: [] }))
    const local = vi.fn(async (connectionId: unknown, _profile: unknown, method: unknown) =>
      connectionId === 'local' && method === 'session.active_list' ? working : { sessions: [] }
    )
    testOverrides.requestGatewayForAgent = local
    act(() => {
      setPrimaryGateway({ connectionState: 'open', request: remote } as never, 'default')
      setPrimaryGatewayConnectionId('homelab', 'remote')
      $selectedStoredSessionId.set(null)
      // No event has named the turn's gateway yet: only its own submit, or one poll, has.
      if (known === 'submitted') {
        recordSessionSubmitScope(id, { connectionId: 'local', profile: 'default' })
        cache.updateSessionState(id, state => ({ ...state, busy: true }), id)
      } else {
        rehydrateLiveSessionStatuses(working, Date.now(), 'default', $sessionStates.get(), 'local')
      }
    })
    check('running', 'working', known === 'polled')
    act(() => reconcileBusyStatesOnReconnect({ connectionId: 'homelab', primary: true }))
    check('remote reconnect', 'idle', known === 'polled')

    await mountBackgroundSync(cache, { activeConnectionId: 'homelab' })
    check('own gateway answered', 'working', known === 'polled')
    expect(local).toHaveBeenCalledWith('local', 'default', 'session.active_list', {})
  }
)

it.each([
  { next: 'working', row: 'working' },
  { next: 'idle', row: 'unread' }
] as const)('keeps asking the profile that owns a queued turn until it is $next', async ({ next, row }) => {
  const { cache, check } = setup('work')
  let status: 'idle' | 'starting' | 'working' = 'starting'
  const lists = vi.fn(async (_connectionId: unknown, profile: unknown, method: unknown) => ({
    sessions: profile === 'work' && method === 'session.active_list' ? [{ id, session_key: id, status }] : []
  }))
  testOverrides.requestGatewayForAgent = lists
  act(() => {
    setPrimaryGateway({ connectionState: 'open', request: async () => ({ sessions: [] }) } as never, 'default')
    setPrimaryGatewayConnectionId('local', 'local')
    $connection.set({ connectionId: 'local', mode: 'local' } as never)
    $sessions.set([...$sessions.get(), makeSessionInfo({ id: foreground, profile: 'default' })])
    // The chat's row names only a profile; the window is on `default`.
    recordSessionSubmitScope(id, captureSubmissionDestination(id, vi.fn()).source)
    cache.updateSessionState(id, state => ({ ...state, busy: true }), id)
  })
  act(() => reconcileBusyStatesOnReconnect({ connectionId: 'local', primary: true }))

  await mountBackgroundSync(cache, { activeConnectionId: 'local', focused: foreground })
  check('still queued', 'idle')
  expect(lists).toHaveBeenCalledWith('local', 'work', 'session.active_list', {})
  status = next
  await pollAgain()
  check('own profile answered', row)
})

it.each([
  ['local', null],
  [null, 'local']
])('reaps a vanished local turn when the polls name the gateway %s, then %s', (before, after) => {
  const { check, poll } = setup()
  poll('working', undefined, before)
  check('listed', 'working', true)
  poll('absent', undefined, after)
  check('gone', 'unread', true)
})

it('ignores a late answer about a turn the next reconnect parked', async () => {
  const { cache, check, start } = setup()
  act(() => {
    recordSessionEventScope({ session_id: id, connectionId: 'local', profile: 'default' })
    $selectedStoredSessionId.set('hidden')
  })
  start()
  act(() => reconcileBusyStatesOnReconnect({ connectionId: 'local', primary: true }))

  const answers: ((list: unknown) => void)[] = []
  testOverrides.resolveSessionOwner = async () => ({ connectionId: 'remote-a', profile: 'default' })
  testOverrides.requestGatewayForAgent = vi.fn(async (connectionId: unknown, _profile: unknown, method: unknown) => {
    if (connectionId === 'local' && method === 'session.active_list') {
      return new Promise(resolve => answers.push(resolve))
    }
    throw new Error('Hermes gateway unavailable')
  })
  await mountBackgroundSync(cache, { activeConnectionId: 'local' })
  expect(answers).toHaveLength(1)

  // The first turn ends, a second starts, and another drop parks that one.
  start()
  check('next turn', 'working')
  act(() => reconcileBusyStatesOnReconnect({ connectionId: 'local', primary: true }))
  answers[0]({ sessions: [] })
  await settlePolls()
  check('answer from before the second drop', 'idle')

  await pollAgain()
  answers[1]({ sessions: [] })
  await settlePolls()
  check('answer about this turn', 'unread')
})

/** A turn of a second gateway that the Inbox holds through that gateway's own reconnect. */
function parkOnHomelab() {
  const mounted = setup()
  act(() => {
    setInboxSidebar(true)
    recordSessionEventScope({ session_id: id, connectionId: 'homelab', profile: 'default' })
  })
  mounted.start()

  return { ...mounted, reconnect: () => act(() => reconcileBusyStatesOnReconnect('conn:homelab::default')) }
}

it('asks a second gateway about the turn its own reconnect parked, as soon as it is back', async () => {
  const { cache, check, reconnect } = parkOnHomelab()
  const lists = vi.fn(async (connectionId: unknown, _profile: unknown, method: unknown) => ({
    sessions:
      connectionId === 'homelab' && method === 'session.active_list' ? [{ id, session_key: id, status: 'working' }] : []
  }))
  testOverrides.requestGatewayForAgent = lists
  await mountBackgroundSync(cache, { activeConnectionId: 'local' })

  reconnect()
  check('parked for its own gateway', 'idle')
  await settlePolls()
  expect(lists).toHaveBeenCalledWith('homelab', 'default', 'session.active_list', {})
  check('its own gateway answered', 'working')
})

describe('a turn that asked for the user as its gateway went away', () => {
  /** Its approval is on screen and its answer is due when the socket drops. */
  function parkAsking(kind?: 'access') {
    const mounted = parkOnHomelab()
    mounted.poll('waiting', $sessionStates.get(), 'homelab')
    act(() => {
      setApprovalRequest({ command: 'make', description: '', kind, requestId: 'q1', sessionId: id, target })
      setClarifyRequest({ questions: [], requestId: 'c1', sessionId: id })
    })
    mounted.check('asks', 'needs-input')

    return mounted
  }

  const target = { path: '/srv' }
  const listed = (status: string) => [{ id, session_key: id, status }]

  it.each([
    { cards: 0, row: 'unread', rows: [], said: 'no longer lists it' },
    { cards: 0, row: 'unread', rows: listed('idle'), said: 'lists it as idle' },
    { cards: 1, row: 'needs-input', rows: listed('waiting'), said: 'says that it still asks' }
  ] as const)('stops asking only once the gateway, back again, $said', async ({ cards, row, rows }) => {
    const { cache, check, reconnect } = parkAsking()
    const homelab = homelabAway(rows)
    await mountBackgroundSync(cache, { activeConnectionId: 'local' })
    reconnect()
    await settlePolls()
    // Nobody has answered for it: it may ask still.
    expect($sessionStates.get()[id]?.needsInput).toBe(true)

    homelab.away = false
    await pollAgain()
    check('its gateway answered', row)
    expect(Object.keys($approvalRequests.get())).toHaveLength(cards)
    expect(Object.keys($clarifyRequests.get())).toHaveLength(cards)
  })

  it('stops asking where no poll had ever listed the turn, the window’s own gateway included', () => {
    const { check, poll, start } = setup()
    act(() => setInboxSidebar(true))
    start()
    act(() => void writeSessionState(id, state => ({ ...state, needsInput: true })))
    check('asks', 'needs-input')

    act(() => reconcileBusyStatesOnReconnect())
    poll('absent')
    check('its gateway answered', 'unread')
  })

  it('goes on asking for a folder, which outlives the turn that needed it', async () => {
    const { cache, mark, reconnect } = parkAsking('access')
    const homelab = homelabAway([])
    await mountBackgroundSync(cache, { activeConnectionId: 'local' })
    reconnect()
    homelab.away = false
    await pollAgain()

    expect($sessionStates.get()[id]?.needsInput).toBe(false)
    expect(mark()).toBe('needs-input')
  })

  it('goes on asking what it asked after the list was asked for: the answer is older than that', () => {
    const { mark, poll, reconnect } = parkAsking()
    reconnect()
    const asked = $sessionStates.get()
    act(() => void writeSessionState(id, state => ({ ...state })))
    poll('absent', asked, 'homelab')
    expect(mark()).toBe('needs-input')
  })

  it('is asked about again after an answer that was too old to count, and stops asking with the next', async () => {
    const { cache, mark, reconnect } = parkAsking()
    const answers: ((list: unknown) => void)[] = []
    testOverrides.requestGatewayForAgent = vi.fn((connectionId: unknown) =>
      connectionId === 'homelab' ? new Promise(resolve => answers.push(resolve)) : Promise.resolve({ sessions: [] })
    )
    await mountBackgroundSync(cache, { activeConnectionId: 'local' })
    reconnect()
    await settlePolls()

    act(() => void writeSessionState(id, state => ({ ...state })))
    answers.shift()?.({ sessions: [] })
    await settlePolls()
    expect(mark()).toBe('needs-input')

    await pollAgain()
    answers.shift()?.({ sessions: [] })
    await settlePolls()
    expect(mark()).toBe('unread')
    expect([$approvalRequests.get(), $clarifyRequests.get()]).toEqual([{}, {}])
  })

  it('without the Inbox keeps its mark until its own events say otherwise, as it always did', () => {
    const { mark, poll, start } = setup()
    start()
    act(() => void writeSessionState(id, state => ({ ...state, needsInput: true })))
    act(() => reconcileBusyStatesOnReconnect())
    poll('absent')
    expect(mark()).toBe('needs-input')
  })
})

/** The Inbox's Working dock over the same stores: whether it holds the chat. */
function dockWorking() {
  stopDock = watchInboxTurns()

  return () => $inboxTurns.get().has(id)
}

const labelled = () => Object.values($inboxOutcomes.get()).filter(outcome => outcome.kind)

/** `homelab` answers its live list with `rows` once `away` is false; until then it cannot be reached. */
function homelabAway(rows: readonly object[] = []) {
  const gateway = { away: true }
  testOverrides.requestGatewayForAgent = vi.fn(async (connectionId: unknown) => {
    if (connectionId === 'homelab' && gateway.away) {
      throw new Error('Hermes gateway unavailable')
    }

    return { sessions: connectionId === 'homelab' ? rows : [] }
  })

  return gateway
}

it.each([
  { row: 'working', rows: [{ id, session_key: id, status: 'working' }], said: 'is still running' },
  { row: 'unread', rows: [], said: 'has ended' }
] as const)(
  'lets go of a parked turn whose gateway stays away, and takes its word once it says the turn $said',
  async ({ row, rows }) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { cache, check, reconnect } = parkOnHomelab()
    const inWorking = dockWorking()
    const homelab = homelabAway(rows)
    await mountBackgroundSync(cache, { activeConnectionId: 'local' })

    reconnect()
    await settlePolls()
    await pollAgain()
    check('unanswered', 'idle')
    expect(inWorking()).toBe(true)

    // Removed, signed out or parked for good. Nobody said how the turn ended, so the chat leaves Working
    // with no dot (it reads "Finished") and no label.
    vi.setSystemTime(Date.now() + 61_000)
    await pollAgain()
    check('let go', 'idle')
    expect(inWorking()).toBe(false)
    expect(labelled()).toEqual([])

    homelab.away = false
    await pollAgain()
    check('its gateway answered', row)
  }
)

it.each([
  { backend: 'its own backend, which this window does not poll', polled: 'remote-a' },
  { backend: 'the backend this window polls', polled: 'local' }
])('lets go of a turn the primary reconnect parked once $backend has not answered for it', async ({ polled }) => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { cache, check, start } = setup()
  act(() => {
    setInboxSidebar(true)
    recordSessionEventScope({ session_id: id, connectionId: 'local', profile: 'default' })
    $selectedStoredSessionId.set('hidden')
  })
  start()
  const inWorking = dockWorking()
  act(() => reconcileBusyStatesOnReconnect({ connectionId: 'local', primary: true }))

  // The window's poll goes to `polled`. The turn's own gateway, `local`, answers nothing.
  testOverrides.resolveSessionOwner = vi.fn(async () => ({ connectionId: polled, profile: 'default' }))
  testOverrides.requestGatewayForAgent = vi.fn(async (connectionId: unknown) => {
    if (connectionId === 'local') {
      throw new JsonRpcGatewayError('Internal error', { code: -32603 })
    }

    return { sessions: [] }
  })
  await mountBackgroundSync(cache, { activeConnectionId: 'local' })
  await pollAgain()
  check('unanswered', 'idle')
  expect(inWorking()).toBe(true)

  vi.setSystemTime(Date.now() + 61_000)
  await pollAgain()
  check('let go', 'idle')
  expect(inWorking()).toBe(false)
})

it('does not call a parked turn finished because its gateway is too old to list its turns', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { cache, check, reconnect } = parkOnHomelab()
  const inWorking = dockWorking()
  testOverrides.requestGatewayForAgent = vi.fn(async (connectionId: unknown) => {
    if (connectionId === 'homelab') {
      throw new JsonRpcGatewayError('Method not found', { code: -32601 })
    }

    return { sessions: [] }
  })
  await mountBackgroundSync(cache, { activeConnectionId: 'local' })

  reconnect()
  await settlePolls()
  await pollAgain()
  // It said nothing about the turn. Without the Inbox that lights the dot at once, as it always did.
  check('refused', 'idle')
  expect(inWorking()).toBe(true)

  vi.setSystemTime(Date.now() + 61_000)
  await pollAgain()
  check('let go', 'idle')
  expect(inWorking()).toBe(false)
})

it('gives a turn that is parked again its whole patience, however long ago an earlier park went unanswered', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { cache, check, reconnect, start } = parkOnHomelab()
  const inWorking = dockWorking()
  homelabAway()
  await mountBackgroundSync(cache, { activeConnectionId: 'local' })

  reconnect()
  await settlePolls()
  // No answer ever came: the chat's own stream carried on, with its next turn.
  start()
  check('next turn', 'working')

  vi.setSystemTime(Date.now() + 10 * 60_000)
  reconnect()
  await settlePolls()
  await pollAgain()
  check('parked again', 'idle')
  expect(inWorking()).toBe(true)
})

const homelabChat = makeSessionInfo({ connection_id: 'homelab', id, profile: 'default' })

it('lets go of a running turn whose gateway stops answering for it, and takes it back once it answers', async () => {
  fakeTimers()
  const { cache, check, start } = setup()
  act(() => {
    setInboxSidebar(true)
    recordSessionEventScope({ session_id: id, connectionId: 'homelab', profile: 'default' })
  })
  start()
  const inWorking = dockWorking()
  const homelab = homelabAway([{ id, session_key: id, status: 'working' }])
  await mountBackgroundSync(cache, { activeConnectionId: 'local' })
  expect(inWorking()).toBe(true)

  // Its socket dropped and never reopened, or its connection was removed: no reconnect ever retires the
  // claim, and each check on the silent turn goes unanswered.
  await wait(LIVE_TURN_EVENT_SILENCE_MS + 30_000)
  check('within the patience', 'working')
  expect(inWorking()).toBe(true)

  await wait(LIVE_TURN_EVENT_SILENCE_MS * 2)
  check('let go', 'idle')
  expect(inWorking()).toBe(false)
  // Settle no longer refuses the chat as still running.
  expect(isLiveChat(homelabChat)).toBe(false)
  expect(labelled()).toEqual([])

  homelab.away = false
  await pollAgain()
  check('its gateway answered', 'working')
  await wait(DOCK_AFTER_MS)
  expect(inWorking()).toBe(true)
})

it('keeps a silent turn in Working without a flicker when its gateway answers within the patience', async () => {
  fakeTimers()
  const { cache, check, start } = setup()
  act(() => {
    setInboxSidebar(true)
    recordSessionEventScope({ session_id: id, connectionId: 'homelab', profile: 'default' })
  })
  start()
  dockWorking()
  const homelab = homelabAway([{ id, session_key: id, status: 'working' }])
  await mountBackgroundSync(cache, { activeConnectionId: 'local' })
  const docked: boolean[] = []
  const unsubscribe = $inboxTurns.listen(turns => docked.push(turns.has(id)))

  await wait(LIVE_TURN_EVENT_SILENCE_MS + 30_000)
  homelab.away = false
  await wait(LIVE_TURN_EVENT_SILENCE_MS * 4)
  check('answered in time', 'working')
  expect(docked).toEqual([])
  unsubscribe()
})

it('keeps a silent turn in Working on a gateway that is connected but too old to say how it is doing', async () => {
  fakeTimers()
  const { cache, check, start } = setup()
  act(() => {
    setInboxSidebar(true)
    recordSessionEventScope({ session_id: id, connectionId: 'homelab', profile: 'default' })
  })
  start()
  const inWorking = dockWorking()
  // Its socket is open; it only lacks the method the check asks with.
  testOverrides.gatewayRouteState = (connectionId: unknown) => ({
    key: `${connectionId}`,
    open: connectionId === 'homelab'
  })
  testOverrides.requestGatewayForAgent = vi.fn(async (connectionId: unknown) => {
    if (connectionId === 'homelab') {
      throw new JsonRpcGatewayError('Method not found', { code: -32601 })
    }

    return { sessions: [] }
  })
  await mountBackgroundSync(cache, { activeConnectionId: 'local' })

  await wait(LIVE_TURN_EVENT_SILENCE_MS * 6)
  check('still running', 'working')
  expect(inWorking()).toBe(true)
})

const child = { goal: 'Look it up', status: 'running', subagent_id: 'child', task_index: 0 }

/** Work a chat runs outside its turn: the mark its row shows for it, and how its own event feed told of it. */
const outsideWork = {
  'a background process': {
    mark: 'background',
    tell: () => reconcileBackgroundProcesses(id, [{ command: 'serve', session_id: 'serve', status: 'running' }])
  },
  'a subagent': { mark: 'delegating', tell: () => upsertSubagent(id, child, true, 'subagent.start') }
}
type OutsideWork = keyof typeof outsideWork
const kindsOfWork = Object.keys(outsideWork) as OutsideWork[]

/** The chat's turn is over and `work` of it goes on, on a gateway that then answers or does not. The gateway is
 *  the window's own, or a second one its row names. */
async function leaveWorkRunning(work: OutsideWork, gateway: 'its own' | 'homelab') {
  const mounted = setup()
  const reach = { away: false }
  const listed = { [work === 'a subagent' ? 'subagents' : 'background']: 1, session_id: id }
  const answer = async (method: unknown) => {
    if (reach.away) {
      throw new Error('Hermes gateway unavailable')
    }

    return { sessions: method === 'subagent.roster' ? [listed] : [] }
  }
  testOverrides.requestGatewayForAgent = vi.fn(async (connectionId: unknown, _profile: unknown, method: unknown) =>
    connectionId === 'homelab' ? answer(method) : { sessions: [] }
  )
  const own = { connectionState: 'open', request: gateway === 'homelab' ? async () => ({ sessions: [] }) : answer }
  act(() => {
    setPrimaryGateway(own as never, 'default')
    $gateway.set(own as never)
    $gatewayState.set('open')

    if (gateway === 'homelab') {
      $sessions.set($sessions.get().map(row => ({ ...row, connection_id: 'homelab' })))
      recordSessionEventScope({ session_id: id, connectionId: 'homelab', profile: 'default' })
    }
  })
  mounted.start()
  mounted.event('message.complete', { text: 'Done' })
  await mountBackgroundSync(mounted.cache, { activeConnectionId: 'local' })
  act(outsideWork[work].tell)

  return { ...mounted, reach }
}

describe.each(kindsOfWork)('a chat whose turn is over with %s left running', work => {
  it('leaves Working once its gateway has stopped answering for it, and is back when the gateway is', async () => {
    fakeTimers()
    act(() => setInboxSidebar(true))
    const { mark, reach } = await leaveWorkRunning(work, 'homelab')
    const inWorking = dockWorking()
    await wait(DOCK_AFTER_MS)
    expect(inWorking()).toBe(true)

    // The roster asks a gateway with no open socket once a minute: the first miss is within the patience.
    reach.away = true
    await wait(70_000)
    expect(inWorking()).toBe(true)
    expect(mark()).toBe(outsideWork[work].mark)

    await wait(120_000)
    expect(inWorking()).toBe(false)
    // The gateway did say how the turn itself ended, and the row says no more than that.
    expect(mark()).toBe('unread')
    expect(labelled().map(outcome => outcome.kind)).toEqual(['finished'])
    expect(isLiveChat(homelabChat)).toBe(false)

    reach.away = false
    await wait(5 * 60_000)
    expect(inWorking()).toBe(true)
  })

  it('leaves Working once the window’s own gateway has been gone for as long', async () => {
    fakeTimers()
    act(() => setInboxSidebar(true))
    const { reach } = await leaveWorkRunning(work, 'its own')
    const inWorking = dockWorking()
    await wait(DOCK_AFTER_MS)
    expect(inWorking()).toBe(true)

    reach.away = true
    act(() => $gatewayState.set('closed'))
    await wait(30_000)
    expect(inWorking()).toBe(true)
    await wait(40_000)
    expect(inWorking()).toBe(false)

    reach.away = false
    act(() => $gatewayState.set('open'))
    await wait(DOCK_AFTER_MS + 1_000)
    expect(inWorking()).toBe(true)
  })

  it('stays in Working on a gateway too old to say while that one is connected, and no longer', async () => {
    fakeTimers()
    act(() => setInboxSidebar(true))
    await leaveWorkRunning(work, 'homelab')
    const inWorking = dockWorking()
    let connected = true
    testOverrides.gatewayRouteState = (connectionId: unknown) => ({
      key: `${connectionId}`,
      open: connectionId === 'homelab' && connected
    })
    testOverrides.requestGatewayForAgent = vi.fn(async () => {
      throw new JsonRpcGatewayError('Method not found', { code: -32601 })
    })

    await wait(5 * 60_000)
    expect(inWorking()).toBe(true)

    // It is not asked again once it refused, so its socket is all there is to go by.
    connected = false
    await wait(40_000)
    expect(inWorking()).toBe(true)
    await wait(40_000)
    expect(inWorking()).toBe(false)

    connected = true
    await wait(60_000)
    expect(inWorking()).toBe(true)
  })
})

// The Inbox's setting outlives a return to the classic sidebar, which has no Working dock to hold a chat in
// and no Finished label: its running mark and its dot are all it can say.
describe.each([
  { classic: false, inbox: false, sidebar: 'the Inbox off' },
  { classic: true, inbox: true, sidebar: 'the Inbox on in Settings and the classic sidebar on screen' }
])('with $sidebar everything reads as it always did', ({ classic, inbox }) => {
  function onHomelab() {
    const mounted = setup()
    act(() => {
      setPortalPreferred(!classic)
      setInboxSidebar(inbox)
      recordSessionEventScope({ session_id: id, connectionId: 'homelab', profile: 'default' })
    })
    mounted.start()

    return mounted
  }

  it('a turn whose gateway stops answering keeps its running mark', async () => {
    fakeTimers()
    const { cache, check } = onHomelab()
    homelabAway()
    await mountBackgroundSync(cache, { activeConnectionId: 'local' })

    await wait(LIVE_TURN_EVENT_SILENCE_MS * 6)
    check('still claimed', 'working')
  })

  it.each(kindsOfWork)('a chat with %s left running keeps its mark while its gateway is away', async work => {
    fakeTimers()
    act(() => {
      setPortalPreferred(!classic)
      setInboxSidebar(inbox)
    })
    const { mark, reach } = await leaveWorkRunning(work, 'homelab')

    reach.away = true
    await wait(5 * 60_000)
    expect(mark()).toBe(outsideWork[work].mark)
    expect(isLiveChat(homelabChat)).toBe(true)
  })

  it('a second gateway’s own reconnect lights the dot of the turn it retires', () => {
    const { check } = onHomelab()
    act(() => reconcileBusyStatesOnReconnect('conn:homelab::default'))
    check('retired', 'unread')
  })

  it('a gateway too old to list its turns lights the dot of the one that waited for its list', async () => {
    const { cache, check } = onHomelab()
    act(() => reconcileBusyStatesOnReconnect({ connectionId: 'homelab', primary: true }))
    check('parked', 'idle')
    testOverrides.requestGatewayForAgent = vi.fn(async (connectionId: unknown) => {
      if (connectionId === 'homelab') {
        throw new JsonRpcGatewayError('Method not found', { code: -32601 })
      }

      return { sessions: [] }
    })
    await mountBackgroundSync(cache, { activeConnectionId: 'local' })
    check('refused', 'unread')
  })
})

it('does not reap a runtime rebound to another busy chat before an empty poll', () => {
  const { cache, cached, poll } = setup()
  poll('working')
  act(() => {
    cache.updateSessionState(
      id,
      state => ({ ...state, storedSessionId: 'other-chat', busy: true, needsInput: false }),
      'other-chat'
    )
  })
  poll('absent')
  expect(cached()).toMatchObject({ storedSessionId: 'other-chat', busy: true })
  expect($unreadFinishedSessionIds.get()).not.toContain('other-chat')
})

it('skips a conflicting snapshot instead of overwriting the mirror or rekeying a held tile', () => {
  const { cache, cached, poll } = setup()
  act(() => {
    $sessionTiles.set([{ runtimeId: id, storedSessionId: 'different' }])
    cache.updateSessionState(
      id,
      state => ({ ...state, storedSessionId: 'different', busy: false, needsInput: false }),
      'different'
    )
  })
  poll('working')
  expect(cached()).toMatchObject({ storedSessionId: 'different', busy: false })
  expect($sessionStates.get()[id]).toMatchObject({ storedSessionId: 'different', busy: false })
  expect($sessionTiles.get()[0]?.storedSessionId).toBe('different')
})

it('keeps a snapshot-only parked completion scoped to its originating gateway', () => {
  const { check, poll } = setup()
  poll('working', $sessionStates.get(), 'homelab')
  act(() => reconcileBusyStatesOnReconnect())
  check('parked', 'idle', true)
  poll('absent', $sessionStates.get(), 'other')
  check('foreign empty poll cannot confirm', 'idle', true)
  poll('absent', $sessionStates.get(), 'homelab')
  check('owning empty poll confirms', 'unread', true)
})

it('blocks foreign working polls and parked waiting reaps while preserving owner recovery', () => {
  const { check, event, poll } = setup()
  poll('working', $sessionStates.get(), 'homelab')
  act(() => reconcileBusyStatesOnReconnect())
  poll('working', $sessionStates.get(), 'other')
  check('foreign working poll ignored before revive', 'idle', true)
  poll('working', $sessionStates.get(), 'homelab')
  check('owning working poll revives', 'working', true)

  act(() => reconcileBusyStatesOnReconnect())
  poll('working', $sessionStates.get(), 'other')
  check('foreign working poll ignored', 'idle', true)
  act(() =>
    rehydrateLiveSessionStatuses(
      { sessions: [{ id: 'foreign-rt', session_key: id, status: 'working' }] },
      Date.now(),
      'default',
      $sessionStates.get(),
      'other'
    )
  )
  expect($sessionStates.get()['foreign-rt']).toBeUndefined()
  act(() =>
    rehydrateLiveSessionStatuses(
      { sessions: [{ id, session_key: 'foreign-stored', status: 'working' }] },
      Date.now(),
      'default',
      $sessionStates.get(),
      'other'
    )
  )
  expect($sessionStates.get()[id]?.storedSessionId).toBe(id)
  check('foreign runtime same stored id ignored', 'idle', true)
  poll('absent', $sessionStates.get(), 'homelab')
  check('owning empty poll still confirms', 'unread', true)

  poll('working', $sessionStates.get(), 'other')
  event('message.complete', { text: 'Done' })
  poll('waiting', $sessionStates.get(), 'homelab')
  act(() => reconcileBusyStatesOnReconnect())
  poll('absent', $sessionStates.get(), 'other')
  expect($sessionStates.get()[id]?.needsInput).toBe(true)
  poll('absent', $sessionStates.get(), 'homelab')
  expect($sessionStates.get()[id]?.needsInput).toBe(false)
})

it('retains a rotated stored id after an in-flight update so a later empty poll can reap it', () => {
  const { cache, cached, event, poll } = setup()
  const rotated = 'rotated'
  poll('working')
  act(() => {
    cache.updateSessionState(
      id,
      state => ({ ...state, storedSessionId: rotated, busy: true, needsInput: false }),
      rotated
    )
  })
  const baseline = $sessionStates.get()
  event('tool.start', tool)
  const withTool = cached()
  expect($sessionStates.get()[id]).not.toBe(baseline[id])
  act(() =>
    rehydrateLiveSessionStatuses(
      { sessions: [{ id, session_key: rotated, status: 'working' }] },
      Date.now(),
      'default',
      baseline
    )
  )
  expect(cached()).toBe(withTool)
  poll('absent')
  expect(cached()).toMatchObject({ storedSessionId: rotated, busy: false })
  expect($unreadFinishedSessionIds.get()).toContain(rotated)

  act(() => {
    cache.updateSessionState(id, state => ({ ...state, storedSessionId: id, busy: true, needsInput: false }), id)
  })
  poll('working')
  const beforeRebind = $sessionStates.get()
  act(() => {
    cache.updateSessionState(
      id,
      state => ({ ...state, storedSessionId: 'rebound', busy: true, needsInput: false }),
      'rebound'
    )
  })
  poll('working', beforeRebind)
  poll('absent')
  expect(cached()).toMatchObject({ storedSessionId: 'rebound', busy: true })
  expect($unreadFinishedSessionIds.get()).not.toContain('rebound')
})
