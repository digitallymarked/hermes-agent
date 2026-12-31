import type { MouseEvent } from 'react'

import server from '@/assets/inbox-server.svg'
import { type MenuKit, renderActionItem } from '@/components/ui/actions-menu'
import { Codicon } from '@/components/ui/codicon'
import { Tip } from '@/components/ui/tooltip'
import type { SessionInfo } from '@/hermes'
import { useI18n } from '@/i18n'
import { writeClipboardText } from '@/lib/clipboard'
import { openExternalLink } from '@/lib/external-open'
import { coarseElapsed } from '@/lib/time'
import {
  type ChatProcesses,
  dismissLostServer,
  type EndedProcess,
  endProcess,
  type RunningProcess,
  updateProcess
} from '@/store/running-processes'

import { type RunningCopy, useRunningCopy } from './running-copy'
import { settleServers, tellServerTrouble } from './settle-servers'

const MIB = 1024 * 1024

const memoryText = (bytes: number): string =>
  bytes >= 1024 * MIB ? `${(bytes / (1024 * MIB)).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / MIB))} MB`

/** The command without what hides it in a narrow place: the folder it runs in, and the way to its program. */
const shortCommand = (command: string): string =>
  command
    .trim()
    .split('\n')[0]
    .replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*/, '')
    .replace(/^(?:exec\s+)?\/\S*\/(?=\S)/, '')

const plainAddress = (address: string): string => address.replace(/^https?:\/\//, '').replace(/\/$/, '')
const isWeb = (address: null | string | undefined): address is string => /^https?:\/\//.test(address ?? '')

const nameOf = (process: { address?: null | string; command: string; label?: string }): string =>
  process.label || (process.address && plainAddress(process.address)) || shortCommand(process.command)

/** What it is, or what keeps it up although its chat is settled; and whose, where a run the chat launched started it. */
function standing({ helper, keep_running, kind, project_id, project_name }: RunningProcess, settled: boolean, copy: RunningCopy) {
  const shared = settled && kind === 'service' && project_id

  return [keep_running ? copy.kept : shared ? copy.shared(project_name || '') : copy[kind], helper && copy.by(helper)]
}

const lostText = (process: EndedProcess, copy: RunningCopy): string =>
  process.reason === 'gateway_stopped' ? copy.gone : copy.lost

/** What a chat has up beside its own work, a line each: its servers, what may be one, and kept servers that are gone.
 *  Jobs are not among them: they are the chat's work, and it is in Working for them. */
export function serverLines({ lost, running }: ChatProcesses, settled: boolean, copy: RunningCopy): string[] {
  return [
    ...running
      .filter(({ kind }) => kind !== 'job')
      .map(process =>
        [nameOf(process), process.label && process.address && plainAddress(process.address), ...standing(process, settled, copy)]
          .filter(Boolean)
          .join(' · ')
      ),
    ...lost.map(process => `${nameOf(process)} · ${lostText(process, copy)}`)
  ]
}

/** The icon lies over the card: a click on it is the card's. */
function clickCard({ ctrlKey, currentTarget, metaKey, shiftKey }: MouseEvent<HTMLElement>): void {
  currentTarget
    .closest('.portal-session-item')
    ?.querySelector('.portal-session-open')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true, ctrlKey, metaKey, shiftKey }))
}

/** The server on a card's line. The row's spoken name has the same lines. */
export function ServerMark({ lines, trouble }: { lines: readonly string[]; trouble: boolean }) {
  return (
    <Tip
      label={
        <span className="portal-inbox-server-tip">
          {lines.map((line, index) => (
            <span key={index}>{line}</span>
          ))}
        </span>
      }
    >
      <span
        aria-label={lines.join('; ')}
        className="portal-inbox-server"
        data-slot="server-mark"
        data-trouble={trouble ? '' : undefined}
        onClick={clickCard}
        role="img"
      >
        <span aria-hidden className="portal-inbox-robot" style={{ maskImage: `url("${server}")` }} />
      </span>
    </Tip>
  )
}

