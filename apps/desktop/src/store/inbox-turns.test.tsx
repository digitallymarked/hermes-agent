import { registryBackendScopeKey } from '@hermes/shared'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { rehydrateLiveSessionStatuses, resetLiveRuntimeTracking } from '@/app/contrib/hooks/use-background-sync'
import { createClientSessionState } from '@/lib/chat-runtime'

import { $inboxSidebarChoice, setInboxSidebar } from './chat-inbox'
import { $inboxTurns, watchInboxTurns } from './inbox-turns'
import { $selectedStoredSessionId, $sessions, $unreadFinishedSessionIds } from './session'
import {
  $sessionStates,
  clearAllSessionStates,
  parkedReconnects,
  publishSessionState,
  reconcileBusyStatesOnReconnect,
  recordSessionEventScope
} from './session-states'

const working = () => [...$inboxTurns.get()].sort(([, a], [, b]) => a - b).map(([id]) => id)

const publish = (id: string, state: object) => publishSessionState(id, { ...createClientSessionState(id), ...state })

const snapshot = (rows: Record<string, 'idle' | 'waiting' | 'working'>) =>
  rehydrateLiveSessionStatuses({
    sessions: Object.entries(rows).map(([id, status]) => ({ id, session_key: id, status }))
  })

let stop: () => void

beforeEach(() => {
  vi.useFakeTimers()
  clearAllSessionStates()
  resetLiveRuntimeTracking()
  $sessions.set([])
  stop = watchInboxTurns()
  // 'late' is published first, so nothing but its start can put it after 'early'.
  publish('late', { busy: true, turnStartedAt: 2_000 })
  publish('early', { busy: true, turnStartedAt: 1_000 })
})

afterEach(() => {
  stop()
  clearAllSessionStates()
  $unreadFinishedSessionIds.set([])
  $selectedStoredSessionId.set(null)
  $inboxSidebarChoice.set(null)
  vi.useRealTimers()
})

it('a turn is in Working from its first moment to its last, by the start that was known first', () => {
  publish('next', { busy: true, turnStartedAt: 3_000 })
  expect(working()).toEqual(['early', 'late', 'next'])

  publish('early', { busy: true, turnStartedAt: 9_000 })
  expect(working()).toEqual(['early', 'late', 'next'])
  publish('early', { turnStartedAt: 9_000 })
  expect(working()).toEqual(['late', 'next'])
})

it('a turn still running across a reconnect never leaves Working, and keeps its place', () => {
  const seen: string[][] = []
  const unsubscribe = $inboxTurns.listen(() => seen.push(working()))

  reconcileBusyStatesOnReconnect()
  expect(working()).toEqual(['early', 'late'])

  snapshot({ early: 'working', late: 'working' })
  expect(working()).toEqual(['early', 'late'])
  expect(seen).toEqual([])
  unsubscribe()
})

it('a turn that ended meanwhile leaves Working as the backend says so', () => {
  reconcileBusyStatesOnReconnect()
  snapshot({ early: 'idle', late: 'working' })
  expect(working()).toEqual(['late'])
})

it('a turn that ended meanwhile leaves Working in the chat being read too, where no dot lights', () => {
  $selectedStoredSessionId.set('early')
  reconcileBusyStatesOnReconnect()
  snapshot({ early: 'idle', late: 'working' })
  expect($unreadFinishedSessionIds.get()).toEqual([])
  expect(working()).toEqual(['late'])
})

// A chat on a second gateway: its own socket's reconnect retires its turn, and only its own list can answer for it.
const homelab = registryBackendScopeKey('homelab', 'default')

const onHomelab = () => {
  setInboxSidebar(true)
  recordSessionEventScope({ connectionId: 'homelab', profile: 'default', session_id: 'early' })
}

const homelabAnswers = (status: 'idle' | 'working') =>
  rehydrateLiveSessionStatuses(
    { sessions: [{ id: 'early', session_key: 'early', status }] },
    Date.now(),
    'default',
    $sessionStates.get(),
    'homelab',
    new Set(parkedReconnects.values())
  )

it('a turn still running across a second gateway’s reconnect never leaves Working either', () => {
  onHomelab()
  const seen: string[][] = []
  const unsubscribe = $inboxTurns.listen(() => seen.push(working()))

  reconcileBusyStatesOnReconnect(homelab)
  expect(working()).toEqual(['early', 'late'])
  expect($unreadFinishedSessionIds.get()).toEqual([])

  homelabAnswers('working')
  expect(working()).toEqual(['early', 'late'])
  expect(seen).toEqual([])
  unsubscribe()
})

it('a turn that ended while a second gateway was away leaves Working as that gateway says so', () => {
  onHomelab()
  reconcileBusyStatesOnReconnect(homelab)
  homelabAnswers('idle')
  expect(working()).toEqual(['late'])
  expect($unreadFinishedSessionIds.get()).toEqual(['early'])
})

it('a turn that waited for an answer goes on in Working at once, in its place', () => {
  publish('early', { busy: true, needsInput: true, turnStartedAt: null })
  publish('early', { busy: true, turnStartedAt: null })
  expect(working()).toEqual(['early', 'late'])
})
