import { beforeEach, describe, expect, it } from 'vitest'

import {
  $inboxSelection,
  clearInboxSelection,
  type ListedChat,
  pickByClick,
  pickKind,
  setInboxSelectable,
  startInboxPicking
} from './inbox-selection'

const chat = {
  ambiguous: false,
  dot: 'idle',
  pinned: false,
  provisional: false,
  settled: false,
  settles: true
} as const

describe('pickKind', () => {
  it('an open chat is picked to settle, a settled one to reopen', () => {
    expect(pickKind(chat)).toBe('open')
    expect(pickKind({ ...chat, dot: 'unread' })).toBe('open')
    expect(pickKind({ ...chat, settled: true })).toBe('settled')
  })

  it.each([
    ['a chat not sent yet', { provisional: true }],
    ['one id under two owners', { ambiguous: true }],
    ['a gateway that cannot settle', { settles: false }],
    ['a pin', { pinned: true }],
    ['a running turn', { dot: 'working' }],
    ['a quiet turn', { dot: 'stalled' }],
    ['work in the background', { dot: 'background' }],
    ['subagents at work', { dot: 'delegating' }],
    ['a question for the user', { dot: 'needs-input' }]
  ] as const)('%s keeps a chat from being picked', (_why, change) => {
    expect(pickKind({ ...chat, ...change })).toBeNull()
  })

  it('a settled chat is picked to reopen whatever its pin says, unless nothing can act on it', () => {
    expect(pickKind({ ...chat, pinned: true, settled: true })).toBe('settled')
    expect(pickKind({ ...chat, settled: true, settles: false })).toBeNull()
    expect(pickKind({ ...chat, ambiguous: true, settled: true })).toBeNull()
  })
})

const PLAIN = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }
const CMD = { ...PLAIN, metaKey: true }
const SHIFT = { ...PLAIN, shiftKey: true }

/** The screen: open chats around one that runs (`busy`), then the Settled shelf. */
const screen: ListedChat[] = [
  { key: 'a', kind: 'open' },
  { key: 'b', kind: 'open' },
  { key: 'busy', kind: null },
  { key: 'c', kind: 'open' },
  { key: 'x', kind: 'settled' },
  { key: 'y', kind: 'settled' },
  { key: 'z', kind: 'settled' }
]

const click = (key: string, event = CMD, picks = true) =>
  pickByClick(event, { ...screen.find(listed => listed.key === key)!, picks })
const picked = () => [...$inboxSelection.get().keys].sort()

describe('picking', () => {
  beforeEach(() => {
    clearInboxSelection()
    setInboxSelectable(screen)
  })

  it('a pick on the other side of Settled drops the picks before it, by click, range or menu', () => {
    click('a')
    click('c')
    click('y')
    expect(picked()).toEqual(['y'])
    expect($inboxSelection.get().kind).toBe('settled')

    // A range starts over there with that one chat; it does not reach back across.
    click('c', SHIFT)
    expect(picked()).toEqual(['c'])
    expect($inboxSelection.get().kind).toBe('open')

    startInboxPicking({ key: 'x', kind: 'settled' })
    expect(picked()).toEqual(['x'])
  })

  it('a range takes the chats of its own side, steps over the rest, and may end on one that cannot be picked', () => {
    click('a')
    click('busy', SHIFT)
    expect(picked()).toEqual(['a', 'b'])

    click('c', SHIFT)
    expect(picked()).toEqual(['a', 'b', 'c'])
  })

  it.each([
    ['Alt+Shift', { ...SHIFT, altKey: true }],
    ['Cmd+Shift', { ...SHIFT, metaKey: true }],
    ['Ctrl+Shift', { ...SHIFT, ctrlKey: true }]
  ])('%s stays the row’s own click and leaves the picks alone', (_keys, event) => {
    startInboxPicking({ key: 'a', kind: 'open' })
    expect(click('b', event)).toBe(false)
    expect(picked()).toEqual(['a'])
  })

  it('a range goes on from the last chat picked or let go, whichever way it runs', () => {
    click('z')
    click('x')
    click('x')
    click('y', SHIFT)
    expect(picked()).toEqual(['x', 'y', 'z'])
  })

  it('Shift with nothing picked picks that chat alone, and nothing where it cannot be picked', () => {
    expect(click('busy', SHIFT)).toBe(true)
    expect(picked()).toEqual([])

    expect(click('b', SHIFT)).toBe(true)
    expect(picked()).toEqual(['b'])
  })

  it('a click meant to pick does nothing on a chat that cannot be picked, and is not passed on', () => {
    expect(click('busy', CMD)).toBe(true)
    expect(picked()).toEqual([])

    startInboxPicking({ key: 'a', kind: 'open' })
    expect(click('busy', PLAIN)).toBe(true)
    expect(picked()).toEqual(['a'])
  })

  it('letting go of the last chat ends picking by plain click with it', () => {
    startInboxPicking({ key: 'a', kind: 'open' })
    expect(click('b', PLAIN)).toBe(true)
    expect(click('a', PLAIN)).toBe(true)
    expect(click('b', PLAIN)).toBe(true)
    expect(picked()).toEqual([])

    // The next plain click is the row's again.
    expect(click('b', PLAIN)).toBe(false)
    expect(picked()).toEqual([])
  })

  it('picking goes on by plain click when it moves to the other side', () => {
    startInboxPicking({ key: 'a', kind: 'open' })
    expect(click('x', PLAIN)).toBe(true)
    expect(click('y', PLAIN)).toBe(true)
    expect(picked()).toEqual(['x', 'y'])
  })

  it('a chat that is never picked keeps its own clicks, and a plain one lets the selection go as it opens', () => {
    click('a')
    expect(click('b', CMD, false)).toBe(false)
    expect(click('b', SHIFT, false)).toBe(false)
    expect(picked()).toEqual(['a'])

    startInboxPicking({ key: 'a', kind: 'open' })
    expect(click('b', PLAIN, false)).toBe(false)
    expect(picked()).toEqual([])
  })

  it('lets go of a chat that left the screen, started running, was pinned, or was settled elsewhere', () => {
    click('a')
    click('c', SHIFT)
    expect(picked()).toEqual(['a', 'b', 'c'])

    setInboxSelectable([
      { key: 'b', kind: null },
      { key: 'c', kind: 'open' },
      { key: 'a', kind: 'settled' }
    ])
    expect(picked()).toEqual(['c'])

    setInboxSelectable(screen.filter(listed => listed.key !== 'c'))
    expect($inboxSelection.get()).toEqual({ anchor: null, keys: new Set(), kind: null, picking: false })
  })

  it('keeps its picks when the same chats come in another order', () => {
    click('a')
    click('c')
    setInboxSelectable(screen.toReversed())
    expect(picked()).toEqual(['a', 'c'])

    // The range follows the screen, not the order the chats had when picking began.
    click('b', SHIFT)
    expect(picked()).toEqual(['a', 'b', 'c'])
  })
})
