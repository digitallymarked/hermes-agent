import type { GatewayEvent } from '@hermes/shared'
import { act, cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { rehydrateLiveSessionStatuses, resetLiveRuntimeTracking } from '@/app/contrib/hooks/use-background-sync'
import { openSession } from '@/app/open-session'
import { renderMessageStream } from '@/app/session/hooks/use-message-stream/test-harness'
import type { ClientSessionState } from '@/app/types'
import { createClientSessionState } from '@/lib/chat-runtime'
import { makeSessionInfo } from '@/test/session-info'

import { $inboxSidebarChoice, setInboxSidebar } from './chat-inbox'
import {
  $inboxOutcomes,
  $shownOutcomes,
  $untoldChats,
  forgetRowOutcome,
  lastMessageSeen,
  recallRowOutcome,
  rowOutcome,
  watchInboxOutcomes
} from './inbox-outcomes'
import {
  $selectedStoredSessionId,
  $sessions,
  $unreadFinishedSessionIds,
  markSessionRead,
  setSelectedStoredSessionId
} from './session'
import { noteUserSessionOpen } from './session-open-intent'
import {
  $workingSessionIds,
  clearAllSessionStates,
  dropTilesForProfile,
  migrateTilesForProfile,
  publishSessionState,
  reconcileBusyStatesOnReconnect,
  recordSessionEventScope
} from './session-states'
import { $unreadFinishedMarkers } from './session-unread'
import { hydrateSidebarSnapshot, saveSidebarSnapshot } from './sidebar-snapshot'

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
  /** The chat's counters as of that, which its list has too. */
  runtime_generation?: number
  runtime_revision?: number
  status: 'idle' | 'working'
  turn?: number
  turn_outcome?: 'completed' | 'failed' | 'interrupted'
}

const snapshot = (row: PolledTurn) =>
  rehydrateLiveSessionStatuses({ sessions: [{ id: 's1', session_key: 's1', ...row }] })

