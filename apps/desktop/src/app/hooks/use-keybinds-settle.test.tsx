// The Inbox's settle shortcuts: registered and rebindable like any other, unbound until the user picks a
// chord, and the Inbox's alone: they do nothing with it off, in a text field or mid-composition.
import { act, cleanup, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { InboxShortcut } from '../chat/sidebar/inbox/inbox-selection'

vi.mock('@/themes/context', () => ({
  useTheme: () => ({ resolvedMode: 'light', setMode: vi.fn() })
}))

beforeEach(() => {
  vi.resetModules()
  localStorage.clear()
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  window.document.body.replaceChildren()
})

/** The hook with both shortcuts bound, and an Inbox standing in that takes whatever reaches it. */
async function mountKeybinds({ inbox = true } = {}) {
  const { useKeybinds } = await import('./use-keybinds')
  const { setBinding } = await import('@/store/keybinds')
  const { setInboxSidebar } = await import('@/store/chat-inbox')
  const { setPortalPreferred } = await import('@/store/shell-variant')
  const { claimInboxShortcuts } = await import('../chat/sidebar/inbox/inbox-selection')
  const ran = vi.fn<(shortcut: InboxShortcut) => boolean>(() => true)

  setPortalPreferred(true)
  setInboxSidebar(inbox)
  claimInboxShortcuts(ran)
  setBinding('session.settle', ['mod+e'])
  setBinding('session.undoSettle', ['mod+shift+e'])

  renderHook(
    () =>
      useKeybinds({
        archiveSelectedSession: vi.fn(),
        openNewSessionTab: vi.fn(),
        requestGateway: vi.fn(),
        startFreshSession: vi.fn(),
        toggleCommandCenter: vi.fn(),
        toggleSelectedPin: vi.fn()
      }),
    { wrapper: ({ children }: { children: ReactNode }) => <MemoryRouter>{children}</MemoryRouter> }
  )

  const press = (target: EventTarget, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      code: 'KeyE',
      ctrlKey: true,
      key: 'e',
      ...init
    })

    act(() => {
      target.dispatchEvent(event)
    })

    return event
  }

  return { press, ran }
}

it('ships both shortcuts in the registry, unbound, with a label in every bundled language', async () => {
  const { defaultBindings, keybindAction } = await import('@/lib/keybinds/actions')
  const { TRANSLATIONS } = await import('@/i18n/catalog')

  for (const id of ['session.settle', 'session.undoSettle']) {
    expect(keybindAction(id)).toMatchObject({ category: 'session', editableTargetPolicy: 'never' })
    expect(defaultBindings()[id]).toEqual([])

    const english = TRANSLATIONS.en.keybinds.actions[id]
    const labels = Object.entries(TRANSLATIONS).map(([locale, messages]) => [locale, messages.keybinds.actions[id]])
    expect(labels.filter(([, label]) => !label)).toEqual([])
    // A language left on the English label is a missing translation.
    expect(labels.filter(([locale, label]) => locale !== 'en' && label === english)).toEqual([])
  }
})

it('a chord the user gives them reaches the Inbox', async () => {
  const { press, ran } = await mountKeybinds()

  expect(press(window.document.body).defaultPrevented).toBe(true)
  expect(ran).toHaveBeenLastCalledWith('settle')

  expect(press(window.document.body, { key: 'E', shiftKey: true }).defaultPrevented).toBe(true)
  expect(ran).toHaveBeenLastCalledWith('undoSettle')
  expect(ran).toHaveBeenCalledTimes(2)
})

it('leaves the chord alone in a text field and during an IME composition', async () => {
  const { press, ran } = await mountKeybinds()
  const input = window.document.createElement('textarea')
  window.document.body.append(input)
  input.focus()

  expect(press(input).defaultPrevented).toBe(false)
  expect(press(window.document.body, { isComposing: true }).defaultPrevented).toBe(false)
  expect(ran).not.toHaveBeenCalled()
})

it('hands the chord on when the Inbox has nothing to act on', async () => {
  const { press, ran } = await mountKeybinds()
  ran.mockReturnValue(false)

  expect(press(window.document.body).defaultPrevented).toBe(false)
  expect(ran).toHaveBeenCalledTimes(1)
})

it('does nothing with the Inbox off, and is not offered in the shortcuts panel', async () => {
  const { press, ran } = await mountKeybinds({ inbox: false })
  const { allKeybindActions } = await import('@/lib/keybinds/actions')

  expect(press(window.document.body).defaultPrevented).toBe(false)
  expect(ran).not.toHaveBeenCalled()
  expect(allKeybindActions().filter(action => action.id.endsWith('ettle'))).toEqual([])

  const { setInboxSidebar } = await import('@/store/chat-inbox')
  act(() => setInboxSidebar(true))
  expect(allKeybindActions().filter(action => action.id.endsWith('ettle'))).toHaveLength(2)
})
