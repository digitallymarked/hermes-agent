import { useStore } from '@nanostores/react'
import { type ComponentProps, useEffect, useState } from 'react'

import { remainingTypingQuietMs } from '@/app/contrib/hooks/use-background-sync'
import { RowButton } from '@/components/ui/row-button'
import type { SessionInfo } from '@/hermes'
import { useI18n } from '@/i18n'
import { CheckCircle2, ChevronDown, ChevronRight } from '@/lib/icons'
import { $sessionsChangeTick } from '@/store/live-sync'
import { $sessionListProfileScope } from '@/store/profile'
import { $gatewayState, $messagingSessions, $sessions } from '@/store/session'
import {
  $settledHasMore,
  $settledShelfOpen,
  $settledWrites,
  $settlingPossible,
  loadMoreSettledSessions,
  loadSettledSessions
} from '@/store/session-settled'

import { FocusedSessionList } from '../focused-session-list'

import { useSettleCopy } from './settle-copy'

/** A burst of list changes reads the shelf once. */
const RELOAD_DELAY_MS = 400
// A streaming turn sends a change notice every two seconds, and each read lists up to a page of every
// profile's settled chats. The sidebar's own list holds its refresh back the same way
// (use-scoped-sessions-change-sync.ts): one read per gap, the last notice always read, none under typing.
const RELOAD_GAP_MS = 10_000

/** Keep the shelf current: chats settled or brought back by any window arrive as list changes. What the
 *  user settles or reopens here is on the shelf at once, without a read (store/session-settled.ts). */
function useSettledShelfSync() {
  const scope = useStore($sessionListProfileScope)
  const gatewayState = useStore($gatewayState)
  // Against gateways older than settling there is no shelf, and each read would list every chat they have.
  const possible = useStore($settlingPossible)

  useEffect(() => {
    if (gatewayState !== 'open') {
      return
    }

    let lastReadAt = -Infinity
    let timer: null | number = null

    const read = () => {
      const typingFor = remainingTypingQuietMs(Date.now())

      if (typingFor > 0) {
        timer = window.setTimeout(read, typingFor)

        return
      }

      timer = null
      lastReadAt = Date.now()
      void loadSettledSessions()
    }

    const readSoon = () => {
      timer ??= window.setTimeout(read, Math.max(RELOAD_DELAY_MS, lastReadAt + RELOAD_GAP_MS - Date.now()))
    }

    // Once in any case: a gateway whose chats are all settled lists none that would show it can settle.
    readSoon()
    const lists = possible ? [$sessionsChangeTick, $sessions, $messagingSessions] : []
    const stops = lists.map(store => store.listen(readSoon))

    // The user's own settle or reopen is on the shelf already, and the backend's record of it does not
    // wait out the gap.
    stops.push(
      $settledWrites.listen(() => {
        window.clearTimeout(timer ?? undefined)
        timer = null
        lastReadAt = -Infinity
        readSoon()
      })
    )

    return () => {
      stops.forEach(stop => stop())
      window.clearTimeout(timer ?? undefined)
    }
  }, [gatewayState, possible, scope])
}

interface InboxSettledShelfProps extends ComponentProps<typeof FocusedSessionList> {
  hidden: boolean
  sessions: SessionInfo[]
  /** Show the rows whatever the fold, which is then not on offer: they are all the list has for what it is
   *  narrowed to. */
  unfolded: boolean
}

/** The drawer of settled chats, the one settled last first: always in reach, folded by default. */
export function InboxSettledShelf({ hidden, sessions, unfolded, ...list }: InboxSettledShelfProps) {
  const { t } = useI18n()
  const copy = useSettleCopy()
  const open = useStore($settledShelfOpen) || unfolded
  const hasMore = useStore($settledHasMore)
  const [loadingMore, setLoadingMore] = useState(false)
  useSettledShelfSync()

  if (hidden || (sessions.length === 0 && !hasMore)) {
    return null
  }

  const heading = (
    <>
      <CheckCircle2 aria-hidden />
      <span className="min-w-0 flex-1 truncate text-start">{copy.settled}</span>
      <span className="portal-hidden-count">{sessions.length}</span>
    </>
  )

  return (
    <section aria-label={copy.settled} className="portal-inbox-drawer" data-slot="settled-shelf">
      {unfolded ? (
        <div className="portal-hidden-heading">{heading}</div>
      ) : (
        <RowButton aria-expanded={open} className="portal-hidden-heading" onClick={() => $settledShelfOpen.set(!open)}>
          {heading}
          {open ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
        </RowButton>
      )}
      {open && sessions.length > 0 && <FocusedSessionList {...list} sessions={sessions} />}
      {open && hasMore && (
        <RowButton
          aria-busy={loadingMore || undefined}
          className="portal-session-more"
          data-load-more=""
          disabled={loadingMore}
          onClick={() => {
            setLoadingMore(true)
            void loadMoreSettledSessions().finally(() => setLoadingMore(false))
          }}
        >
          {loadingMore ? t.sidebar.loading : t.sidebar.loadMore}
        </RowButton>
      )}
    </section>
  )
}
