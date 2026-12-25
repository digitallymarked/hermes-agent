import { useStore } from '@nanostores/react'
import { type ComponentProps, useMemo } from 'react'

import type { SessionInfo } from '@/hermes'
import type { AgentSidebarOwner } from '@/store/agent-sidebar-preferences'
import { forgetRowOutcome } from '@/store/inbox-outcomes'
import { $pinnedSessionIds, setPinnedSessionOrder } from '@/store/layout'
import { notifyError } from '@/store/notifications'
import { $removedSessionIds } from '@/store/session-removal'
import {
  $settledSessionKeys,
  $shelvedSessions,
  forgetSettledSession,
  isLiveChat,
  isSettledRow,
  settledKey
} from '@/store/session-settled'

import type { ChatSidebar } from '../index'
import { sessionRowKey } from '../simplified-session-identity'
import { useAgentSidebar } from '../use-agent-sidebar'

import { reopenPicked, settleChat } from './settle-actions'
import { useSettleCopy } from './settle-copy'

export type InboxSidebarLists = ReturnType<typeof useInboxSidebar>

/** The lists and writes of the sidebar by agent, and what the Inbox adds to them: settled chats wait on a shelf
 *  of their own, a row settles or reopens its chat, and a search pages through the whole history. `searched`:
 *  the only agents it asks, where the list is narrowed. */
export function useInboxSidebar(props: ComponentProps<typeof ChatSidebar>, searched?: readonly AgentSidebarOwner[]) {
  const settledKeys = useStore($settledSessionKeys)
  const shelved = useStore($shelvedSessions)
  const removed = useStore($removedSessionIds)
  const copy = useSettleCopy()
  const sidebar = useAgentSidebar(props, { searchPaging: { owners: searched }, settledKeys })
  const { query, rows, search, setPinned, shared, t } = sidebar
  const searching = Boolean(query.trim())

  const settled = useMemo(
    () => shelved.filter(row => !removed.has(row.id) && !removed.has(sessionRowKey(row))),
    [removed, shelved]
  )

  // A search finds settled chats older than the ones the shelf has read.
  const shownSettledKeys = useMemo(
    () =>
      searching
        ? new Set([...settledKeys, ...rows.filter(row => isSettledRow(row) && !isLiveChat(row)).map(settledKey)])
        : settledKeys,
    [rows, searching, settledKeys]
  )

  async function writePin(row: SessionInfo, pinned: boolean): Promise<boolean> {
    try {
      await setPinned(row, pinned)
    } catch (error) {
      notifyError(error, t.errors.genericFailure)

      return false
    }

    if (pinned) {
      forgetSettledSession(row)
    }

    return true
  }

  // A pin says "keep in view", so settling drops it through the sidebar's own pin write; a settle that
  // is refused, or undone, puts it back where it was.
  async function settleRow(row: SessionInfo) {
    const order = $pinnedSessionIds.get()
    // A pin just taken off stays on the row until the list is read again.
    const chat = { ...row, pinned: false }

    const repin = async (unpinned = row) => {
      await writePin(unpinned, true)
      setPinnedSessionOrder(order)
    }

    if (!shared.pinnedIds.has(sessionRowKey(row))) {
      await settleChat(chat, copy)

      return
    }

    if ((await writePin(row, false)) && !(await settleChat(chat, copy, repin))) {
      await repin()
    }
  }

  async function reopenRow(row: SessionInfo) {
    if ((await reopenPicked([row], copy)).failed.length === 0) {
      search.saveHit(row, { settled_at: null })
    }
  }

  function onUpdate(row: SessionInfo, field: 'pinned' | 'unread', value: boolean) {
    if (field === 'pinned') {
      void writePin(row, value)

      return
    }

    if (!value) {
      forgetRowOutcome(row)
    }

    shared.onUpdate(row, field, value)
  }

  return {
    ...sidebar,
    settled,
    shared: {
      ...shared,
      onSettle: (row: SessionInfo, value: boolean) => (value ? settleRow(row) : reopenRow(row)),
      onUpdate,
      settledKeys: shownSettledKeys
    }
  }
}
