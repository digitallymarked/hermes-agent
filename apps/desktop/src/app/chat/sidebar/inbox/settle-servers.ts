import type { ProcessSettleResult } from '@hermes/shared'
import { atom } from 'nanostores'

import type { SessionInfo } from '@/hermes'
import { translateNow } from '@/i18n'
import { askForRosterRead } from '@/store/live-work-roster'
import { dismissNotification, notify } from '@/store/notifications'
import {
  $runningProcesses,
  askProcesses,
  connectionOf,
  dropProcesses,
  processChatKey,
  processSources,
  sessionChatKeys
} from '@/store/running-processes'
import { $settledRecords, $settleMarks, holdsPin, type SettledRecord } from '@/store/session-settled'

import { sessionOwnerKey } from '../simplified-session-identity'

import type { RunningCopy } from './running-copy'

const NOTICE = 'inbox-servers'

/** What the last settle did to servers, for a screen reader: on screen, the chats' own marks show it. */
export const $serversSaid = atom('')

/** Something about a server did not work: it stays on screen, with a way to try again. */
export function tellServerTrouble(message: string, retry: () => void): void {
  notify({ action: { label: translateNow('common.retry'), onClick: retry }, id: NOTICE, kind: 'warning', message })
}

interface SettleReport extends Required<ProcessSettleResult> {
  /** The gateway did not answer: nothing is known to have stopped. */
  unanswered: boolean
}

/** Tell the gateway which chats were just settled, so that it stops the servers nobody needs. It is sent every settle on
 *  record, as they stand now: a chat reopened or written to meanwhile is not among them, and it counts whatever it is not
 *  told of as open. Null where there was nobody to ask. */
async function stopSettledServers(rows: readonly SessionInfo[]): Promise<null | SettleReport> {
  const settled = Object.values($settledRecords.get())
  const report: SettleReport = { failed: [], kept: [], stopped: [], unanswered: false }
  let asked = false

  for (const source of processSources()) {
    const here = (row: SessionInfo) => JSON.parse(sessionOwnerKey(row))[0] === (connectionOf(source.connectionId) ?? 'local')
    const marks = settled.filter(({ row }) => here(row))
    const still = new Set(marks.flatMap(({ row }) => sessionChatKeys(row)))

    const chats = rows.filter(
      row => here(row) && (row.profile?.trim() || 'default') === source.profile && sessionChatKeys(row).some(key => still.has(key))
    )

    if (chats.length === 0) {
      continue
    }

    asked = true

    try {
      const answer = await askProcesses<ProcessSettleResult>(source, 'process.settle', {
        session_ids: chats.map(({ id }) => id),
        settled: marks.map(markOf)
      })

      report.stopped.push(...(answer.stopped ?? []))
      report.kept.push(...(answer.kept ?? []))
      report.failed.push(...(answer.failed ?? []))
      dropProcesses(source, (answer.stopped ?? []).map(({ process_id }) => process_id))
    } catch {
      // Only news where there was something to stop.
      report.unanswered ||= $runningProcesses
        .get()
        .some(process => process.kind === 'service' && chats.some(row => sessionChatKeys(row).includes(processChatKey(process) ?? '')))
    }
  }

  if (asked) {
    askForRosterRead()
  }

  return asked ? report : null
}

const markOf = ({ active, count, row }: SettledRecord) => ({
  last_active: active,
  message_count: count,
  profile: row.profile?.trim() || 'default',
  session_ids: [...new Set([row.id, row._lineage_root_id, ...(row._lineage_ids ?? [])])].filter(Boolean),
  // Its pin was taken off here only: the gateway still holds it, and would count the chat as open.
  ...(holdsPin(row, $settleMarks.get()) ? {} : { unpinned: true })
})

function words({ failed, kept, stopped, unanswered }: SettleReport, copy: RunningCopy): string {
  const projects = new Map<string, { chats: number; servers: number }>()

  for (const { open_chats = 0, project_name = '', reason } of kept) {
    if (reason === 'project') {
      projects.set(project_name, { chats: open_chats, servers: (projects.get(project_name)?.servers ?? 0) + 1 })
    }
  }

  const left = kept.filter(({ reason }) => reason === 'unconfirmed' || reason === 'chat_open').length

  return [
    stopped.length > 0 && copy.stopped(stopped.length),
    ...[...projects].map(([name, { chats, servers }]) => copy.keptProject(servers, chats, name)),
    left > 0 && copy.left(left),
    failed.length > 0 && copy.stopFailed(failed.length),
    unanswered && copy.unanswered
  ]
    .filter(Boolean)
    .join(' ')
}

/** After a settle: stop the servers nobody needs any more. The settle itself stands whatever comes of this. */
export async function settleServers(rows: readonly SessionInfo[], copy: RunningCopy): Promise<void> {
  const report = await stopSettledServers(rows)
  const message = report && words(report, copy)

  if (!message) {
    return
  }

  $serversSaid.set(message)

  // Left up by the project or by the user is as it should be; anything else is for the user to know.
  if (report.failed.length > 0 || report.unanswered || report.kept.some(({ reason }) => reason === 'unconfirmed')) {
    tellServerTrouble(message, () => void settleServers(rows, copy))
  } else {
    dismissNotification(NOTICE)
  }
}
