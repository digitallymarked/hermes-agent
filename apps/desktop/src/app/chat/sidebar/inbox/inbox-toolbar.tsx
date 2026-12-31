import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { Tip } from '@/components/ui/tooltip'

import { useInboxCopy } from './inbox-copy'
import type { PickKind } from './use-inbox-selection'

interface InboxToolbarProps {
  busy: boolean
  count: number
  kind: null | PickKind
  onAct: () => void
  onClear: () => void
}

/** While chats are picked, how many they are and the one thing to do with them. It stands under the list: over it, the
 *  first pick would push the rows away from the pointer. */
export function InboxToolbar({ busy, count, kind, onAct, onClear }: InboxToolbarProps) {
  const copy = useInboxCopy()
  const label = copy.selected(count)

  return (
    <>
      <span aria-live="polite" className="sr-only" role="status">
        {count > 0 ? label : ''}
      </span>
      {count > 0 && (
        <div aria-busy={busy || undefined} aria-label={label} className="portal-inbox-toolbar" role="toolbar">
          <span aria-hidden className="min-w-0 flex-1 truncate ps-2">
            {label}
          </span>
          <Button disabled={busy || !kind} onClick={event => event.detail < 2 && onAct()} size="xs" variant="ghost">
            {kind === 'settled' ? copy.reopen : copy.settle}
          </Button>
          <Tip label={copy.done}>
            <Button aria-label={copy.done} onClick={onClear} size="icon-xs" variant="ghost">
              <Codicon aria-hidden name="close" size="0.875rem" />
            </Button>
          </Tip>
        </div>
      )}
    </>
  )
}
