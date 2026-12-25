import { type MouseEvent, type PointerEvent, useEffectEvent, useLayoutEffect, useRef } from 'react'

import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { Tip } from '@/components/ui/tooltip'
import { Check } from '@/lib/icons'

import { useInboxCopy } from './inbox-copy'
import type { PickKind } from './inbox-selection'
import { useSettleCopy } from './settle-copy'

/** Longer than a double click takes: until then a click is still meant for the strip that has left. */
const STRIP_CLICK_MS = 500

/** For the strip's place, where New chat or the search field comes back under the pointer that used the strip: keeps
 *  from them the second click of a double click, and one whose press began on the strip or just after it left,
 *  however late it is let go. Clicks from the keyboard (`detail` 0) pass. */
export function useStripClicks(selecting: boolean) {
  const leftAt = useRef(-Infinity)
  const pressedAt = useRef<null | number>(null)
  const isStray = (pressed: number) => !selecting && pressed - leftAt.current < STRIP_CLICK_MS

  useLayoutEffect(() => {
    if (!selecting) {
      return
    }

    return () => {
      leftAt.current = Date.now()
    }
  }, [selecting])

  return {
    onClickCapture: (event: MouseEvent) => {
      const stray = event.detail > 1 ? !selecting : event.detail > 0 && isStray(pressedAt.current ?? Date.now())
      pressedAt.current = null

      if (stray) {
        event.stopPropagation()
      }
    },
    // The press itself opens a menu: the Filters one, whose button slim and rows have in the search field.
    onPointerDownCapture: (event: PointerEvent) => {
      pressedAt.current = Date.now()

      if (isStray(pressedAt.current)) {
        event.stopPropagation()
      }
    }
  }
}

/** The words give way in a narrow sidebar, never the number, wherever the language puts it: ones before it are
 *  cut on their own. */
function PickedCount({ count, label }: { count: number; label: string }) {
  const at = Math.max(0, label.indexOf(`${count}`))

  return (
    <span aria-hidden className="portal-inbox-selection-count">
      {at > 0 && <span>{label.slice(0, at)}</span>}
      <span>{label.slice(at)}</span>
    </span>
  )
}

interface InboxSelectionBarProps {
  /** The action is under way. */
  busy: boolean
  count: number
  /** What the picked chats are, which decides the verb. */
  kind: null | PickKind
  onAct: () => void
  onClear: () => void
  /** The strip is leaving with the focus in it. */
  onFocusLost: () => void
}

/** The picked chats' strip: how many they are and the one thing that can be done with them. It is there only
 *  while some are picked; the count is spoken from a region that is always there, so the first is announced too. */
export function InboxSelectionBar(props: InboxSelectionBarProps) {
  const { count } = props
  const copy = useInboxCopy()
  const label = count > 0 ? copy.selected(count) : ''

  return (
    <>
      <span aria-live="polite" className="sr-only" data-slot="inbox-selection-status" role="status">
        {label}
      </span>
      {count > 0 && <SelectionStrip {...props} label={label} />}
    </>
  )
}

function SelectionStrip({
  busy,
  count,
  kind,
  label,
  onAct,
  onClear,
  onFocusLost
}: InboxSelectionBarProps & { label: string }) {
  const copy = useInboxCopy()
  const settleCopy = useSettleCopy()
  const ref = useRef<HTMLDivElement>(null)
  const loseFocus = useEffectEvent(onFocusLost)

  // It can leave on its own, when the last picked chat starts running or goes.
  useLayoutEffect(() => {
    const strip = ref.current

    return () => {
      if (strip?.contains(document.activeElement)) {
        loseFocus()
      }
    }
  }, [])

  return (
    <div
      aria-busy={busy || undefined}
      aria-label={label}
      className="portal-inbox-selection"
      data-slot="inbox-selection"
      ref={ref}
      role="toolbar"
    >
      <PickedCount count={count} label={label} />
      <Button
        className="portal-inbox-selection-verb"
        disabled={busy}
        onClick={event => event.detail < 2 && onAct()}
        size="xs"
        variant="ghost"
      >
        {kind === 'settled' ? <Codicon aria-hidden name="discard" size="0.875rem" /> : <Check aria-hidden />}
        {kind === 'settled' ? settleCopy.reopen : settleCopy.settle}
      </Button>
      <Tip label={copy.clearSelection}>
        <Button
          aria-label={copy.clearSelection}
          className="portal-project-action-btn"
          onClick={onClear}
          size="icon-compact"
          variant="ghost"
        >
          <Codicon aria-hidden name="close" size="0.875rem" />
        </Button>
      </Tip>
    </div>
  )
}
