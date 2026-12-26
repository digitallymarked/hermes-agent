import { useStore } from '@nanostores/react'
import { type RefObject, useEffect, useEffectEvent, useRef, useState } from 'react'

import type { SessionInfo } from '@/hermes'
import { useI18n } from '@/i18n'
import { ESCAPE_PRIORITY, isTopEscapeLayer, pushEscapeLayer } from '@/lib/escape-layers'
import { $inboxTurns, isUnderWay } from '@/store/inbox-turns'
import { notifyError } from '@/store/notifications'
import { $sessionDotStateById, rowDotState } from '@/store/session-dot-state'
import { $settlingOwners, settledKey, settlesFor } from '@/store/session-settled'

import { sessionRowKey } from '../simplified-session-identity'

import {
  $inboxSelection,
  canSettle,
  claimInboxShortcuts,
  clearInboxSelection,
  type InboxShortcut,
  pickKind,
  rowButton,
  setInboxSelectable,
  setInboxSelected
} from './inbox-selection'
import { reopenPicked, settleChats, undoLastSettle } from './settle-actions'
import { useSettleCopy } from './settle-copy'

const OVERLAY = '[role="menu"],[role="listbox"],[role="dialog"],[role="alertdialog"],.portal-project-rename-input'

/** A menu or dialog open over the Inbox, or the field for a project's name, owns the keyboard until it closes. */
const overlaid = (list: HTMLElement | null) =>
  [...document.querySelectorAll(OVERLAY)].some(layer => !layer.contains(list))

const keysOf = (rows: readonly SessionInfo[]): ReadonlySet<string> => new Set(rows.map(row => sessionRowKey(row)))

interface InboxSelectionOptions {
  ambiguousIds: ReadonlySet<string>
  /** The list is narrowed to a project, and the chats are picked as that one's. */
  inProject: boolean
  /** The scroller of the list, which takes the focus when no row is left to take it. */
  listRef: RefObject<HTMLElement | null>
  /** A chat reopened from the selection, for a search to stop tagging it. */
  onReopened: (row: SessionInfo) => void
  /** Settle or reopen one chat as its own row does. */
  onSettle: (row: SessionInfo, settled: boolean) => unknown
  pinnedIds: ReadonlySet<string>
  /** Every chat on screen, in the order the screen has them. */
  rows: readonly SessionInfo[]
  /** What the list is narrowed to: another scope or search starts with nothing picked. */
  scope: string
  /** By `settledKey`. */
  settledKeys: ReadonlySet<string>
}

/** The Inbox's picked chats and what is done with them: Settle for open ones or Reopen for settled ones,
 *  Escape to let go, and the settle shortcuts. */
