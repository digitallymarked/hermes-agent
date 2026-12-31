import { useStore } from '@nanostores/react'

import { ActionsMenu, type MenuKit, renderActionItem } from '@/components/ui/actions-menu'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { RowButton } from '@/components/ui/row-button'
import { Tip } from '@/components/ui/tooltip'
import type { SessionInfo } from '@/hermes'
import { useI18n } from '@/i18n'
import { sessionTitle } from '@/lib/chat-runtime'
import { openExternalLink } from '@/lib/external-open'
import { MoreHorizontal } from '@/lib/icons'
import { coarseElapsed } from '@/lib/time'
import { $runningShelfOpen } from '@/store/inbox-view'
import {
  $lostServers,
  $runningNotice,
  $runningProcesses,
  dismissLostServer,
  type EndedProcess,
  endProcess,
  processChatKey,
  type RunningProcess,
  sayRunning,
  sessionChatKeys,
  updateProcess
} from '@/store/running-processes'

import { PortalSectionHeader } from '../portal/portal-section-header'

import { type RunningCopy, useRunningCopy } from './running-copy'

const MIB = 1024 * 1024

const memoryText = (bytes: number): string =>
  bytes >= 1024 * MIB ? `${(bytes / (1024 * MIB)).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / MIB))} MB`

/** The command without what hides it in a narrow list: the folder it runs in, and the way to its program. */
const nameOf = (command: string): string =>
  command
    .trim()
    .split('\n')[0]
    .replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*/, '')
    .replace(/^(?:exec\s+)?\/\S*\/(?=\S)/, '')

/** What sets this process apart from one that simply stops with its chat. */
function standing(process: RunningProcess, settled: boolean, copy: RunningCopy): null | string {
  if (process.keep_running) {
    return copy.kept
  }

  return settled && process.kind === 'service' && process.project_id ? copy.shared(process.project_name || '') : null
}

interface RowProps {
  onOpenChat: (id: string, row?: SessionInfo) => void
  process: RunningProcess
  /** The process's chat, where the sidebar has it. */
  row: SessionInfo | undefined
}

function RunningRow({ onOpenChat, process, row }: RowProps) {
  const copy = useRunningCopy()
  const { t } = useI18n()
  const { address, kind, keep_running, memory_bytes, project_name, session_id, session_title } = process
  const name = nameOf(process.command)
  const { unit, value } = coarseElapsed(Date.now() - process.started_at * 1000)
  const units = { day: t.sidebar.row.ageDay, hour: t.sidebar.row.ageHour, minute: t.sidebar.row.ageMin }
  const mark = standing(process, Boolean(row?.settled_at), copy)

  const facts = [
    mark ?? copy[kind],
    mark && row?.settled_at && !keep_running ? null : project_name,
    unit === 'second' ? t.sidebar.row.ageNow : `${value}${units[unit]}`,
    memory_bytes && memoryText(memory_bytes)
  ].filter(Boolean)

  const change = (what: Parameters<typeof updateProcess>[1]) => async () => {
    if (!(await updateProcess(process, what))) {
      sayRunning({ message: copy.changeFailed, trouble: true })
    }
  }

  const stop = async () => {
    if (!(await endProcess(process))) {
      sayRunning({ message: copy.stopFailed(1), trouble: true })
    }
  }

  const items = (kit: MenuKit) => (
    <>
      {address && renderActionItem(kit, { icon: 'link-external', label: copy.open, onSelect: () => openExternalLink(address) })}
      {kind === 'service' &&
        renderActionItem(kit, {
          icon: keep_running ? 'pinned' : 'pin',
          label: keep_running ? copy.unkeep : copy.keep,
          onSelect: change({ keep_running: !keep_running })
        })}
      {kind !== 'service' && renderActionItem(kit, { icon: 'server', label: copy.asService, onSelect: change({ kind: 'service' }) })}
      {kind !== 'job' && renderActionItem(kit, { icon: 'tools', label: copy.asJob, onSelect: change({ kind: 'job' }) })}
    </>
  )

  return (
    <li className="portal-running-row" data-kind={kind} data-slot="running-process">
      <div className="portal-running-text">
        <Tip label={process.command}>
          <span className="portal-running-name">{name}</span>
        </Tip>
        {address && (
          <RowButton className="portal-running-link" onClick={() => openExternalLink(address)}>
            {address.replace(/^https?:\/\//, '').replace(/\/$/, '')}
          </RowButton>
        )}
        {session_id ? (
          <RowButton className="portal-running-link" onClick={() => onOpenChat(session_id, row)}>
            {row ? sessionTitle(row) : session_title || session_id}
          </RowButton>
        ) : (
          <span className="portal-running-meta">{copy.noChat}</span>
        )}
        <span className="portal-running-meta">{facts.join(' · ')}</span>
      </div>
      <ActionsMenu ariaLabel={copy.actions} items={items}>
        <Button aria-label={`${copy.actions}: ${name}`} size="icon-xs" variant="ghost">
          <MoreHorizontal aria-hidden />
        </Button>
      </ActionsMenu>
      <Tip label={copy.stop}>
        <Button aria-label={`${copy.stop}: ${name}`} onClick={() => void stop()} size="icon-xs" variant="ghost">
          <Codicon aria-hidden name="debug-stop" size="0.875rem" />
        </Button>
      </Tip>
    </li>
  )
}

function LostRow({ server }: { server: EndedProcess }) {
  const copy = useRunningCopy()
  const name = nameOf(server.command)

  return (
    <li className="portal-running-row" data-lost="" data-slot="lost-server">
      <div className="portal-running-text">
        <span className="portal-running-name">{name}</span>
        <span className="portal-running-meta">{server.reason === 'gateway_stopped' ? copy.gone : copy.lost}</span>
      </div>
      <Tip label={copy.dismiss}>
        <Button
          aria-label={`${copy.dismiss}: ${name}`}
          onClick={() => dismissLostServer(server)}
          size="icon-xs"
          variant="ghost"
        >
          <Codicon aria-hidden name="close" size="0.875rem" />
        </Button>
      </Tip>
    </li>
  )
}

/** Everything running in the background, whichever chat started it, folded to a count. Nothing where nothing runs, and
 *  with a gateway that does not tell. */
export function RunningDock({ onOpenChat, rows }: { onOpenChat: RowProps['onOpenChat']; rows: readonly SessionInfo[] }) {
  const copy = useRunningCopy()
  const open = useStore($runningShelfOpen)
  const processes = useStore($runningProcesses)
  const lost = useStore($lostServers)
  const notice = useStore($runningNotice)
  const count = processes.length + lost.length

  if (count === 0 && !notice) {
    return null
  }

  const rowOf = new Map(open ? rows.flatMap(row => sessionChatKeys(row).map(key => [key, row] as const)) : [])

  return (
    <section aria-label={copy.running} className="portal-inbox-dock" data-slot="running-shelf">
      {count > 0 && (
        <PortalSectionHeader
          count={count}
          label={copy.running}
          onToggle={() => $runningShelfOpen.set(!open)}
          open={open}
        />
      )}
      {notice && (
        <p className="portal-running-notice" data-trouble={notice.trouble ? '' : undefined} role="status">
          {notice.message}
        </p>
      )}
      {open && count > 0 && (
        <ul className="portal-running-list">
          {processes.map(process => (
            <RunningRow
              key={process.process_id}
              onOpenChat={onOpenChat}
              process={process}
              row={rowOf.get(processChatKey(process) ?? '')}
            />
          ))}
          {lost.map(server => (
            <LostRow key={server.event_id} server={server} />
          ))}
        </ul>
      )}
    </section>
  )
}
