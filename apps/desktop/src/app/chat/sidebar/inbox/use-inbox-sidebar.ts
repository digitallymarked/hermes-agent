import { LOCAL_CONNECTION_ID } from '@hermes/shared'
import { useStore } from '@nanostores/react'
import { type ComponentProps, useCallback, useMemo } from 'react'

import type { SessionInfo } from '@/hermes'
import { useStoreSelector } from '@/lib/use-session-slice'
import { $hiddenSidebarAgents } from '@/store/agent-sidebar-preferences'
import { $connectionsAlike, $fleetRoster } from '@/store/fleet-roster'
import { forgetRowOutcome, recallRowOutcome } from '@/store/inbox-outcomes'
import { $pinnedSessionIds, setPinnedSessionOrder } from '@/store/layout'
import { notifyError } from '@/store/notifications'
import { $selectedStoredSessionId } from '@/store/session'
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
import { oneRowPerChat } from '../simplified-session-model'
import { useAgentSidebar } from '../use-agent-sidebar'
import { useGatewayCopies } from '../use-gateway-copies'
import { agentKey, sessionAgentKey, useSimplifiedOwner } from '../use-simplified-agents'

import { reopenPicked, settleChat } from './settle-actions'
import { useSettleCopy } from './settle-copy'
import type { useShownProjects } from './use-inbox-projects'

export type InboxSidebarLists = ReturnType<typeof useInboxSidebar>

/** The Inbox is one flat list across machines, so all of it goes by `oneRowPerChat`. Of a chat that neither the
 *  window's own connection nor an open tile decides, the copy stands whose agent the list of agents has: its projects
 *  are the ones that are read. */
function useOnePerChat() {
  // The lists name no connection for this computer's own gateway, where a project's pages do.
  const owner = useSimplifiedOwner() ?? LOCAL_CONNECTION_ID
  const agents = useStore($fleetRoster)?.agents
  const hiddenAgents = useStore($hiddenSidebarAgents)
  const savedTwice = useStore($connectionsAlike).size > 0
  // With one row to every chat, opening one changes none of them.
  const selectedId = useStoreSelector($selectedStoredSessionId, id => (savedTwice ? id : null))
  const gateway = useGatewayCopies(selectedId)

  return useCallback(
    (rows: readonly SessionInfo[]) => {
      const listed = new Set(agents?.map(agentKey))

      return oneRowPerChat(
        rows,
        {
          ...gateway,
          hidden: row => hiddenAgents.includes(sessionAgentKey(row, owner)),
          listed: row => listed.has(sessionAgentKey(row, owner))
        },
        owner
      )
    },
    [agents, gateway, hiddenAgents, owner]
  )
}

/** The lists and writes of the sidebar by agent, and what the Inbox adds to them: settled chats wait on a shelf
 *  of their own, a row settles or reopens its chat, and a search pages through the whole history. Narrowed to a
 *  project (`shown`), it asks that one's agents alone, and at rest lists the older chats of its pages too. */
export function useInboxSidebar(props: ComponentProps<typeof ChatSidebar>, shown: ReturnType<typeof useShownProjects>) {
  const settledKeys = useStore($settledSessionKeys)
  const shelved = useStore($shelvedSessions)
  const removed = useStore($removedSessionIds)
  const copy = useSettleCopy()
  const onePerChat = useOnePerChat()
  const onShelf = useMemo(
    () => shelved.filter(row => !removed.has(row.id) && !removed.has(sessionRowKey(row))),
    [removed, shelved]
  )
  const sidebar = useAgentSidebar(props, {
    onePerChat,
    projectRows: shown?.rows,
    searchPaging: { owners: shown?.copies.map(({ owner }) => owner) },
    settled: onShelf,
    settledKeys
  })
  const { all, query, rows, search, setPinned, shared, t } = sidebar
  const searching = Boolean(query.trim())

  const settled = useMemo(
    () => onePerChat([...onShelf, ...all]).filter(row => settledKeys.has(settledKey(row))),
    [all, onePerChat, onShelf, settledKeys]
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

  async function onUpdate(row: SessionInfo, field: 'pinned' | 'unread', value: boolean) {
    if (field === 'pinned') {
      await writePin(row, value)

      return
    }

    const restoreOutcome = value ? recallRowOutcome(row) : forgetRowOutcome(row)

    if (!(await shared.onUpdate(row, field, value))) {
      restoreOutcome()
    }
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