export function useInboxSelection({
  ambiguousIds,
  inProject,
  listRef,
  onReopened,
  onSettle,
  pinnedIds,
  rows,
  scope,
  settledKeys
}: InboxSelectionOptions) {
  const { t } = useI18n()
  const copy = useSettleCopy()
  const { anchor, id, keys, kind } = useStore($inboxSelection)
  const dots = useStore($sessionDotStateById)
  const turns = useStore($inboxTurns)
  const settlingOwners = useStore($settlingOwners)
  const [busy, setBusy] = useState(false)
  // Known at once, where `busy` waits for a render: a click and the shortcut can come before it.
  const running = useRef(false)
  const focusing = useRef(0)

  const able = (row: SessionInfo) =>
    canSettle(row, {
      ambiguous: ambiguousIds.has(row.id),
      settles: settlesFor(settlingOwners, row),
      state: rowDotState(row, dots)
    })

  const listed = rows.map(row => {
    const key = sessionRowKey(row)

    return {
      key,
      kind: pickKind({
        able: able(row),
        live: isUnderWay(row, dots, turns),
        pinned: pinnedIds.has(key),
        settled: settledKeys.has(settledKey(row))
      })
    }
  })

  const order = listed.map(chat => chat.key)
  const shown = listed.map(chat => `${chat.kind}${chat.key}`).join('\n')
  const picked = rows.filter((_, index) => listed[index].kind === kind && keys.has(listed[index].key))
  const active = picked.length > 0
  /** The chat picking had come to, or one of the picked where that has left the list: the focus goes on from it. */
  const here = [anchor, ...keys].find(key => key !== null && order.includes(key)) ?? ''

  // `shown` is `listed` by value.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => setInboxSelectable(listed), [shown])
  useEffect(() => clearInboxSelection, [scope])

  // The chats acted on left their place, and the control or row that had the focus may have gone with
  // them. Focus that fell to the page, or is in the strip, goes on from the nearest chat still there; one
  // the user has put elsewhere meanwhile is theirs. The last to ask knows best which chats went.
  const refocus = (gone: ReadonlySet<string>, from: string) => {
    const start = Math.max(0, order.indexOf(from))
    const near = [...order.slice(start), ...order.slice(0, start).reverse()]

    cancelAnimationFrame(focusing.current)
    focusing.current = requestAnimationFrame(() => {
      const list = listRef.current
      const held = document.activeElement

      if (!list || (held && held !== document.body && !held.closest('[data-slot="inbox-selection"]'))) {
        return
      }

      // Others can have left meanwhile.
      const next = near.find(key => !gone.has(key) && rowButton(key))

      ;(rowButton(next ?? '') ?? list).focus()
    })
  }

  const focusHere = () => refocus(new Set(), here)

  const clear = () => {
    clearInboxSelection()
    focusHere()
  }

  const reopen = async (chats: readonly SessionInfo[]) => {
    const outcome = await reopenPicked(chats, copy)
    chats.filter(row => ![...outcome.changed, ...outcome.failed].includes(row)).forEach(onReopened)

    return outcome
  }

  /** The one action there is for the picked chats. A chat that fails stays picked, and so does one picked
   *  meanwhile. Where they were let go and others are picked by then, those are left as they are. */
  const act = async () => {
    if (running.current) {
      return
    }

    running.current = true
    setBusy(true)
    // A pin just taken off stays on the row until the list is read again.
    const chats = picked.map(row => ({ ...row, pinned: false }))

    try {
      const { failed, moved } = await (kind === 'settled' ? reopen(chats) : settleChats(chats, copy, inProject))
      const done = keysOf(chats.filter(row => !failed.includes(row)))
      const now = $inboxSelection.get()

      if (now.kind === null || now.id === id) {
        setInboxSelected([...now.keys].filter(key => !done.has(key)))
        refocus(keysOf(moved.map(move => move.row)), here)
      }
    } catch (error) {
      notifyError(error, t.errors.genericFailure)
    } finally {
      running.current = false
      setBusy(false)
    }
  }

  // By the row's own rules, not picking's: a pinned chat settles, and a running one says why it stays.
  const settleFocused = () => {
    const item = document.activeElement?.closest<HTMLElement>('[data-session-key]')
    const row = listRef.current?.closest('.portal-inbox')?.contains(item ?? null)
      ? rows.find(candidate => sessionRowKey(candidate) === item?.dataset.sessionKey)
      : undefined

    if (!row || !able(row)) {
      return false
    }

    const key = sessionRowKey(row)

    void Promise.resolve(onSettle(row, !settledKeys.has(settledKey(row)))).then(() => refocus(new Set([key]), key))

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

    // The chord is the action's until it is through, also where its chats were let go meanwhile.
    if (!active && !running.current) {
      return settleFocused()
    }

    void act()

    return true
  }

  useEffect(() => claimInboxShortcuts(shortcut => run.current(shortcut)), [])

  const letGo = useEffectEvent(clear)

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
        letGo()
      }
    }

    window.addEventListener('keydown', onKeyDown, true)

    return () => {
      release()
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [active, listRef])

  /** What `InboxSelectionBar` takes. */
  return { busy, count: picked.length, kind, onAct: () => void act(), onClear: clear, onFocusLost: focusHere }
}