/** Its gateway tells of the last turn, when it had counted this many ends and edits of the chat. */
const told = (turn: number, runtime_revision: number, turn_outcome: PolledTurn['turn_outcome'] = 'completed') =>
  snapshot({ runtime_generation: turn, runtime_revision, status: 'idle', turn, turn_outcome })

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
  $unreadFinishedMarkers.set({})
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

  it('a retry clears it on an older gateway too, which gives its turns no number', () => {
    const unnumbered = undefined as unknown as number
    start(unnumbered)
    end(unnumbered, 'error')
    expect(label()).toBe('failed')
    start(unnumbered)
    expect(label()).toBeUndefined()

    // Nor does it come back where the end of that one was missed.
    reconcileBusyStatesOnReconnect()
    snapshot({ status: 'idle' })
    expect(label()).toBeUndefined()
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

  it('gives a messaging chat no label, as its reply went to its own app', () => {
    $sessions.set([chat('s1', { source: 'telegram' })])
    start(5)
    end(5)
    expect(label()).toBeUndefined()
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

  it('an outcome already read gains no label from the poll, though the list still has the chat as unread', () => {
    start(5)
    end(5)
    read()
    reload()
    $sessions.set([chat('s1', { unread: true })])
    snapshot({ status: 'idle', turn: 5, turn_outcome: 'completed' })
    expect(label()).toBeUndefined()
  })
})

describe('a turn that no window here saw run', () => {
  const tell = (turn_outcome: PolledTurn['turn_outcome']) => () => snapshot({ status: 'idle', turn: 9, turn_outcome })
  const list = (row: object) => () => $sessions.set([chat('s1', row)])
  // More messages than were seen here: the list alone does not say so (store/session-unread.ts).
  const count = () => $unreadFinishedSessionIds.set(['s1'])

  it.each([
    ['completed', 'finished'],
    ['failed', 'failed'],
    ['interrupted', undefined]
  ] as const)('%s leaves an unread chat as %s, whichever is known first and however that is known', (outcome, kind) => {
    for (const steps of [
      [tell(outcome), list({ unread: true })],
      [list({ unread: true }), tell(outcome)],
      [tell(outcome), count],
      [count, tell(outcome)]
    ]) {
      $inboxOutcomes.set({})
      $unreadFinishedSessionIds.set([])
      $sessions.set([chat('s1')])
      reload()
      steps.forEach(step => step())
      expect(label()).toBe(kind)
    }
  })

  it('has its label taken by reading like any other, and not given again by the next poll', () => {
    list({ unread: true })()
    tell('completed')()
    setSelectedStoredSessionId('s1')
    expect([label(), rowOutcome($shownOutcomes.get(), chat('s1'))]).toEqual([undefined, 'finished'])

    setSelectedStoredSessionId(null)
    tell('completed')()
    expect(label()).toBeUndefined()

    list({ unread: true })()
    snapshot({ status: 'idle', turn: 10, turn_outcome: 'failed' })
    expect(label()).toBe('failed')
  })

  it.each([
    ['one that has been read', { unread: false }, tell('completed')],
    ['a messaging one, whose reply went to its own app', { source: 'telegram', unread: true }, tell('completed')],
    ['one of whose turn nothing is said', { unread: true }, () => snapshot({ status: 'idle' })],
    ['one that runs', { unread: true }, () => snapshot({ status: 'working', turn: 9 })]
  ])('has no label in %s', (_chat, row, told) => {
    list(row)()
    told()
    expect(label()).toBeUndefined()
  })

  it('has none in a list saved at the last quit, which is no word of its gateway', () => {
    $sessions.set([])
    saveSidebarSnapshot('test', [chat('s1', { unread: true })])
    hydrateSidebarSnapshot('test')
    tell('completed')()
    expect([$sessions.get()[0]?.unread, label()]).toEqual([true, undefined])

    list({ unread: true })()
    expect(label()).toBe('finished')
  })

  it('is looked for in one go over the list, however many chats a change makes unread', () => {
    let looks = 0
    const rows = (message_count: number) =>
      Array.from({ length: 300 }, (_, at) =>
        Object.defineProperty(chat(`many-${at}`, { message_count }), 'unread', { get: () => void (looks += 1) })
      )
    tell('completed')()
    $sessions.set(rows(1))
    looks = 0
    $sessions.set(rows(2))
    expect($unreadFinishedSessionIds.get()).toHaveLength(300)
    expect(looks).toBeLessThanOrEqual(300)
  })
})

describe('a chat that is read in another app', () => {
  // The first counts turns as they start. The second counts their ends, and the edits of the chat: reading it is one.
  const list = (row: object) => $sessions.set([chat('s1', { runtime_generation: 5, runtime_revision: 9, ...row })])
  const shown = () => rowOutcome($shownOutcomes.get(), chat('s1'))
  const asksAbout = () => $untoldChats.get().map(row => row.id)

  it('loses its label as its list says so, whoever told of the turn', () => {
    list({ last_read_at: 100, unread: true })
    told(5, 9)
    expect(label()).toBe('finished')
    list({ last_read_at: 200, runtime_revision: 10, unread: false })
    expect(label()).toBeUndefined()

    start(6)
    end(6)
    // The list was read before that turn, and so was the chat.
    list({ last_read_at: 200, runtime_revision: 10, unread: false })
    expect(label()).toBe('finished')
    told(6, 11)
    list({ last_read_at: 300, runtime_generation: 6, runtime_revision: 12, unread: false })
    expect(label()).toBeUndefined()
  })

  it.each([
    ['its list', ['list', 'gateway']],
    ['its gateway', ['gateway', 'list']]
  ])(
    'keeps it where it was read while the turn ran, though word of that comes after the end: %s first',
    (_first, order) => {
      list({ last_read_at: 100, unread: false })
      start(6)
      end(6)
      const during = { last_read_at: 200, runtime_generation: 6, runtime_revision: 10, unread: false }
      const comes = { gateway: () => told(6, 11), list: () => list(during) }

      for (const word of order as (keyof typeof comes)[]) {
        comes[word]()
        expect(label()).toBe('finished')
      }

      list({ ...during, runtime_revision: 11, unread: true })
      expect(label()).toBe('finished')
    }
  )

  it('is asked about where its list alone cannot say whether it was read before or after the end', () => {
    list({ last_read_at: 100, unread: false })
    start(6)
    end(6)
    list({ last_read_at: 300, runtime_generation: 6, runtime_revision: 12, unread: false })
    expect([label(), asksAbout()]).toEqual(['finished', ['s1']])
    told(6, 12)
    expect([label(), asksAbout()]).toEqual([undefined, []])
  })

  it('has no label either where more messages were counted here than when it was last seen', () => {
    list({ last_active: 90, last_read_at: 100, unread: false })
    list({
      last_active: 250,
      last_read_at: 300,
      message_count: 3,
      runtime_generation: 6,
      runtime_revision: 12,
      unread: false
    })
    expect($unreadFinishedSessionIds.get()).toEqual(['s1'])
    told(6, 12)
    expect(label()).toBeUndefined()
  })

  it('keeps it on a gateway that does not say how far its lists have come, until it is read here', () => {
    const counts = { runtime_generation: 6, runtime_revision: undefined }
    list({ ...counts, last_read_at: 100, unread: false })
    start(6)
    end(6)
    snapshot({ status: 'idle', turn: 6, turn_outcome: 'completed' })
    list({ ...counts, last_read_at: 200, unread: false })
    expect([label(), asksAbout()]).toEqual(['finished', []])
    read()
    expect(label()).toBeUndefined()
  })

  it('keeps it where its gateway does not follow who reads it', () => {
    start(5)
    end(5)
    list({ last_read_at: null, unread: false })
    expect(label()).toBe('finished')
  })

  it('keeps the label of a turn that ended since', () => {
    list({ last_read_at: 100, unread: true })
    start(5)
    end(5)
    start(6)
    end(6, 'error')
    list({ last_read_at: 200, unread: false })
    expect(label()).toBe('failed')
  })

  it('keeps it while it is open here, until the reader goes on', () => {
    list({ last_read_at: 100, unread: true })
    vi.mocked(window.document.hasFocus).mockReturnValue(false)
    $selectedStoredSessionId.set('s1')
    start(5)
    end(5)
    told(5, 9)
    list({ last_read_at: 200, runtime_revision: 10, unread: false })
    expect([label(), shown()]).toEqual([undefined, 'finished'])

    $selectedStoredSessionId.set(null)
    expect(shown()).toBeUndefined()
  })
})

describe('Mark as unread', () => {
  const list = (row: object) => $sessions.set([chat('s1', { runtime_generation: 5, ...row })])
  const markElsewhere = () => list({ last_read_at: 0, runtime_revision: 10, unread: true })

  beforeEach(() => {
    start(5)
    end(5, 'error')
    read()
  })

  it('brings the label back that reading took, unless it could not be saved', () => {
    const undo = recallRowOutcome(chat('s1'))
    expect(label()).toBe('failed')
    undo()
    expect(label()).toBeUndefined()
  })

  it.each([
    ['in another app', () => {}],
    ['in another app, with this one closed', reload]
  ])('does so %s too', (_where, meanwhile) => {
    meanwhile()
    markElsewhere()
    expect(label()).toBe('failed')

    // It is read like any other.
    told(5, 10, 'failed')
    list({ last_read_at: 200, runtime_revision: 11, unread: false })
    expect(label()).toBeUndefined()
  })

  it('waits for the reader to leave the chat', () => {
    $selectedStoredSessionId.set('s1')
    markElsewhere()
    expect(label()).toBeUndefined()
    $selectedStoredSessionId.set(null)
    expect(label()).toBe('failed')
  })

  it.each([
    ['the user stopped its last turn', () => (start(6), end(6, 'interrupted'))],
    ['nobody told how its last turn ended', () => (start(6), reload())]
  ])('leaves a chat without a label where %s', (_why, happens) => {
    happens()
    recallRowOutcome(chat('s1'))
    markElsewhere()
    expect(label()).toBeUndefined()
  })

  it('does not bring the label of an older turn back, where its list has counted another since', () => {
    // What its gateway told before that is of the older one as well.
    told(5, 9, 'failed')
    const later = { runtime_generation: 6, runtime_revision: 9, unread: true }
    recallRowOutcome(chat('s1', later))
    $sessions.set([chat('s1', { ...later, last_read_at: 0 })])
    expect(label()).toBeUndefined()

    told(6, 11)
    expect(label()).toBe('finished')
  })
})

describe('a result is of one turn', () => {
  const list = (row: object) => $sessions.set([chat('s1', { runtime_generation: 5, runtime_revision: 9, ...row })])
  const labelInList = () => label($sessions.get()[0])

  beforeEach(() => {
    list({})
    start(5)
    end(5, 'error')
    expect(labelInList()).toBe('failed')
  })

  it('is not said of the next one, which only its list has counted yet', () => {
    list({ runtime_generation: 6, runtime_revision: 10, unread: true })
    expect(labelInList()).toBeUndefined()
    told(6, 11)
    expect(labelInList()).toBe('finished')
  })

  it('stands where the count went on without a turn, as another model counts too, once its gateway has said so', () => {
    list({ runtime_generation: 6, runtime_revision: 11, unread: true })
    snapshot({ runtime_generation: 6, runtime_revision: 11, status: 'idle', turn: 5, turn_outcome: 'failed' })
    expect(labelInList()).toBe('failed')
  })
})

describe('how many are kept', () => {
  const chats = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, at) => chat(`many-${from + at}`, { runtime_generation: 1, unread: true }))

  const finish = (rows: ReturnType<typeof chats>) => {
    $sessions.set(rows)
    rehydrateLiveSessionStatuses({
      sessions: rows.map(({ id }) => ({ id, session_key: id, status: 'idle', turn: 1, turn_outcome: 'completed' }))
    })
  }

  const labelled = (rows: ReturnType<typeof chats>) => rows.filter(row => label(row) === 'finished').length

  it('every listed chat has its label, however many there are', () => {
    finish(chats(0, 230))
    expect(labelled(chats(0, 230))).toBe(230)
  })

  it('of the chats that are not in the list any more, the oldest go first', () => {
    finish(chats(0, 150))
    finish(chats(150, 270))
    expect([labelled(chats(0, 70)), labelled(chats(70, 150)), labelled(chats(150, 270))]).toEqual([0, 80, 120])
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
    const key = 'hermes.desktop.inboxLastTurns.v1'
    localStorage.setItem(key, '{}')
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: '{}' }))
    expect(label()).toBeUndefined()
  })
})

