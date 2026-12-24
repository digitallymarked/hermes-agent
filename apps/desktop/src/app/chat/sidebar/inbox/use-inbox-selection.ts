import { useStore } from '@nanostores/react'
import { type RefObject, useEffect, useRef } from 'react'

import type { SessionInfo } from '@/hermes'
import { ESCAPE_PRIORITY, isTopEscapeLayer, pushEscapeLayer } from '@/lib/escape-layers'
import { settledKey } from '@/store/session-settled'

import { usePortalSettleCopy } from '../portal/portal-settle-copy'
import { reopenChats, settleChats, undoLastSettle } from '../portal/settle-actions'
import { sessionRowKey } from '../simplified-session-identity'

import {
  $inboxSelection,
  claimInboxShortcuts,
  clearInboxSelection,
  type InboxShortcut,
  setInboxSelectable,
  setInboxSelected
} from './inbox-selection'

const OVERLAY = '[role="menu"],[role="listbox"],[role="dialog"],[role="alertdialog"]'

/** A menu or dialog open over the Inbox owns the keyboard until it closes. */
const overlaid = (list: HTMLElement | null) =>
  [...document.querySelectorAll(OVERLAY)].some(layer => !layer.contains(list))

interface InboxSelectionOptions {
  /** The scroller of the list, which takes the focus when no row is left to take it. */
  listRef: RefObject<HTMLElement | null>
  /** A chat reopened from the selection, for a search to stop tagging it. */
  onReopened: (row: SessionInfo) => void
  /** Settle or reopen one chat as its own row does. */
  onSettle: (row: SessionInfo, settled: boolean) => unknown
  pinnedIds: ReadonlySet<string>
  /** Every chat on screen that can be picked, in the order the screen has them. */
  rows: readonly SessionInfo[]
  /** What the list is narrowed to: another scope or search starts with nothing picked. */
  scope: string
  /** By `settledKey`. */
  settledKeys: ReadonlySet<string>
}

/** The Inbox's picked chats and what is done with them: Settle and Reopen for the ones each applies to,
 *  Escape to let go, and the settle shortcuts. */
export function useInboxSelection({
  listRef,
  onReopened,
  onSettle,
  pinnedIds,
  rows,
  scope,
  settledKeys
}: InboxSelectionOptions) {
  const copy = usePortalSettleCopy()
  const { anchor, keys } = useStore($inboxSelection)
  const order = rows.map(row => sessionRowKey(row))
  const shown = order.join('\n')
  const picked = rows.filter(row => keys.has(sessionRowKey(row)))
  const isSettled = (row: SessionInfo) => settledKeys.has(settledKey(row))
  const toSettle = picked.filter(row => !isSettled(row))
  const toReopen = picked.filter(isSettled)
  const active = keys.size > 0

  // `shown` is `order` by value.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => setInboxSelectable(order), [shown])
  useEffect(() => clearInboxSelection, [scope])

  // The chats acted on left their place, and the control or row that had the focus may have gone with
  // them. Focus that fell to the page goes on from the nearest chat still there; one the user has put
  // elsewhere meanwhile is theirs.
  const refocus = (gone: ReadonlySet<string>, from: null | string) => {
    const start = Math.max(0, order.indexOf(from ?? [...gone][0]))
    const stays = (key: string) => !gone.has(key)
    const near = order.slice(start).find(stays) ?? order.slice(0, start).reverse().find(stays)

    requestAnimationFrame(() => {
      const list = listRef.current

      if (!list || (document.activeElement && document.activeElement !== document.body)) {
        return
      }

      const row = [...(list.closest('.portal-inbox')?.querySelectorAll<HTMLElement>('[data-session-key]') ?? [])].find(
        item => item.dataset.sessionKey === near
      )

      ;(row?.querySelector<HTMLElement>('.portal-session-open') ?? list).focus()
    })
  }

  const finish = (acted: readonly SessionInfo[], failed: readonly SessionInfo[], gone: readonly SessionInfo[]) => {
    const done = new Set(acted.filter(row => !failed.includes(row)).map(row => sessionRowKey(row)))

    setInboxSelected([...$inboxSelection.get().keys].filter(key => !done.has(key)))

    if (gone.length > 0) {
      refocus(new Set(gone.map(row => sessionRowKey(row))), anchor)
    }
  }

  const settle = async () => {
    const chats = toSettle.map(row => (pinnedIds.has(sessionRowKey(row)) ? { ...row, pinned: true } : row))
    const { failed, settled } = await settleChats(chats, copy)

    finish(chats, failed, settled)
  }

  const reopen = async () => {
    const failed = await reopenChats(toReopen, copy)
    const reopened = toReopen.filter(row => !failed.includes(row))

    reopened.forEach(onReopened)
    finish(toReopen, failed, reopened)
  }

  const settleFocused = () => {
    const item = document.activeElement?.closest<HTMLElement>('[data-session-key]')
    const row = listRef.current?.closest('.portal-inbox')?.contains(item ?? null)
      ? rows.find(candidate => sessionRowKey(candidate) === item?.dataset.sessionKey)
      : undefined

    if (!row) {
      return false
    }

    const key = sessionRowKey(row)

    void Promise.resolve(onSettle(row, !isSettled(row))).then(() => refocus(new Set([key]), key))

    return true
  }

  const run = useRef<(shortcut: InboxShortcut) => boolean>(() => false)

  run.current = shortcut => {
    if (overlaid(listRef.current)) {
      return false
    }

    if (shortcut === 'undoSettle') {
      return undoLastSettle()
    }

    if (!active) {
      return settleFocused()
    }

    void (toSettle.length > 0 ? settle() : reopen())

    return true
  }

  useEffect(() => claimInboxShortcuts(shortcut => run.current(shortcut)), [])

  // Escape lets the picked chats go before it does anything else: it reaches no other handler.
  useEffect(() => {
    if (!active) {
      return
    }

    const release = pushEscapeLayer(ESCAPE_PRIORITY.inboxSelection)

    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.isComposing &&
        isTopEscapeLayer(ESCAPE_PRIORITY.inboxSelection) &&
        !overlaid(listRef.current)
      ) {
        event.preventDefault()
        event.stopImmediatePropagation()
        clearInboxSelection()
      }
    }

    window.addEventListener('keydown', onKeyDown, true)

    return () => {
      release()
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [active, listRef])

  return {
    clear: clearInboxSelection,
    count: picked.length,
    reopen: toReopen.length > 0 ? reopen : undefined,
    settle: toSettle.length > 0 ? settle : undefined
  }
}