interface ItemsProps {
  kit: MenuKit
  processes: ChatProcesses
  row: SessionInfo
}

/** What a chat has running, in its menu: a submenu for each process. */
export function ProcessItems({ kit, processes: { lost, running }, row }: ItemsProps) {
  const copy = useRunningCopy()

  return (
    <>
      {running.map(process => (
        <ProcessMenu key={process.process_id} kit={kit} process={process} row={row} />
      ))}
      {lost.map(process =>
        renderActionItem(kit, {
          hint: lostText(process, copy),
          icon: 'close',
          key: process.event_id,
          label: `${copy.dismiss}: ${nameOf(process)}`,
          onSelect: () => dismissLostServer(process)
        })
      )}
    </>
  )
}

function ProcessMenu({ kit, process, row }: { kit: MenuKit; process: RunningProcess; row: SessionInfo }) {
  const copy = useRunningCopy()
  const { t } = useI18n()
  const { address, keep_running, kind, memory_bytes, project_name, started_at } = process
  const settled = Boolean(row.settled_at)
  const { unit, value } = coarseElapsed(Date.now() - started_at * 1000)
  const units = { day: t.sidebar.row.ageDay, hour: t.sidebar.row.ageHour, minute: t.sidebar.row.ageMin }

  const facts = [
    ...standing(process, settled, copy),
    settled && !keep_running ? null : project_name,
    unit === 'second' ? t.sidebar.row.ageNow : `${value}${units[unit]}`,
    memory_bytes && memoryText(memory_bytes)
  ].filter(Boolean)

  const change = async (what: Parameters<typeof updateProcess>[1]) => {
    if (!(await updateProcess(process, what))) {
      tellServerTrouble(copy.changeFailed, () => void change(what))
    } else if (what.keep_running === false && settled) {
      // Its chat is settled already: it goes the way the chat's other servers went.
      void settleServers([row], copy)
    }
  }

  const stop = async () => {
    if (!(await endProcess(process))) {
      tellServerTrouble(`${nameOf(process)}: ${copy.stopFailed(1)}`, () => void stop())
    }
  }

  return (
    <kit.Sub>
      <kit.SubTrigger data-process={process.process_id}>
        <span aria-hidden className="portal-inbox-robot portal-inbox-menu-server" style={{ maskImage: `url("${server}")` }} />
        <span className="portal-inbox-menu-name">{nameOf(process)}</span>
      </kit.SubTrigger>
      <kit.SubContent>
        <kit.Label className="portal-inbox-menu-note">{facts.join(' · ')}</kit.Label>
        {kind === 'service' && (
          <kit.Item
            aria-checked={keep_running}
            onSelect={() => void change({ keep_running: !keep_running })}
            role="menuitemcheckbox"
          >
            <Codicon className={keep_running ? undefined : 'invisible'} name="check" size="0.875rem" />
            <span>{copy.keep}</span>
          </kit.Item>
        )}
        {isWeb(address) &&
          renderActionItem(kit, {
            hint: plainAddress(address),
            icon: 'link-external',
            label: copy.open,
            onSelect: () => openExternalLink(address)
          })}
        {renderActionItem(kit, {
          icon: 'copy',
          label: copy.copyCommand,
          onSelect: () => void writeClipboardText(process.command)
        })}
        {kind !== 'service' &&
          renderActionItem(kit, { icon: 'server', label: copy.asService, onSelect: () => void change({ kind: 'service' }) })}
        {kind !== 'job' &&
          renderActionItem(kit, { icon: 'tools', label: copy.asJob, onSelect: () => void change({ kind: 'job' }) })}
        <kit.Separator />
        {renderActionItem(kit, { icon: 'debug-stop', label: copy.stop, onSelect: () => void stop() })}
      </kit.SubContent>
    </kit.Sub>
  )
}
