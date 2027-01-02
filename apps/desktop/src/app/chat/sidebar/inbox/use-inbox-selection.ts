import { type MouseEvent, useEffect, useState } from 'react'

import type { SessionInfo } from '@/hermes'

import { listedKeys } from '../session-row-extras'
import { sessionRowKey } from '../simplified-session-identity'

export type PickKind = 'open' | 'settled'

interface Options {
  /** Which selection a chat can be in, null for none. */
  kindOf: (row: SessionInfo) => null | PickKind
  /** Whether this is the chat on screen. */
  isOpen: (row: SessionInfo) => boolean
  /** The chats that have a card now: one that is out of sight is not selected. */
  rows: readonly SessionInfo[]
  /** What the list shows: another project, search or gateway starts with nothing picked. */
  scope: string
}

interface Picks {
  /** The chat a range goes from. Until one is picked, that is the open chat. */
  anchor: null | string
  keys: ReadonlySet<string>
  /** One kind at a time, so that there is one thing to do with them. */
  kind: null | PickKind
  /** The list as it was when they were picked. */
  order: readonly string[]
}

const NONE: Picks = { anchor: null, keys: new Set(), kind: null, order: [] }

/** The place in `order` nearest to where `from` was, the lower one of two. */
function nearest(order: readonly string[], from: string, among: ReadonlySet<string>): null | string {
  const at = order.indexOf(from)
  const distance = (key: string) => Math.abs(order.indexOf(key) - at) - (order.indexOf(key) > at ? 0.5 : 0)

  return [...among].sort((a, b) => distance(a) - distance(b))[0] ?? null
}

/** The chats picked to settle or reopen together, by Cmd/Ctrl-click and Shift-click. */
export function useInboxSelection({ isOpen, kindOf, rows, scope }: Options) {
  const [picks, setPicks] = useState(NONE)
  const kinds = new Map(rows.map(row => [sessionRowKey(row), kindOf(row)]))
  const standing = rows.filter(row => {
    const key = sessionRowKey(row)

    return picks.keys.has(key) && kinds.get(key) === picks.kind
  })

  const clear = () => setPicks(NONE)

  useEffect(() => clear, [scope])

  // One that went out of sight, or was settled or reopened, does not come back into the selection by itself.
  useEffect(() => {
    if (standing.length === picks.keys.size) {
      return
    }

    const keys = new Set(standing.map(row => sessionRowKey(row)))
    const { anchor: from, kind, order } = picks
    const anchor = from !== null && kinds.get(from) !== kind ? nearest(order, from, keys) : from
    setPicks(keys.size > 0 ? { ...picks, anchor, keys } : NONE)
  })

  const toggle = (row: SessionInfo, kind: PickKind) => {
    const key = sessionRowKey(row)
    const keys = new Set(kind === picks.kind ? standing.map(picked => sessionRowKey(picked)) : [])

    if (!keys.delete(key)) {
      keys.add(key)
    }

    setPicks({ anchor: key, keys, kind, order: listedKeys('.portal-inbox') })
  }

  const pickTo = (row: SessionInfo, kind: PickKind) => {
    const key = sessionRowKey(row)
    const listed = listedKeys('.portal-inbox')
    const order = listed.filter(other => kinds.get(other) === kind)
    const open = rows.find(isOpen)
    const from = [picks.anchor, open && sessionRowKey(open)].find(start => start && order.includes(start)) ?? key
    const [first, last] = [order.indexOf(from), order.indexOf(key)].sort((a, b) => a - b)

    setPicks({ anchor: from, keys: new Set(order.slice(first, last + 1)), kind, order: listed })
  }

  /** Takes a click that picks. Every other one keeps the meaning it has on a row;
   *  opening a chat lets the picks go. */
  const onRowClick = (event: MouseEvent<HTMLElement>, row: SessionInfo): boolean => {
    const primary = event.metaKey || event.ctrlKey

    if (event.altKey || (primary && event.shiftKey)) {
      return false
    }

    const kind = kindOf(row)

    if (!kind || !(primary || event.shiftKey)) {
      clear()

      return false
    }

    if (event.shiftKey) {
      pickTo(row, kind)
    } else {
      toggle(row, kind)
    }

    return true
  }

  return {
    chats: standing,
    clear,
    has: (row: SessionInfo) => standing.some(picked => sessionRowKey(picked) === sessionRowKey(row)),
    kind: standing.length > 0 ? picks.kind : null,
    onRowClick,
    picking: standing.length > 0
  }
}
