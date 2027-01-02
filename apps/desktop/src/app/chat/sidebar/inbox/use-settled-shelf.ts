import { useStore } from '@nanostores/react'
import { useEffect } from 'react'

import { $sessionsChangeTick } from '@/store/live-sync'
import { $sessionListProfileScope } from '@/store/profile'
import { $gatewayState } from '@/store/session'
import { $settleEra, loadSettledSessions } from '@/store/session-settled'

const READ_DELAY_MS = 400
/** A running turn sends a change notice every two seconds: one read per gap, and the last notice is always read. */
const READ_GAP_MS = 10_000

/** Keeps Settled current with what other windows settle and reopen. */
export function useSettledShelf(): void {
  const scope = useStore($sessionListProfileScope)
  const gatewayState = useStore($gatewayState)
  const era = useStore($settleEra)

  useEffect(() => {
    if (gatewayState !== 'open') {
      return
    }

    let readAt = -Infinity
    let timer: number | undefined

    const read = () => {
      timer = undefined
      readAt = Date.now()
      void loadSettledSessions()
    }

    const readSoon = () => {
      timer ??= window.setTimeout(read, Math.max(READ_DELAY_MS, readAt + READ_GAP_MS - Date.now()))
    }

    read()
    const stop = $sessionsChangeTick.listen(readSoon)

    return () => {
      stop()
      window.clearTimeout(timer)
    }
  }, [era, gatewayState, scope])
}
