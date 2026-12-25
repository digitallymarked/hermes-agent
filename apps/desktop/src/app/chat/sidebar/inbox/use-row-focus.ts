import { type FocusEvent, useLayoutEffect, useRef } from 'react'

import { isKeyboardFocusVisible } from '@/components/ui/tooltip'

import { rowButton } from './inbox-selection'

const rowKeyOf = (element: Element | null) =>
  element?.closest<HTMLElement>('[data-session-key]')?.dataset.sessionKey ?? null

/** Each section is a list of its own, so a chat that moves to another is mounted anew there. The focus that the
 *  keyboard put on it goes along; one that a pointer left on it is let go. */
export function useRowFocus() {
  const held = useRef<null | string>(null)

  // React tells of no focus that a row loses or hands on as it goes.
  useLayoutEffect(() => {
    if (held.current !== null && document.activeElement === document.body) {
      rowButton(held.current)?.focus({ preventScroll: true })
    } else if (held.current !== null) {
      held.current = rowKeyOf(document.activeElement)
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
      held.current = isKeyboardFocusVisible(target) ? rowKeyOf(target) : null
    }
  }
}
