import { useStore } from '@nanostores/react'
import { type RefObject, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { RowButton } from '@/components/ui/row-button'
import { Tip } from '@/components/ui/tooltip'
import type { SessionInfo } from '@/hermes'
import { sessionTitle } from '@/lib/chat-runtime'
import { Check } from '@/lib/icons'
import { $chatProcesses } from '@/store/running-processes'
import { $settleEra } from '@/store/session-settled'

import type { SessionRowExtras } from '../session-row-extras'
import { sessionRowKey } from '../simplified-session-identity'
import type { useAgentSidebar } from '../use-agent-sidebar'
import { agentKey, sessionAgentKey } from '../use-simplified-agents'

import { useInboxCopy } from './inbox-copy'
import type { ProjectChoice } from './inbox-projects'
import { useRunningCopy } from './running-copy'
import { settleAndTell } from './settle-notice'
import { settleServers } from './settle-servers'
import { type PickKind, useInboxSelection } from './use-inbox-selection'
import type { InboxView } from './use-inbox-view'

type AgentSidebar = ReturnType<typeof useAgentSidebar>

/** The row that had the focus can leave its place with the chat: the focus goes on from there. */
const keepFocus = (from: number, list: HTMLElement | null) =>
  requestAnimationFrame(() => {
    if (document.activeElement === document.body) {
      const buttons = document.querySelectorAll<HTMLElement>('.portal-inbox .portal-session-open')
      ;(buttons[Math.min(from, buttons.length - 1)] ?? list)?.focus({ preventScroll: true })
    }
  })

const placeOf = (row: SessionInfo) =>
  Math.max(
    0,
    [...document.querySelectorAll('.portal-inbox .portal-session-item')].findIndex(
      item => item.getAttribute('data-session-key') === sessionRowKey(row)
    )
  )

function SettleButton({ kind, onAct, row }: { kind: PickKind; onAct: () => void; row: SessionInfo }) {
  const copy = useInboxCopy()
  const verb = kind === 'settled' ? copy.reopen : copy.settle

  return (
    <Tip label={verb}>
      <Button
        aria-label={`${verb}: ${sessionTitle(row)}`}
        className="portal-row-action portal-row-settle"
        // The second click of a double-click can fall on the chat that took this one's place.
        onClick={event => event.detail < 2 && onAct()}
        size="icon-xs"
        variant="ghost"
      >
        {kind === 'settled' ? <Codicon aria-hidden name="discard" size="0.875rem" /> : <Check aria-hidden />}
      </Button>
    </Tip>
  )
}

interface RowDetailProps {
  agent: string | undefined
  failed: boolean
  onProject: (key: string) => void
  project: ProjectChoice | undefined
  servers: number
  settled: boolean
}

function RowDetail({ agent, failed, onProject, project, servers, settled }: RowDetailProps) {
  const copy = useInboxCopy()
  const running = useRunningCopy()

  return (
    <div className="portal-inbox-detail" data-slot="inbox-detail">
      {failed && <span className="portal-inbox-failed">{running.jobFailed}</span>}
      {settled && <span>{copy.settled}</span>}
      {project && (
        <RowButton
          aria-label={`${copy.showProject}: ${project.name}`}
          className="portal-inbox-project"
          onClick={() => onProject(project.key)}
        >
          {project.name}
        </RowButton>
      )}
      {agent && <span className="truncate">{agent}</span>}
      {servers > 0 && <span data-slot="server-count">{running.servers(servers)}</span>}
    </div>
  )
}

/** Picking chats, settling and reopening them, and what each row shows for it. */
export function useInboxActions(
  { agents, query, showArchived }: AgentSidebar,
  view: InboxView,
  list: RefObject<HTMLElement | null>,
  refresh: () => void
) {
  const { chosen, kindOf, projects, searching, setProjectKey, shown } = view
  const copy = useInboxCopy()
  const running = useRunningCopy()
  const processesOf = useStore($chatProcesses)
  const era = useStore($settleEra)
  const [busy, setBusy] = useState(false)

  const selection = useInboxSelection({
    kindOf,
    rows: shown,
    scope: [era, chosen?.key, query.trim(), showArchived].join('\n')
  })

  const act = async (chats: readonly SessionInfo[], settled: boolean) => {
    const at = placeOf(chats[0])
    setBusy(true)

    try {
      const { moved, refused } = await settleAndTell(chats, settled, { era, inProject: Boolean(chosen) }, { copy, refresh })

      if (settled && moved.length > 0) {
        void settleServers(moved.map(({ row }) => row), running)
      }

      const failed = refused.filter(({ why }) => why === 'failed').map(({ row }) => row)
      selection.drop(chats.filter(row => !failed.includes(row)))
      keepFocus(at, list.current)

      return failed.length
    } finally {
      setBusy(false)
    }
  }

  const machines = new Set(agents.agents.map(agent => agent.gateway)).size

  // Named only where there are several.
  const agentNames = new Map(
    (agents.agents.length > 1 ? agents.agents : []).map(agent => [
      agentKey(agent),
      machines > 1 ? `${agent.label} · ${agent.gateway}` : agent.label
    ])
  )

  const detailOf = (row: SessionInfo) => {
    const project = chosen ? undefined : projects.get(sessionRowKey(row))
    const agent = agentNames.get(sessionAgentKey(row, agents.owner))
    const settled = searching && Boolean(row.settled_at)

    const { news, servers } = processesOf(row)
    const failed = Boolean(news?.failed)

    return (
      (project || agent || settled || failed || servers > 0) && (
        <RowDetail
          agent={agent}
          failed={failed}
          onProject={setProjectKey}
          project={project}
          servers={servers}
          settled={settled}
        />
      )
    )
  }

  return {
    actOnPicks: async () => {
      if ((await act(selection.chats, selection.kind === 'open')) === 0) {
        selection.clear()
      }
    },
    busy,
    extrasOf: (row: SessionInfo): SessionRowExtras => {
      const kind = kindOf(row)

      return {
        action: kind && !selection.picking && <SettleButton kind={kind} onAct={() => void act([row], kind === 'open')} row={row} />,
        detail: detailOf(row),
        onClick: event => selection.onRowClick(event, row),
        picked: selection.picking && kind ? selection.has(row) : undefined
      }
    },
    selection
  }
}
