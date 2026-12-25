import type { GatewayEvent } from '@hermes/shared'
import { act, cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { rehydrateLiveSessionStatuses, resetLiveRuntimeTracking } from '@/app/contrib/hooks/use-background-sync'
import { renderMessageStream } from '@/app/session/hooks/use-message-stream/test-harness'
import type { ClientSessionState } from '@/app/types'
import { createClientSessionState } from '@/lib/chat-runtime'
import { makeSessionInfo } from '@/test/session-info'

import { $inboxSidebarChoice, setInboxSidebar } from './chat-inbox'
import { $inboxOutcomes, rowOutcome, watchInboxOutcomes } from './inbox-outcomes'
import { $selectedStoredSessionId, $sessions, $unreadFinishedSessionIds } from './session'
import {
  $workingSessionIds,
  clearAllSessionStates,
  dropTilesForProfile,
  migrateTilesForProfile,
  publishSessionState,
  reconcileBusyStatesOnReconnect,
  recordSessionEventScope
} from './session-states'

const chat = (id: string, extra = {}) =>
  makeSessionInfo({ id, message_count: 1, profile: 'default', title: id, ...extra })
const label = (row = chat('s1')) => rowOutcome($inboxOutcomes.get(), row)

let stop: () => void
let emit: (type: string, turn: number, payload?: object, session?: string) => void

/** A window's event stream, writing through to the store as the app's does. */
function mountStream() {
  const states = new Map<string, ClientSessionState>()

  const stream = renderMessageStream(null, {
    states,
    updateSessionState: (id, updater) => {
      const next = updater(states.get(id) ?? createClientSessionState(id))
      states.set(id, next)
      publishSessionState(id, next)

      return next
    }
  })

  emit = (type, turn, payload = {}, session = 's1') =>
    act(() =>
      stream.handleEvent({
        authority_epoch: 1,
        execution_generation: turn,
        payload,
        session_id: session,
        type
      } as unknown as GatewayEvent)
    )

  return states
}

const start = (turn: number) => emit('message.start', turn)
const end = (turn: number, status = 'complete') =>
  emit('message.complete', turn, { error: 'boom', status, text: 'Done' })

interface PolledTurn {
  status: 'idle' | 'working'
  turn?: number
  turn_outcome?: 'completed' | 'failed' | 'interrupted'
}

const snapshot = (row: PolledTurn) =>
  rehydrateLiveSessionStatuses({ sessions: [{ id: 's1', session_key: 's1', ...row }] })

/** The window goes away and comes back: only what is persisted is left. */
function reload() {
  stop()
  cleanup()
  clearAllSessionStates()
  resetLiveRuntimeTracking()
  stop = watchInboxOutcomes()
  mountStream()
}

function read(id = 's1') {
  $selectedStoredSessionId.set(id)
  $selectedStoredSessionId.set(null)
}

beforeEach(() => {
  setInboxSidebar(true)
  clearAllSessionStates()
  resetLiveRuntimeTracking()
  $inboxOutcomes.set({})
  $sessions.set([chat('s1')])
  $selectedStoredSessionId.set(null)
  $unreadFinishedSessionIds.set([])
  vi.spyOn(window.document, 'hasFocus').mockReturnValue(true)
  stop = watchInboxOutcomes()
  mountStream()
})

afterEach(() => {
  $inboxSidebarChoice.set(null)
  stop()
  cleanup()
  $sessions.set([])
  vi.restoreAllMocks()
})

describe('a turn this window sees end', () => {
  it.each([
    ['complete', 'finished'],
    ['error', 'failed'],
    ['interrupted', undefined]
  ])('%s reads as %s until the chat is read', (status, kind) => {
    start(5)
    end(5, status)
    expect(label()).toBe(kind)

    read()
    expect(label()).toBeUndefined()
  })

  it('a turn the user stopped has no label, even when it completes before the stop lands', () => {
    cleanup()
    const states = mountStream()
    start(5)
    states.set('s1', { ...states.get('s1')!, busy: false, interrupted: true })
    end(5)
    expect(label()).toBeUndefined()
  })

  it('a retry clears Failed as it starts, and its own end replaces it', () => {
    start(5)
    end(5, 'error')
    start(6)
    expect(label()).toBeUndefined()

    end(6)
    expect(label()).toBe('finished')
  })

  it('a repeated end does not label a chat that has been read', () => {
    start(5)
    end(5)
    read()
    end(5)
    expect(label()).toBeUndefined()
  })

  it('a late end does not replace a newer one, in a window that never saw the newer turn start', () => {
    start(6)
    end(6, 'error')
    reload()
    end(5)
    expect(label()).toBe('failed')
  })
})

describe('a turn that ends while the window is away', () => {
  it.each([
    ['completed', 'finished'],
    ['failed', 'failed'],
    ['interrupted', undefined]
  ] as const)('after a reconnect, %s leaves Working as %s', (turn_outcome, kind) => {
    start(5)
    reconcileBusyStatesOnReconnect()
    expect(label()).toBeUndefined()

    snapshot({ status: 'idle', turn: 5, turn_outcome })
    expect($workingSessionIds.get()).toEqual([])
    expect(label()).toBe(kind)
  })

  it('after a reload, the backend still says how it ended', () => {
    start(5)
    reload()
    snapshot({ status: 'idle', turn: 5, turn_outcome: 'failed' })
    expect(label()).toBe('failed')
  })

  it('a turn first seen by the poll is told apart from the one before it', () => {
    snapshot({ status: 'working', turn: 5 })
    reload()
    snapshot({ status: 'idle', turn: 4, turn_outcome: 'failed' })
    expect(label()).toBeUndefined()

    snapshot({ status: 'idle', turn: 5, turn_outcome: 'completed' })
    expect(label()).toBe('finished')
  })

  it('without proof there is no label, only the unread cue', () => {
    start(5)
    reconcileBusyStatesOnReconnect()
    snapshot({ status: 'idle' })
    expect($workingSessionIds.get()).toEqual([])
    expect($unreadFinishedSessionIds.get()).toEqual(['s1'])
    expect(label()).toBeUndefined()
  })

  it('a turn still running is not finished', () => {
    start(5)
    reconcileBusyStatesOnReconnect()
    snapshot({ status: 'working', turn: 5 })
    expect($workingSessionIds.get()).toEqual(['s1'])
    expect(label()).toBeUndefined()
  })

  it('an outcome already read, or a chat never seen running, gains no label from the poll', () => {
    start(5)
    end(5)
    read()
    reload()
    snapshot({ status: 'idle', turn: 5, turn_outcome: 'completed' })
    expect(label()).toBeUndefined()

    rehydrateLiveSessionStatuses({
      sessions: [{ id: 'old', session_key: 'old', status: 'idle', turn: 9, turn_outcome: 'completed' }]
    })
    expect(label(chat('old'))).toBeUndefined()
  })
})

describe('reading', () => {
  it('a chat open in a window without focus is unread until the window is focused', () => {
    vi.mocked(window.document.hasFocus).mockReturnValue(false)
    $selectedStoredSessionId.set('s1')
    start(5)
    end(5)
    expect(label()).toBe('finished')

    vi.mocked(window.document.hasFocus).mockReturnValue(true)
    window.dispatchEvent(new Event('focus'))
    expect(label()).toBeUndefined()

    start(6)
    end(6)
    expect(label()).toBeUndefined()
  })

  it('an unread chat that comes on screen in a window without focus is still unread', () => {
    start(5)
    end(5)
    expect($unreadFinishedSessionIds.get()).toEqual(['s1'])
    vi.mocked(window.document.hasFocus).mockReturnValue(false)
    $selectedStoredSessionId.set('s1')
    $unreadFinishedSessionIds.set([])
    expect(label()).toBe('finished')
  })

  it('marking a chat read clears it', () => {
    start(5)
    end(5)
    $unreadFinishedSessionIds.set([])
    expect(label()).toBeUndefined()
  })

  it('a chat read in another window is read here too', () => {
    start(5)
    end(5)
    const key = 'hermes.desktop.inboxOutcomes.v1'
    localStorage.setItem(key, '{}')
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: '{}' }))
    expect(label()).toBeUndefined()
  })
})

