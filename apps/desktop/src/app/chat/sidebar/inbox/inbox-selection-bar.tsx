import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { notifyError } from '@/store/notifications'

import { usePortalSettleCopy } from '../portal/portal-settle-copy'

import { useInboxCopy } from './inbox-copy'

interface InboxSelectionBarProps {
  count: number
  onClear: () => void
  /** Each verb is offered only while a picked chat can take it. */
  onReopen?: () => Promise<void>
  onSettle?: () => Promise<void>
}

/** What can be done with the picked chats. It is there only while some are picked; the count is spoken
 *  from a region that is always there, so the first pick is announced too. */
export function InboxSelectionBar({ count, onClear, onReopen, onSettle }: InboxSelectionBarProps) {
  const { t } = useI18n()
  const copy = useInboxCopy()
  const settleCopy = usePortalSettleCopy()
  const [busy, setBusy] = useState(false)
  const label = count > 0 ? copy.selected(count) : ''

  const run = async (action: () => Promise<void>) => {
    setBusy(true)

    try {
      await action()
    } catch (error) {
      notifyError(error, t.errors.genericFailure)
    } finally {
      setBusy(false)
    }
  }

  const verb = (name: string, action?: () => Promise<void>) =>
    action && (
      <Button disabled={busy} onClick={() => void run(action)} size="xs" variant="ghost">
        {name}
      </Button>
    )

  return (
    <>
      <span aria-live="polite" className="sr-only" data-slot="inbox-selection-status" role="status">
        {label}
      </span>
      {count > 0 && (
        <div aria-label={label} className="portal-inbox-project-header" data-slot="inbox-selection" role="toolbar">
          <span aria-hidden className="portal-project-name">
            {label}
          </span>
          {verb(settleCopy.settle, onSettle)}
          {verb(settleCopy.reopen, onReopen)}
          <Tip label={copy.clearSelection}>
            <Button
              aria-label={copy.clearSelection}
              className="portal-project-action-btn"
              onClick={onClear}
              size="icon-xs"
              variant="ghost"
            >
              <Codicon aria-hidden name="close" size="0.875rem" />
            </Button>
          </Tip>
        </div>
      )}
    </>
  )
}
