import { type MouseEvent, useEffectEvent, useLayoutEffect, useRef } from 'react'

import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { Tip } from '@/components/ui/tooltip'
import { Check } from '@/lib/icons'

import { usePortalSettleCopy } from '../portal/portal-settle-copy'

import { useInboxCopy } from './inbox-copy'
import type { PickKind } from './inbox-selection'

/** Longer than a double click takes: until then a click is still meant for the strip that has left. */
const STRIP_CLICK_MS = 500

/** For what stood under the strip and comes back under the pointer that used it: keeps from it the second
 *  click of a double click, and one made just after the strip left. Clicks from the keyboard (`detail` 0) pass. */
export function useStripClicks(selecting: boolean) {
  const leftAt = useRef(-Infinity)

  useLayoutEffect(() => {
    if (!selecting) {
      return
    }

    return () => {
      leftAt.current = Date.now()
    }
  }, [selecting])

  return (event: MouseEvent) => {
    if (event.detail > 1 || (event.detail > 0 && Date.now() - leftAt.current < STRIP_CLICK_MS)) {
      event.stopPropagation()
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
  const settleCopy = usePortalSettleCopy()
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
