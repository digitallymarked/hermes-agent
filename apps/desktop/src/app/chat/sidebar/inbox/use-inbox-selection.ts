import { type MouseEvent, useEffect, useRef, useState } from 'react'

import type { SessionInfo } from '@/hermes'

import { listedKeys } from '../session-row-extras'
import { sessionRowKey } from '../simplified-session-identity'

export type PickKind = 'open' | 'settled'

interface Options {
  /** What can be done with a chat now, null for nothing. */
  kindOf: (row: SessionInfo) => null | PickKind
  /** The chats that the list shows: one that a filter hides is not acted on. */
  rows: readonly SessionInfo[]
  /** What the list shows: another project, search or gateway starts with nothing picked. */
  scope: string
}

interface Picks {
  /** By `sessionRowKey`, each as it was when it was picked: what comes of it later was not meant. */
  chats: ReadonlyMap<string, SessionInfo>
  /** One kind at a time, so that there is one thing to do with them. */
  kind: null | PickKind
}

const NONE: Picks = { chats: new Map(), kind: null }

/** The chats picked to settle or reopen together: by Cmd/Ctrl-click and Shift-click, or by plain clicks once the Select
 *  button has been pressed, which is the way for touch and the keyboard. */
export function useInboxSelection({ kindOf, rows, scope }: Options) {
  const [picking, setPicking] = useState(false)
  const [picks, setPicks] = useState(NONE)
  const anchor = useRef<null | string>(null)
  const byKey = new Map(rows.map(row => [sessionRowKey(row), row]))

  const standing = [...picks.chats].filter(([key]) => {
    const row = byKey.get(key)

    return row && kindOf(row) === picks.kind
  })

  const clear = () => {
    anchor.current = null
    setPicking(false)
    setPicks(NONE)
  }

  useEffect(() => clear, [scope])

  // One that left the list, or can no longer be acted on, does not come back into the selection by itself.
  useEffect(() => {
    if (standing.length < picks.chats.size) {
      setPicks(standing.length > 0 ? { ...picks, chats: new Map(standing) } : NONE)
    }
  }, [picks, standing])

  const pick = (row: SessionInfo, range: boolean) => {
    const key = sessionRowKey(row)
    const kind = kindOf(row) ?? (range ? picks.kind : null)

    if (!kind) {
      return
    }

    const chats = new Map(kind === picks.kind ? standing : [])

    if (range) {
      const order = listedKeys('.portal-inbox')
      const to = order.indexOf(key)
      const from = anchor.current && order.includes(anchor.current) ? order.indexOf(anchor.current) : to

      for (const between of order.slice(Math.min(from, to), Math.max(from, to) + 1)) {
        const chat = byKey.get(between)

        if (chat && kindOf(chat) === kind && !chats.has(between)) {
          chats.set(between, chat)
        }
      }

      anchor.current ??= key
    } else {
      anchor.current = key

      if (!chats.delete(key)) {
        chats.set(key, row)
      }
    }

    setPicks(chats.size > 0 ? { chats, kind } : NONE)
  }

  /** Takes a click that picks. Every other one keeps the meaning it has on a row; opening a chat lets the picks go. */
  const onRowClick = (event: MouseEvent<HTMLElement>, row: SessionInfo): boolean => {
    const primary = event.metaKey || event.ctrlKey

    if (event.altKey || (primary && event.shiftKey)) {
      return false
    }

    if (!primary && !event.shiftKey && !picking) {
      if (picks.chats.size > 0) {
        clear()
      }

      return false
    }

    pick(row, event.shiftKey)

    return true
  }

  return {
    chats: standing.map(([, row]) => row),
    clear,
    drop: (gone: readonly SessionInfo[]) => {
      const keys = new Set(gone.map(row => sessionRowKey(row)))

      setPicks(now => {
        const chats = new Map([...now.chats].filter(([key]) => !keys.has(key)))

        return chats.size > 0 ? { ...now, chats } : NONE
      })
    },
    has: (row: SessionInfo) => standing.some(([key]) => key === sessionRowKey(row)),
    kind: standing.length > 0 ? picks.kind : null,
    onRowClick,
    picking: picking || standing.length > 0,
    start: () => setPicking(true)
  }
}
