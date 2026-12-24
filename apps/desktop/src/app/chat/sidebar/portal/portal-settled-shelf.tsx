import { useStore } from '@nanostores/react'
import { type ComponentProps, useEffect, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { RowButton } from '@/components/ui/row-button'
import { Tip } from '@/components/ui/tooltip'
import type { SessionInfo } from '@/hermes'
import { useI18n } from '@/i18n'
import { CheckCircle2, ChevronDown, ChevronRight } from '@/lib/icons'
import { $sessionsChangeTick } from '@/store/live-sync'
import { notifyError } from '@/store/notifications'
import { portalProjectCacheKey } from '@/store/portal-projects'
import { $sessionListProfileScope } from '@/store/profile'
import { chatsSettledWithProject, type SettledProject } from '@/store/project-settled'
import { $gatewayState, $sessions } from '@/store/session'
import {
  $settledHasMore,
  $settledShelfOpen,
  loadMoreSettledSessions,
  loadSettledSessions
} from '@/store/session-settled'

import { FocusedSessionList } from '../focused-session-list'
import { drawableProjectIcon } from '../projects/project-appearance'

import { usePortalSettleCopy } from './portal-settle-copy'
import { reopenProject } from './settle-actions'

/** A burst of list changes reads the shelf once. */
const RELOAD_DELAY_MS = 400

/** Keep the shelf current: chats settled or brought back by any window arrive as list changes. */
function useSettledShelfSync() {
  const scope = useStore($sessionListProfileScope)
  const gatewayState = useStore($gatewayState)
  const sessions = useStore($sessions)
  const changeTick = useStore($sessionsChangeTick)

  useEffect(() => {
    if (gatewayState !== 'open') {
      return
    }

    const timer = window.setTimeout(() => void loadSettledSessions(), RELOAD_DELAY_MS)

    return () => window.clearTimeout(timer)
  }, [changeTick, gatewayState, scope, sessions])
}

type SessionListProps = Omit<ComponentProps<typeof FocusedSessionList>, 'sessions'>

/** A settled folder: the same row it has under its agent, with Reopen as its one action. */
function SettledProjectRow({ list, settled }: { list: SessionListProps; settled: SettledProject }) {
  const { owner, project, sessions } = settled
  const { t } = useI18n()
  const copy = usePortalSettleCopy()
  const [open, setOpen] = useState(false)
  const [reopening, setReopening] = useState(false)
  const reopenLabel = `${copy.reopen}: ${project.name}`

  const reopen = async () => {
    setReopening(true)

    try {
      await reopenProject(owner, project, chatsSettledWithProject(settled), copy)
    } catch (error) {
      notifyError(error, t.errors.genericFailure)
    } finally {
      setReopening(false)
    }
  }

  return (
    <div className="portal-project-group" data-open={open || undefined} data-slot="settled-project">
      <div className="portal-project-item">
        <button
          aria-expanded={open}
          className="portal-project-row"
          onClick={() => setOpen(current => !current)}
          type="button"
        >
          <Codicon
            aria-hidden
            className="portal-project-icon"
            name={drawableProjectIcon(project.icon) ?? 'folder'}
            size="0.875rem"
            style={project.color ? { color: project.color } : undefined}
          />
          <span className="portal-project-name">{project.name}</span>
          <span className="portal-project-count">{sessions.length}</span>
          <ChevronRight aria-hidden className="portal-project-chevron" />
        </button>
        <div className="portal-project-actions">
          <Tip label={copy.reopen}>
            <Button
              aria-label={reopenLabel}
              className="portal-project-action-btn"
              disabled={reopening}
              onClick={() => void reopen()}
              size="icon-xs"
              variant="ghost"
            >
              <Codicon aria-hidden name="discard" size="0.875rem" />
            </Button>
          </Tip>
        </div>
      </div>
      {open && sessions.length > 0 && (
        <div className="portal-project-chats">
          <FocusedSessionList {...list} sessions={sessions} />
        </div>
      )}
    </div>
  )
}

type PortalSettledShelfProps = SessionListProps & {
  hidden: boolean
  /** Show the rows whatever the fold: they are all the list has for what it is narrowed to. */
  unfolded?: boolean
  projects: SettledProject[]
  /** Settled chats outside those projects. */
  sessions: SessionInfo[]
}

/** The sidebar's footer drawer of settled projects and chats: always in reach, folded by default. */
export function PortalSettledShelf({ hidden, projects, sessions, unfolded, ...list }: PortalSettledShelfProps) {
  const { t } = useI18n()
  const copy = usePortalSettleCopy()
  const open = useStore($settledShelfOpen) || Boolean(unfolded)
  const hasMore = useStore($settledHasMore)
  const [loadingMore, setLoadingMore] = useState(false)
  useSettledShelfSync()

  if (hidden || (projects.length + sessions.length === 0 && !hasMore)) {
    return null
  }

  return (
    <section aria-label={copy.settled} className="portal-settled-shelf" data-slot="settled-shelf">
      <RowButton aria-expanded={open} className="portal-hidden-heading" onClick={() => $settledShelfOpen.set(!open)}>
        <CheckCircle2 aria-hidden />
        <span className="min-w-0 flex-1 truncate text-start">{copy.settled}</span>
        <span className="portal-hidden-count">{projects.length + sessions.length}</span>
        {open ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
      </RowButton>
      {open &&
        projects.map(settled => (
          <SettledProjectRow
            key={portalProjectCacheKey(settled.owner, settled.project.id)}
            list={list}
            settled={settled}
          />
        ))}
      {open && sessions.length > 0 && <FocusedSessionList {...list} sessions={sessions} />}
      {open && hasMore && (
        <RowButton
          aria-busy={loadingMore || undefined}
          className="portal-session-more"
          data-load-more=""
          disabled={loadingMore}
          onClick={() => {
            setLoadingMore(true)
            void loadMoreSettledSessions().finally(() => setLoadingMore(false))
          }}
        >
          {loadingMore ? t.sidebar.loading : t.sidebar.loadMore}
        </RowButton>
      )}
    </section>
  )
}
