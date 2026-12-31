// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { HermesGateway } from '@/hermes'
import { createClientSessionState } from '@/lib/chat-runtime'
import { $backgroundRunningSessionIds, reconcileBackgroundProcesses, resetSessionBackground } from '@/store/composer-status'
import { $gateway } from '@/store/gateway'
import { $profiles } from '@/store/profile'
import { $runningProcesses } from '@/store/running-processes'
import { $gatewayState, $sessions, $unreadFinishedSessionIds } from '@/store/session'
import { $sessionDotStateById } from '@/store/session-dot-state'
import * as router from '@/store/session-request-router'
import { clearAllSessionStates, publishSessionState } from '@/store/session-states'
import { makeSessionInfo } from '@/test/session-info'

import { useLiveWorkRoster } from './use-live-work-roster'

const NOTHING = { finished: [], processes: [], sessions: [] }
let answer: object = NOTHING

const counts = (more: object) => ({
  ...NOTHING,
  sessions: [
    { background: 1, follow_ups: 0, jobs: 0, services: 0, session_id: 'chat', subagents: 0, tasks: [], unknown: 0, ...more }
  ]
})

const settle = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
const dot = () => $sessionDotStateById.get().chat
const listed = (status: string, kind?: string) =>
  act(() => reconcileBackgroundProcesses('run', [{ command: 'build', kind, session_id: `p-${kind}`, status }]))

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  $gateway.set({ request: vi.fn(async () => answer) } as unknown as HermesGateway)
  $gatewayState.set('open')
  $sessions.set([makeSessionInfo({ id: 'chat', profile: 'default' })])
  answer = NOTHING
})

afterEach(() => {
  cleanup()
  resetSessionBackground('run')
  clearAllSessionStates()
  $gateway.set(null)
  $gatewayState.set('closed')
  $sessions.set([])
  $unreadFinishedSessionIds.set([])
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it.each([
  ['a job', { jobs: 1 }, 'background'],
  ['a turn to come', { background: 0, follow_ups: 1 }, 'background'],
  ['a server', { services: 1 }, undefined],
  ['a process of unknown kind', { unknown: 1 }, undefined]
])('with %s', async (_what, more, state) => {
  answer = counts(more)
  renderHook(() => useLiveWorkRoster())
  await settle(0)
  expect(dot()).toBe(state)
})

it('lets a finished chat with a server read as unread', async () => {
  answer = counts({ services: 1 })
  $unreadFinishedSessionIds.set(['chat'])
  renderHook(() => useLiveWorkRoster())
  await settle(0)
  expect(dot()).toBe('unread')
})

it('has every process count with a gateway that does not tell kinds apart, and lists none', async () => {
  answer = { sessions: [{ background: 1, session_id: 'chat', subagents: 0 }] }
  renderHook(() => useLiveWorkRoster())
  await settle(0)
  expect(dot()).toBe('background')
  expect($runningProcesses.get()).toEqual([])
})

it('keeps an open chat working from the end of its job to the end of the turn about it', async () => {
  renderHook(() => useLiveWorkRoster())
  await settle(1_000)
  publishSessionState('run', createClientSessionState('chat'))
  const states: (string | undefined)[] = []
  const stop = $sessionDotStateById.listen(states_ => void states.push(states_.chat))

  listed('running', 'job')
  answer = counts({ background: 0, follow_ups: 1 })
  listed('exited', 'job')
  await settle(1_000)
  act(() => publishSessionState('run', { ...createClientSessionState('chat'), busy: true }))
  answer = NOTHING
  act(() => publishSessionState('run', createClientSessionState('chat')))
  await settle(1_000)
  stop()

  expect(states.filter((state, at) => state !== states[at - 1])).toEqual(['background', 'working', 'background', 'unread'])
  expect($backgroundRunningSessionIds.get()).toEqual([])
})

it('asks an agent no row leads to as well, once the gateway tells of processes', async () => {
  $profiles.set([{ name: 'default' }, { name: 'coach' }] as never)
  const routed = vi.spyOn(router, 'requestForSessionProfile')
  const asked = () => routed.mock.calls.map(([owner]) => owner).filter(owner => owner === 'coach')
  answer = { sessions: [] }
  const { unmount } = renderHook(() => useLiveWorkRoster())
  await settle(20_000)
  expect(asked()).toEqual([])
  unmount()

  answer = NOTHING
  renderHook(() => useLiveWorkRoster())
  await settle(20_000)
  expect(asked()).toHaveLength(1)
  $profiles.set([])
})

it('does not hold an open chat for a server', () => {
  publishSessionState('run', createClientSessionState('chat'))
  listed('running', 'service')
  expect(dot()).not.toBe('background')
  listed('exited', 'service')
  expect(dot()).not.toBe('background')
})
