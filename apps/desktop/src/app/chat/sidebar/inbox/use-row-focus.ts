import { type FocusEvent, useLayoutEffect, useRef } from 'react'

import { isKeyboardFocusVisible } from '@/components/ui/tooltip'

import { rowButton } from './inbox-selection'

/** The chat whose row an element is in, and whether that is in Settled. */
function chatOf(element: Element | null | undefined) {
  const key = element?.closest<HTMLElement>('[data-session-key]')?.dataset.sessionKey

  return key ? { key, settled: Boolean(element?.closest('[data-slot="settled-shelf"]')) } : null
}

/** Each section is a list of its own, so a chat that moves to another is mounted anew there. The focus that the
 *  keyboard put on it goes along, save to and from Settled: whoever settles a chat goes on from the place that it had
 *  (`focusNear`). One that a pointer left on it is let go. */
export function useRowFocus() {
  const held = useRef<ReturnType<typeof chatOf>>(null)

  // React tells of no focus that a row loses or hands on as it goes.
  useLayoutEffect(() => {
    if (!held.current) {
      return
    }

    if (document.activeElement !== document.body) {
      held.current = chatOf(document.activeElement)

      return
    }

    const button = rowButton(held.current.key)

    if (chatOf(button)?.settled === held.current.settled) {
      button?.focus({ preventScroll: true })
    }
  })

  return {
    onBlur: ({ target }: FocusEvent<HTMLElement>) => {
      // Still there where only the window has lost it.
      if (document.activeElement !== target) {
        held.current = null
      }
    },
    onFocus: ({ target }: FocusEvent<HTMLElement>) => {
      held.current = isKeyboardFocusVisible(target) ? chatOf(target) : null
    }
  }
}
