import type { MouseEvent } from 'react'

import server from '@/assets/inbox-server.svg'
import { Tip } from '@/components/ui/tooltip'
import type { RunningProcess } from '@/store/running-processes'

import type { RunningCopy } from './running-copy'

/** The command without what hides it in a narrow place: the folder it runs in, and the way to its program. */
const shortCommand = (command: string): string =>
  command
    .trim()
    .split('\n')[0]
    .replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*/, '')
    .replace(/^(?:exec\s+)?\/\S*\/(?=\S)/, '')

const plainAddress = (address: null | string | undefined): string =>
  (address ?? '').replace(/^https?:\/\//, '').replace(/\/$/, '')

/** What a chat has running in the background, a line each: its name, where it answers, what it is, and whose it is where
 *  a run the chat launched started it. A settled chat's server that is still up is up for its project. */
export function processLines(running: readonly RunningProcess[], settled: boolean, copy: RunningCopy): string[] {
  return running.map(({ address, command, helper, kind, label, project_id, project_name }) => {
    const shared = settled && kind === 'service' && project_id

    return [
      label || plainAddress(address) || shortCommand(command),
      label && plainAddress(address),
      shared ? copy.shared(project_name || '') : copy[kind],
      helper && copy.by(helper)
    ]
      .filter(Boolean)
      .join(' · ')
  })
}

export const spokenProcesses = (lines: readonly string[], copy: RunningCopy): string[] =>
  lines.length > 0 ? [`${copy.count(lines.length)}: ${lines.join('; ')}`] : []

/** The mark lies over the card: a click on it is the card's. */
function clickCard({ ctrlKey, currentTarget, metaKey, shiftKey }: MouseEvent<HTMLElement>): void {
  currentTarget
    .closest('.portal-session-item')
    ?.querySelector('.portal-session-open')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true, ctrlKey, metaKey, shiftKey }))
}

/** How many background processes a chat has; its tip names them, and so does the row's spoken name. */
export function ProcessMark({ copy, lines }: { copy: RunningCopy; lines: readonly string[] }) {
  if (lines.length === 0) {
    return null
  }

  return (
    <Tip
      label={
        <span className="portal-inbox-process-tip">
          <span>{copy.count(lines.length)}</span>
          {lines.map((line, index) => (
            <span key={index}>{line}</span>
          ))}
        </span>
      }
    >
      <span
        aria-label={spokenProcesses(lines, copy)[0]}
        className="portal-inbox-processes"
        data-slot="process-mark"
        onClick={clickCard}
        role="img"
      >
        <span aria-hidden className="portal-inbox-robot" style={{ maskImage: `url("${server}")` }} />
        <span aria-hidden>{lines.length}</span>
      </span>
    </Tip>
  )
}