describe('whose label it is', () => {
  it('follows a chat whose stored id compression rotates', () => {
    start(5)
    end(5)
    const rotated = chat('s2', { _lineage_ids: ['s1', 's2'], _lineage_root_id: 's1' })
    $sessions.set([rotated])
    expect(label(rotated)).toBe('finished')

    read('s2')
    expect(label(rotated)).toBeUndefined()
  })

  it('belongs to one agent: a chat with the same id elsewhere has its own', () => {
    const here = chat('s1', { connection_id: 'local' })
    const there = chat('s1', { connection_id: 'studio', profile: 'scout' })
    $sessions.set([here, there])
    recordSessionEventScope({ connectionId: 'studio', profile: 'scout', session_id: 's1' })
    start(5)
    end(5, 'error')

    expect(label(there)).toBe('failed')
    expect(label(here)).toBeUndefined()
  })

  it('belongs to the agent that was asked, where no event has told of the turn', () => {
    const here = chat('s1', { connection_id: 'local' })
    const there = chat('s1', { connection_id: 'studio', profile: 'scout' })
    $sessions.set([here, there])
    const poll = (row: PolledTurn) =>
      rehydrateLiveSessionStatuses(
        { sessions: [{ id: 's1', session_key: 's1', ...row }] },
        Date.now(),
        'scout',
        undefined,
        'studio'
      )

    poll({ status: 'working', turn: 5 })
    poll({ status: 'idle', turn: 5, turn_outcome: 'failed' })
    expect(label(there)).toBe('failed')
    expect(label(here)).toBeUndefined()
  })
})

describe('a profile that goes away or is renamed', () => {
  const scout = chat('s1', { connection_id: 'local', profile: 'scout' })
  const elsewhere = chat('s2', { connection_id: 'studio', profile: 'scout' })

  beforeEach(() => {
    $sessions.set([scout, elsewhere, chat('s3', { connection_id: 'local' })])
    recordSessionEventScope({ connectionId: 'local', profile: 'scout', session_id: 's1' })
    recordSessionEventScope({ connectionId: 'studio', profile: 'scout', session_id: 's2' })
    recordSessionEventScope({ connectionId: 'local', profile: 'default', session_id: 's3' })

    for (const session of ['s1', 's2', 's3']) {
      emit('message.start', 5, {}, session)
      emit('message.complete', 5, { status: 'complete', text: 'Done' }, session)
    }
  })

  const labels = () => [scout, elsewhere, chat('s3', { connection_id: 'local' })].map(row => label(row))

  it('a removed profile takes its labels with it: a later one of that name has none', () => {
    expect(labels()).toEqual(['finished', 'finished', 'finished'])
    dropTilesForProfile('scout')

    // The same name on another gateway, and the other profiles here, keep theirs.
    expect(labels()).toEqual([undefined, 'finished', 'finished'])
  })

  it('a renamed profile keeps its labels under the new name', async () => {
    await migrateTilesForProfile('scout', 'ranger')

    expect(label({ ...scout, profile: 'ranger' })).toBe('finished')
    expect(labels()).toEqual([undefined, 'finished', 'finished'])
  })
})

it('with the Inbox off nothing is recorded', () => {
  setInboxSidebar(false)
  start(5)
  end(5)
  expect($inboxOutcomes.get()).toEqual({})
})
