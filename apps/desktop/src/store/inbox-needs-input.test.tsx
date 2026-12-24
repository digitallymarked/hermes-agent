import type { GatewayEvent } from '@hermes/shared'
import { act, cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { rehydrateLiveSessionStatuses, resetLiveRuntimeTracking } from '@/app/contrib/hooks/use-background-sync'
import { type MessageStreamHarness, renderMessageStream } from '@/app/session/hooks/use-message-stream/test-harness'
import type { ClientSessionState } from '@/app/types'
import { createClientSessionState } from '@/lib/chat-runtime'

import { $inboxSidebarChoice, setInboxSidebar } from './chat-inbox'
import { $deviceConsents, type DeviceConsentRequest, dropDeviceConsents } from './device-consents'
import { clearAllPrompts, clearApprovalRequest, clearSecretRequest, clearSudoRequest } from './prompts'
import { $sessions, $unreadFinishedSessionIds } from './session'
import { $sessionDotStateById } from './session-dot-state'
import {
  $sessionStates,
  clearAllSessionStates,
  publishSessionState,
  reconcileBusyStatesOnReconnect
} from './session-states'

const dot = () => $sessionDotStateById.get().s1
const snapshot = (status: 'idle' | 'waiting' | 'working') =>
  rehydrateLiveSessionStatuses({ sessions: [{ id: 's1', session_key: 's1', status }] })

let stream: MessageStreamHarness
const emit = (type: string, payload: object) =>
  act(() => stream.handleEvent({ payload, session_id: 's1', type } as unknown as GatewayEvent))

beforeEach(() => {
  setInboxSidebar(true)
  clearAllSessionStates()
  resetLiveRuntimeTracking()
  $sessions.set([])
  const states = new Map<string, ClientSessionState>()

  // A background chat: no session is active in this window.
  stream = renderMessageStream(null, {
    states,
    updateSessionState: (id, updater) => {
      // One state behind both, as the app's cache and store are.
      const next = updater($sessionStates.get()[id] ?? createClientSessionState(id))
      states.set(id, next)
      publishSessionState(id, next)

      return next
    }
  })
  emit('message.start', {})
})

afterEach(() => {
  $inboxSidebarChoice.set(null)
  cleanup()
  clearAllPrompts()
  clearAllSessionStates()
  $unreadFinishedSessionIds.set([])
})

const asks = [
  ['approval', { command: 'make', description: '', request_id: 'q1' }, () => clearApprovalRequest('s1', 'q1')],
  ['sudo', { command: 'make' }, () => clearSudoRequest('s1', 'srq-sudo')],
  ['secret', { env_var: 'KEY', prompt: 'Key' }, () => clearSecretRequest('s1', 'srq-secret')]
] as const

describe.each(asks)('a chat in the background asking for %s', (method, params, answered) => {
  beforeEach(() => {
    act(() => void stream.handleRequest(method, { ...params, session_id: 's1' }))
    expect(dot()).toBe('needs-input')
  })

  it('goes back to Working as soon as it is answered', () => {
    act(answered)
    expect(dot()).toBe('working')
  })

  it('leaves Needs input when the request expires', () => {
    emit('request.cancel', { id: `srq-${method}`, reason: 'timeout' })
    expect(dot()).toBe('working')
  })
})

it('keeps asking while a second approval is still open', () => {
  act(() => void stream.handleRequest('approval', { command: 'a', request_id: 'q1', session_id: 's1' }, 'srq-1'))
  act(() => void stream.handleRequest('approval', { command: 'b', request_id: 'q2', session_id: 's1' }, 'srq-2'))
  act(() => clearApprovalRequest('s1', 'q1'))
  expect(dot()).toBe('needs-input')

  act(() => clearApprovalRequest('s1', 'q2'))
  expect(dot()).toBe('working')
})

it("keeps asking while a remote agent's first-use card is still open", () => {
  const card = { gone: () => false, requestId: 'srq-device', sessionId: 's1', settled: () => {} }
  act(() => void stream.handleRequest('approval', { command: 'a', request_id: 'q1', session_id: 's1' }, 'srq-1'))
  act(() => $deviceConsents.set([card as unknown as DeviceConsentRequest]))

  act(() => clearApprovalRequest('s1', 'q1'))
  expect(dot()).toBe('needs-input')

  act(() => dropDeviceConsents('s1'))
  expect(dot()).toBe('working')
})

it('a request opened before this window connected needs input, until it is answered elsewhere', () => {
  clearAllSessionStates()
  snapshot('waiting')
  expect(dot()).toBe('needs-input')
  snapshot('working')
  expect(dot()).toBe('working')
})

it('a request still open after a reconnect needs input, and one answered meanwhile does not', () => {
  act(() => void stream.handleRequest('sudo', { command: 'make', session_id: 's1' }))
  reconcileBusyStatesOnReconnect()
  snapshot('waiting')
  expect(dot()).toBe('needs-input')

  reconcileBusyStatesOnReconnect()
  snapshot('working')
  expect(dot()).toBe('working')
})

it('with the Inbox off the sidebar keeps its own timing', () => {
  setInboxSidebar(false)
  act(() => void stream.handleRequest('sudo', { command: 'make', session_id: 's1' }))
  act(() => clearSudoRequest('s1', 'srq-sudo'))
  expect(dot()).toBe('needs-input')
})
