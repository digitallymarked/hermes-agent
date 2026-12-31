import { useStore } from '@nanostores/react'
import type { CSSProperties, MouseEvent, ReactNode } from 'react'

import robot from '@/assets/figma-rail-robot.svg'
import { AgentOrb } from '@/components/ui/agent-orb'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import type { SessionInfo } from '@/hermes'
import { useI18n } from '@/i18n'
import { sessionTitle } from '@/lib/chat-runtime'
import { Check, Monitor, Pin } from '@/lib/icons'
import { messagingSessionSource } from '@/lib/session-source'
import { useStoreSelector, useStoresSelector } from '@/lib/use-session-slice'
import { $interfaceMode } from '@/store/interface-mode'
import { $projectOwnerBySessionId, $projects } from '@/store/projects'
import { $sessionColorById, $sessionColorOverrides, sessionColorFor } from '@/store/session-color'
import { $sessionDotStateById, type SessionDotState, showsRunningArc } from '@/store/session-dot-state'
import { $sessionSubagentSummaryById } from '@/store/session-subagent-summary'
import { $unreadWriteGuard, guardedUnread } from '@/store/session-unread-remote'

import { buildRowStatusSegments, rowRunningStatusText } from '../portal/portal-row-indicator'
import { formatRowAge, SessionSourceBadge } from '../simplified-session-list'

import { ServerMark } from './chat-processes'
import { useInboxCopy } from './inbox-copy'
import type { PickKind } from './use-inbox-selection'

/** Whose card it is, and where its chat lives. */
export interface CardNames {
  agent: { connectionId: null | string; label: string; profile: string }
  /** Another computer than this one. */
  computer?: string
  project?: string
}

export const spokenNames = ({ agent, computer, project }: CardNames): string[] =>
  [agent.label, project, computer].filter(name => name !== undefined)

/** What a chat has in the background, in words: a job that failed, and a line for each server. */
export interface CardBackground {
  failed?: string
  servers: readonly string[]
  /** A server that was to be kept is gone. */
  trouble: boolean
}

export const spokenBackground = ({ failed, servers }: CardBackground): string[] =>
  [failed, ...servers].filter(text => text !== undefined)

/** What a chat's cells and its status say of it. A settled chat has nothing more to say. */
function useCardState(row: SessionInfo) {
  const unread = useStoreSelector($unreadWriteGuard, guard => guardedUnread(row, guard.get(row.id)))
  const dot = useStoreSelector($sessionDotStateById, states => states[row.id] ?? (unread ? 'unread' : 'idle'))
  const subagents = useStoreSelector($sessionSubagentSummaryById, map => map[row.id]?.activeCount ?? 0)
  const running = showsRunningArc(dot)
  const state: SessionDotState = row.settled_at && !running && dot !== 'needs-input' ? 'idle' : dot

  return { running, state, subagents: running ? subagents : 0 }
}

const MAX_SUBAGENT_CELLS = 3
const WORKING_CELLS = 3

type CellsKind = 'both' | 'draft' | 'idle' | 'needs-input' | 'reply' | 'subagents' | 'unread'

interface CellsProps {
  color?: null | string
  hollow?: number
  kind: CellsKind
  solid?: number
}

const Cells = ({ color, hollow = 0, kind, solid = 0 }: CellsProps) => (
  <span aria-hidden="true" className="portal-inbox-cells" data-kind={kind}>
    {Array.from({ length: solid }, (_, index) => (
      <i
        data-cell="solid"
        key={`solid-${index}`}
        style={{ '--cell': index, ...(color ? { background: color } : {}) } as CSSProperties}
      />
    ))}
    {Array.from({ length: hollow }, (_, index) => (
      <i data-cell="hollow" key={`hollow-${index}`} style={{ '--cell': index } as CSSProperties} />
    ))}
  </span>
)

/** The mark beside a card, in square cells: solid for its agent, hollow for each subagent. */
export function CardCells({ row }: { row: SessionInfo }) {
  const { running, state, subagents } = useCardState(row)

  const color = useStoresSelector(
    [$sessionColorById, $projects, $projectOwnerBySessionId, $sessionColorOverrides],
    () => sessionColorFor(row)
  )

  const hollow = Math.min(subagents, MAX_SUBAGENT_CELLS)

  if (state === 'delegating') {
    return <Cells hollow={Math.max(hollow, 1)} kind="subagents" />
  }

  if (running) {
    return hollow > 0 ? <Cells hollow={hollow} kind="both" solid={1} /> : <Cells kind="reply" solid={WORKING_CELLS} />
  }

  if (state === 'needs-input' || state === 'unread') {
    return <Cells kind={state} solid={1} />
  }

  return color ? <Cells color={color} kind="idle" solid={1} /> : null
}

