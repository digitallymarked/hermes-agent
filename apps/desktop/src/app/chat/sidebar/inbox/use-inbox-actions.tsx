import { LOCAL_CONNECTION_ID } from '@hermes/shared'
import { useStore } from '@nanostores/react'
import type { MouseEvent } from 'react'

import { type MenuKit, renderActionItem } from '@/components/ui/actions-menu'
import type { SessionInfo } from '@/hermes'
import { defaultAgentDisplayName } from '@/store/profile'
import { $chatProcesses } from '@/store/running-processes'
import { sessionMatchesStoredId } from '@/store/session'
import { $focusedStoredSessionId } from '@/store/session-focus'
import { $settleEra } from '@/store/session-settled'

import type { SessionMenuLead } from '../session-actions-menu'
import type { SessionRowExtras } from '../session-row-extras'
import { sessionRowKey } from '../simplified-session-identity'
import type { useAgentSidebar } from '../use-agent-sidebar'
import { agentKey, sessionAgentKey } from '../use-simplified-agents'

import { ProcessItems, serverLines } from './chat-processes'
import { CardCells, CardLine, type CardNames, spokenBackground, spokenNames } from './inbox-card'
import { useInboxCopy } from './inbox-copy'
import { focusPast } from './inbox-focus'
import { useRunningCopy } from './running-copy'
import { settleAndTell } from './settle-notice'
import { settleServers } from './settle-servers'
import { type PickKind, useInboxSelection } from './use-inbox-selection'
import type { InboxView } from './use-inbox-view'

type AgentSidebar = ReturnType<typeof useAgentSidebar>

interface MoveItemsProps {
  /** The chats that the menu is about. */
  chats: readonly SessionInfo[]
  kind: PickKind
  kit: MenuKit
  onAct: (ready: readonly SessionInfo[]) => void
  /** Those of them that can be settled or reopened now. */
  ready: readonly SessionInfo[]
}

/** Settle or Reopen at the top of a chat's menu; for a selection, with how many chats it is for. */
function MoveItems({ chats, kind, kit, onAct, ready }: MoveItemsProps) {
  const copy = useInboxCopy()
  const verb = kind === 'settled' ? copy.reopen : copy.settle
  const left = chats.length - ready.length

  return (
    <>
      {renderActionItem(kit, {
        disabled: ready.length === 0,
        icon: kind === 'settled' ? 'discard' : 'check',
        label: chats.length > 1 ? `${verb} (${ready.length})` : verb,
        onSelect: () => onAct(ready)
      })}
      {left > 0 && <kit.Label className="portal-inbox-menu-note">{copy.notYet(left)}</kit.Label>}
    </>
  )
}

/** Picking chats, settling and reopening them, and what each row shows for it. */
export function useInboxActions(
  { agents, query, showArchived, t }: AgentSidebar,
  view: InboxView,
  refresh: () => void
) {
  const { canMove, chosen, inSight, isPinned, kindOf, projects, searching } = view
  const copy = useInboxCopy()
  const running = useRunningCopy()
  const processesOf = useStore($chatProcesses)
  const era = useStore($settleEra)

  const selection = useInboxSelection({
    isOpen: row => {
      const open = $focusedStoredSessionId.get()

      return open !== null && sessionMatchesStoredId(row, open)
    },
    kindOf,
    rows: inSight,
    scope: [era, chosen?.key, query.trim(), showArchived].join('\n')
  })

  const act = async (chats: readonly SessionInfo[], settled: boolean) => {
    focusPast(chats.map(row => sessionRowKey(row)))
    const seen = chats.map(row => ({ ...row, pinned: isPinned(row) }))
    const { moved } = await settleAndTell(seen, settled, { era }, { copy, refresh })

    if (settled && moved.length > 0) {
      void settleServers(
        moved.map(({ row }) => row),
        running
      )
    }
  }

  const agentsByKey = new Map(agents.agents.map(agent => [agentKey(agent), agent]))

  const namesOf = (row: SessionInfo): CardNames => {
    const agent = agentsByKey.get(sessionAgentKey(row, agents.owner))
    const profile = row.profile || 'default'
    const connectionId = agent?.connectionId ?? row.connection_id ?? null
    const isHere = !connectionId || connectionId === LOCAL_CONNECTION_ID || agent?.connectionKind === 'local'

    return {
      agent: { connectionId, label: agent?.label ?? defaultAgentDisplayName(profile), profile },
      computer: isHere ? undefined : (agent?.gateway ?? connectionId),
      project: projects.get(sessionRowKey(row))?.name
    }
  }

  const moveOf = (row: SessionInfo, kind: PickKind) => ({
    disabled: selection.has(row),
    kind,
    onClick: (event: MouseEvent<HTMLElement>) => {
      const picks = event.metaKey || event.ctrlKey || event.shiftKey

      // The second click of a double-click can fall on the chat that took this one's place.
      if (!(picks && selection.onRowClick(event, row)) && event.detail < 2) {
        void act([row], kind === 'open')
      }
    }
  })

  const menuOf = (row: SessionInfo, kind: null | PickKind): SessionMenuLead | undefined => {
    const batch = kind !== null && selection.chats.length > 1 && selection.has(row)
    const chats = batch ? selection.chats : [row]
    const ready = kind ? chats.filter(canMove) : []
    const processes = processesOf(row)
    const hasProcesses = !batch && processes.running.length + processes.lost.length > 0

    return batch || ready.length > 0 || hasProcesses
      ? {
          items: kit => (
            <>
              {kind && (batch || ready.length > 0) && (
                <MoveItems
                  chats={chats}
                  kind={kind}
                  kit={kit}
                  onAct={moving => void act(moving, kind === 'open')}
                  ready={ready}
                />
              )}
              {hasProcesses && <ProcessItems kit={kit} processes={processes} row={row} />}
            </>
          ),
          only: batch
        }
      : undefined
  }

  return {
    extrasOf: (row: SessionInfo, now: number): SessionRowExtras => {
      const kind = kindOf(row)
      const names = namesOf(row)
      const pinned = isPinned(row)
      const processes = processesOf(row)

      const background = {
        failed: processes.news?.failed ? running.jobFailed : undefined,
        servers: serverLines(processes, Boolean(row.settled_at), running),
        trouble: processes.lost.length > 0
      }

      return {
        card: {
          line: (
            <CardLine
              background={background}
              move={kind && canMove(row) ? moveOf(row, kind) : undefined}
              names={names}
              now={now}
              pinned={pinned}
              row={row}
              saysSettled={searching && Boolean(row.settled_at)}
            />
          ),
          mark: <CardCells row={row} />,
          spoken: [...(pinned ? [t.sidebar.pinned] : []), ...spokenNames(names), ...spokenBackground(background)]
        },
        menu: menuOf(row, kind),
        onClick: event => selection.onRowClick(event, row),
        picked: selection.picking && kind ? selection.has(row) : undefined
      }
    },
    namesOf,
    selection
  }
}
