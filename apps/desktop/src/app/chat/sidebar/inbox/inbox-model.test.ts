import { describe, expect, it } from 'vitest'

import type { InboxOutcomeKind } from '@/store/inbox-outcomes'
import type { SessionDotState } from '@/store/session-dot-state'
import { makeSessionInfo } from '@/test/session-info'

import { sessionOwnerKey } from '../simplified-session-identity'

import { arrangeInbox as arrange, trackTurns } from './inbox-model'

const chat = (id: string, last_active: number) => makeSessionInfo({ id, last_active, started_at: 1, title: id })
const ids = (rows: { id: string }[]) => rows.map(row => row.id)

const arrangeInbox = (chats: Omit<Parameters<typeof arrange>[0], 'archived' | 'listed' | 'outcomes'>, extra = {}) =>
  arrange({ archived: false, listed: () => true, outcomes: {}, ...chats, ...extra })

/** How the last turns of these chats ended, none of them read yet. */
const ended = (kinds: Record<string, InboxOutcomeKind>) =>
  Object.fromEntries(
    Object.entries(kinds).map(([id, kind]) => [sessionOwnerKey(chat(id, 0)), { at: 1, kind, session: `rt-${id}` }])
  )

describe('arrangeInbox', () => {
  const rows = [chat('new', 40), chat('asks', 30), chat('runs', 20), chat('old', 10)]
  const dots: Record<string, SessionDotState> = { asks: 'needs-input', new: 'unread', runs: 'working' }

  it('puts chats that need the user first, docks running ones, and leaves the rest in order', () => {
    const inbox = arrangeInbox({ dots, pinned: [], rows, turns: new Map([['runs', 5]]) })

    expect(ids(inbox.needsYou)).toEqual(['asks'])
    expect(ids(inbox.working)).toEqual(['runs'])
    expect(ids(inbox.rest)).toEqual(['new', 'old'])
  })

  it('keeps a pinned chat in Pinned, once and in pin order, even while it runs or needs the user', () => {
    const pinned = [chat('runs', 20), chat('old', 10), chat('asks', 30)]
    const inbox = arrangeInbox({ dots, pinned, rows, turns: new Map([['runs', 5]]) })

    expect(ids(inbox.pinned)).toEqual(['runs', 'old', 'asks'])
    expect(inbox.needsYou).toEqual([])
    expect(inbox.working).toEqual([])
    expect(ids(inbox.rest)).toEqual(['new'])
  })

  it('sets apart the chats that ended and are unread, in list order, unless they are pinned, ask, or run on', () => {
    const chats = [...rows, chat('older', 5), chat('oldest', 2)]
    const outcomes = ended({ asks: 'finished', new: 'failed', old: 'finished', older: 'finished', runs: 'finished' })
    const turns = new Map([['runs', 5]])
    const inbox = arrangeInbox({ dots, pinned: [chat('older', 5)], rows: chats, turns }, { outcomes })

    expect(ids(inbox.finished)).toEqual(['new', 'old'])
    expect(ids(inbox.pinned)).toEqual(['older'])
    expect(ids(inbox.needsYou)).toEqual(['asks'])
    expect(ids(inbox.working)).toEqual(['runs'])
    expect(ids(inbox.rest)).toEqual(['oldest'])

    // The Archived view is one list, whatever became of its chats.
    const archived = arrangeInbox({ dots: {}, pinned: [], rows: chats, turns: new Map() }, { archived: true, outcomes })
    expect(archived.finished).toEqual([])
    expect(ids(archived.rest)).toEqual(ids(chats))
  })

  it('takes a chat out of Finished as its next turn begins, but not for work that goes on behind a reply', () => {
    const chats = [chat('again', 2), chat('behind', 1)]
    const inbox = arrangeInbox(
      { dots: { again: 'working', behind: 'background' }, pinned: [], rows: chats, turns: new Map() },
      { outcomes: ended({ again: 'failed', behind: 'finished' }) }
    )

    expect([ids(inbox.finished), ids(inbox.rest)]).toEqual([['behind'], ['again']])
  })

  it('a chat the list leaves out is in neither Finished nor Threads, and is still there once it asks or runs', () => {
    const listed = () => false
    const outcomes = ended({ new: 'finished' })
    const inbox = arrangeInbox({ dots, pinned: [], rows, turns: new Map([['runs', 5]]) }, { listed, outcomes })

    expect([inbox.finished, inbox.rest]).toEqual([[], []])
    expect([ids(inbox.needsYou), ids(inbox.working)]).toEqual([['asks'], ['runs']])
  })

  it('orders Working by when each turn started, whatever the activity since', () => {
    const running: Record<string, SessionDotState> = { new: 'working', old: 'background', runs: 'stalled' }
    const turns = new Map([
      ['new', 3],
      ['old', 1],
      ['runs', 2]
    ])

    expect(ids(arrangeInbox({ dots: running, pinned: [], rows, turns }).working)).toEqual(['old', 'runs', 'new'])
  })

  it('keeps a turn that only just started in its place', () => {
    const inbox = arrangeInbox({ dots, pinned: [], rows, turns: new Map() })

    expect(inbox.working).toEqual([])
    expect(ids(inbox.rest)).toEqual(['new', 'runs', 'old'])
  })
})

describe('trackTurns', () => {
  const working = { a: 'working' } as const

  it('docks a turn once it has run for a while, and at once when it was already running on load', () => {
    const first = trackTurns(null, working, {}, 1_000)
    expect(first.docked.has('a')).toBe(true)

    const started = trackTurns(trackTurns(null, {}, {}, 1_000), working, {}, 2_000)
    expect(started.docked.has('a')).toBe(false)
    expect(started.nextCheckAt).toBeGreaterThan(2_000)
    expect(trackTurns(started, working, {}, started.nextCheckAt!).docked.has('a')).toBe(true)
  })

  it('keeps the first known start for the whole turn and forgets it when the turn ends', () => {
    const first = trackTurns(null, working, { a: 500 }, 1_000)
    const later = trackTurns(first, { a: 'delegating' }, { a: 900 }, 3_000)
    expect(later.docked.get('a')).toBe(500)

    const ended = trackTurns(later, { a: 'unread' }, {}, 4_000)
    expect(ended.docked.size).toBe(0)
  })
})