export const DraftCells = () => <Cells hollow={1} kind="draft" />

function CardStatus({ now, row }: { now: number; row: SessionInfo }) {
  const { t } = useI18n()
  const mode = useStore($interfaceMode)
  const { running, state, subagents } = useCardState(row)
  const { absolute, age, iso } = formatRowAge(row, now, t)

  if (subagents > 0) {
    return (
      <span
        className="portal-inbox-status"
        data-tone="brand"
        title={rowRunningStatusText(state, subagents, mode, t.sidebar.row) ?? undefined}
      >
        <span aria-hidden className="portal-inbox-robot" style={{ maskImage: `url("${robot}")` }} />
        {subagents}
      </span>
    )
  }

  const [{ text, tone }] = buildRowStatusSegments(state, 0, mode, age, t.sidebar.row)

  return running || state === 'needs-input' ? (
    <span className="portal-inbox-status" data-tone={tone}>
      {text}
    </span>
  ) : (
    <time
      aria-label={`${age}, ${absolute}`}
      className="portal-inbox-status"
      data-tone={state === 'unread' ? 'ink' : tone}
      dateTime={iso}
      title={absolute}
    >
      {text}
    </time>
  )
}

/** Agent, project and computer, each behind its icon. */
export function CardNameList({ children, names }: { children?: ReactNode; names: CardNames }) {
  const { agent, computer, project } = names

  return (
    <span className="portal-inbox-names">
      {children}
      <span className="portal-inbox-name">
        <AgentOrb connectionId={agent.connectionId} profile={agent.profile} size={14} />
        <span>{agent.label}</span>
      </span>
      {project && (
        <span className="portal-inbox-name">
          <span aria-hidden className="portal-inbox-icon" data-icon="folder">
            <Codicon name="folder" size="0.8125rem" />
          </span>
          <span>{project}</span>
        </span>
      )}
      {computer && (
        <span className="portal-inbox-name">
          <span aria-hidden className="portal-inbox-icon" data-icon="monitor">
            <Monitor />
          </span>
          <span>{computer}</span>
        </span>
      )}
    </span>
  )
}

interface MoveButtonProps {
  disabled: boolean
  kind: PickKind
  onClick: (event: MouseEvent<HTMLElement>) => void
  row: SessionInfo
}

/** Settle or Reopen, in the place of the time while the card is under the pointer or has the focus. */
function MoveButton({ disabled, kind, onClick, row }: MoveButtonProps) {
  const copy = useInboxCopy()
  const verb = kind === 'settled' ? copy.reopen : copy.settle

  return (
    <Button
      aria-label={`${verb}: ${sessionTitle(row)}`}
      className="portal-inbox-move"
      disabled={disabled}
      onClick={onClick}
      size="xs"
      variant="ghost"
    >
      {kind === 'settled' ? <Codicon aria-hidden name="discard" size="0.75rem" /> : <Check aria-hidden />}
      <span>{verb}</span>
    </Button>
  )
}

interface CardLineProps {
  background: CardBackground
  /** What the card offers in the place of its time, if it can be settled or reopened. */
  move?: Omit<MoveButtonProps, 'row'>
  names: CardNames
  now: number
  pinned: boolean
  row: SessionInfo
  /** Say that the chat is settled, where settled and open ones are listed together. */
  saysSettled: boolean
}

/** The line over a card's title. */
export function CardLine({ background, move, names, now, pinned, row, saysSettled }: CardLineProps) {
  const copy = useInboxCopy()
  const source = messagingSessionSource(row.source)

  return (
    <div className="portal-inbox-line">
      <CardNameList names={names}>
        {pinned && (
          <span aria-hidden className="portal-inbox-icon" data-icon="pin">
            <Pin />
          </span>
        )}
        {saysSettled && <span>{copy.settled}</span>}
      </CardNameList>
      {background.failed && <span className="portal-inbox-fact portal-inbox-failed">{background.failed}</span>}
      {background.servers.length > 0 && <ServerMark lines={background.servers} trouble={background.trouble} />}
      {source && <SessionSourceBadge source={source} />}
      <span className="portal-inbox-slot">
        <CardStatus now={now} row={row} />
        {move && <MoveButton {...move} row={row} />}
      </span>
    </div>
  )
}