describe('a Mark as read that could not be saved', () => {
  beforeEach(() => {
    $sessions.set([chat('s1'), chat('s2')])
    start(5)
    end(5, 'error')
  })

  it.each([
    ['another turn has ended', () => (start(6), end(6)), 'finished'],
    ['another turn runs', () => start(6), undefined],
    ['the chat was opened and left', () => read(), undefined],
    ['nothing else has happened to it', () => read('s2'), 'failed']
  ])('puts the label back unless something newer happened: %s', (_since, happens, kind) => {
    const restore = forgetRowOutcome(chat('s1'))
    expect(label()).toBeUndefined()

    happens()
    restore()
    expect(label()).toBe(kind)
  })

  it('leaves the open chat as it is: that one was read', () => {
    vi.mocked(window.document.hasFocus).mockReturnValue(false)
    setSelectedStoredSessionId('s1')
    vi.mocked(window.document.hasFocus).mockReturnValue(true)
    const restore = forgetRowOutcome(chat('s1'))
    expect(label()).toBeUndefined()
    restore()
    expect(label()).toBeUndefined()
  })
})

describe('the chat on screen', () => {
  /** What the row says in this window, where `label` is what every window reads. */
  const shown = (row = chat('s1')) => rowOutcome($shownOutcomes.get(), row)
  const markRead = () => markSessionRead('s1')

  /** Another window's word on a chat: what it keeps is all this one hears of it. */
  const elsewhere = (outcomes: object) => {
    const key = 'hermes.desktop.inboxLastTurns.v1'
    localStorage.setItem(key, JSON.stringify(outcomes))
    window.dispatchEvent(new StorageEvent('storage', { key }))
  }

  /** The turn has failed in the chat on screen while nobody was looking at the window. */
  function failUnseen() {
    vi.mocked(window.document.hasFocus).mockReturnValue(false)
    setSelectedStoredSessionId('s1')
    start(5)
    end(5, 'error')
    vi.mocked(window.document.hasFocus).mockReturnValue(true)
  }

  beforeEach(() => $sessions.set([chat('s1'), chat('s2')]))

  it.each([
    ['another chat', 's2'],
    ['a new chat', null]
  ])('is read at once, and keeps its label here until the reader goes on to %s', (_where, next) => {
    start(5)
    end(5, 'error')
    setSelectedStoredSessionId('s1')
    expect([label(), shown()]).toEqual([undefined, 'failed'])

    setSelectedStoredSessionId(next)
    expect(shown()).toBeUndefined()

    // Opened again it is a chat like any other.
    setSelectedStoredSessionId('s1')
    expect(shown()).toBeUndefined()
  })

  it('keeps it from the click that opens it, before the chat has come on screen', () => {
    setSelectedStoredSessionId('s2')
    start(5)
    end(5)
    expect($unreadFinishedSessionIds.get()).toEqual(['s1'])

    openSession('s1', () => {}, 'sidebar')
    expect($selectedStoredSessionId.get()).toBe('s2')
    expect([label(), shown()]).toEqual([undefined, 'finished'])

    setSelectedStoredSessionId('s1')
    expect(shown()).toBe('finished')
    openSession('s1', () => {}, 'sidebar')
    expect(shown()).toBe('finished')
    setSelectedStoredSessionId('s2')
    expect(shown()).toBeUndefined()
  })

  it('keeps it when it is marked read, where any other chat loses it at once and for good', async () => {
    failUnseen()
    forgetRowOutcome(chat('s1'))
    expect([label(), shown()]).toEqual([undefined, 'failed'])

    setSelectedStoredSessionId('s2')
    start(6)
    end(6)
    markRead()
    expect([label(), shown()]).toEqual([undefined, undefined])

    // What the user opens or starts next has nothing to do with it.
    await Promise.resolve()
    noteUserSessionOpen()
    expect(shown()).toBeUndefined()
  })

  it('keeps it when another window reads the chat, which goes to its place in a window where it is not open', () => {
    failUnseen()
    const [[key, record]] = Object.entries($inboxOutcomes.get())
    elsewhere({ [key]: { ...record, read: true } })
    expect([label(), shown()]).toEqual([undefined, 'failed'])

    setSelectedStoredSessionId('s2')
    start(6)
    end(6)
    expect(shown()).toBe('finished')
    elsewhere({})
    expect(shown()).toBeUndefined()
  })

  it('loses it as another turn starts, and has the word of that one alone when it ends', () => {
    start(5)
    end(5, 'error')
    setSelectedStoredSessionId('s1')
    start(6)
    expect(shown()).toBeUndefined()
    end(6)
    expect(shown()).toBeUndefined()

    vi.mocked(window.document.hasFocus).mockReturnValue(false)
    start(7)
    end(7)
    expect(shown()).toBe('finished')
  })

  it('loses it to a turn that only the backend tells of', () => {
    start(5)
    end(5, 'error')
    setSelectedStoredSessionId('s1')
    expect(shown()).toBe('failed')

    snapshot({ status: 'idle', turn: 6, turn_outcome: 'completed' })
    expect(shown()).toBeUndefined()
  })

  it('is read though another window, which nobody looks at, notes the end of its turn after this one', () => {
    setSelectedStoredSessionId('s1')
    start(5)
    end(5)
    const [[key, record]] = Object.entries($inboxOutcomes.get())
    elsewhere({ [key]: { ...record, at: record.at + 1, read: false } })
    setSelectedStoredSessionId('s2')
    expect([label(), shown()]).toEqual([undefined, undefined])
  })

  it('loses it to a newer turn that only another window has heard of', () => {
    start(5)
    end(5, 'error')
    setSelectedStoredSessionId('s1')
    const [[key, record]] = Object.entries($inboxOutcomes.get())
    elsewhere({ [key]: { at: record.at + 1, session: record.session, turn: 6 } })
    expect(shown()).toBeUndefined()
  })

  it('keeps it where its list counts on without a turn, as it can by opening the chat', () => {
    start(5)
    end(5, 'error')
    setSelectedStoredSessionId('s1')
    expect(shown(chat('s1', { runtime_generation: 6 }))).toBe('failed')
  })

  it('is a chat like any other after a reload: it was read', () => {
    start(5)
    end(5)
    setSelectedStoredSessionId('s1')
    expect(shown()).toBe('finished')

    reload()
    expect($selectedStoredSessionId.get()).toBe('s1')
    expect(shown()).toBeUndefined()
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

  // Two agents, each with a chat of the same id.
  const here = (extra = {}) => chat('copied', { connection_id: 'local', ...extra })
  const there = (extra = {}) => chat('copied', { connection_id: 'studio', ...extra })
  const labels = () => [label(here()), label(there())]
  const FAILED = { status: 'idle', turn: 5, turn_outcome: 'failed' } as const

  const tells = (connectionId: string, row: PolledTurn) =>
    rehydrateLiveSessionStatuses(
      { sessions: [{ id: 'copied', session_key: 'copied', ...row }] },
      Date.now(),
      'default',
      undefined,
      connectionId
    )

  const hears = (connectionId: string) =>
    recordSessionEventScope({ connectionId, profile: 'default', session_id: 'copied' })

  it('belongs to the agent that was asked, where no event has told of the turn', () => {
    $sessions.set([here(), there()])
    tells('studio', { status: 'working', turn: 5 })
    tells('studio', FAILED)
    expect(labels()).toEqual([undefined, 'failed'])
  })

  it('belongs to the agent whose gateway told of the turn, whichever one a later event of that id is from', () => {
    $sessions.set([here(), there()])
    tells('local', FAILED)
    hears('studio')
    $sessions.set([here({ unread: true }), there()])
    expect(labels()).toEqual(['failed', undefined])
  })

  it('is not given or taken by what becomes of another agent’s chat with the same id', () => {
    // Messages are counted by the bare id: these are of the other chat.
    $sessions.set([here(), there()])
    tells('studio', FAILED)
    $sessions.set([here({ message_count: 2 }), there()])
    expect($unreadFinishedSessionIds.get()).toEqual(['copied'])
    expect(labels()).toEqual([undefined, undefined])

    $sessions.set([here({ message_count: 2 }), there({ unread: true })])
    expect(labels()).toEqual([undefined, 'failed'])
    $unreadFinishedSessionIds.set([])
    expect(labels()).toEqual([undefined, 'failed'])
  })

  it.each([
    ['its gateway’s list', () => tells('studio', { status: 'working', turn: 6 })],
    ['an event', () => (hears('studio'), emit('message.start', 6, {}, 'copied'))]
  ])('nor by a turn of that one, told by %s', (_who, runs) => {
    $sessions.set([here({ unread: true }), there()])
    tells('local', FAILED)
    expect(labels()).toEqual(['failed', undefined])
    runs()
    expect($workingSessionIds.get()).toEqual(['copied'])
    expect(labels()).toEqual(['failed', undefined])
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

describe('the last message of a chat that was seen here', () => {
  const listed = chat('s1', { last_message_id: 40, runtime_generation: 4, runtime_revision: 7 })
  const hear = (row_ids?: number[]) => {
    start(5)
    emit('message.complete', 5, {
      ...(row_ids ? { persisted_turn: { complete: true, row_ids } } : {}),
      status: 'complete',
      text: 'Done'
    })
  }

  beforeEach(() => $sessions.set([listed]))

  it('is the one its row tells of, or the last of a turn heard to end since that row was read', () => {
    expect(lastMessageSeen(listed)).toBe(40)

    hear([41, 43, 42])
    expect(lastMessageSeen(listed)).toBe(43)
  })

  it('is what its row tells of once that was read again, also where the chat was put back meanwhile', () => {
    hear([41, 42])

    expect(lastMessageSeen({ ...listed, last_message_id: 50, runtime_revision: 10 })).toBe(50)
    expect(lastMessageSeen({ ...listed, last_message_id: 12, runtime_revision: 2 })).toBe(12)
  })

  it('is still the one its row tells of where the end of the turn names none', () => {
    hear()
    expect(lastMessageSeen(listed)).toBe(40)
  })

  it('is none for a chat whose row tells of none', () => {
    expect(lastMessageSeen(chat('s2'))).toBe(0)
  })
})

it('with the Inbox off nothing is recorded', () => {
  setInboxSidebar(false)
  start(5)
  end(5)
  expect($inboxOutcomes.get()).toEqual({})
})
