import { useStore } from '@nanostores/react'
import { useEffect, useMemo } from 'react'

import { requestComposerFocus } from '@/app/chat/composer/focus'
import { $workspaceIsPage } from '@/app/routes'
import { ActionsContextMenu, type MenuKit, renderActionItem } from '@/components/ui/actions-menu'
import { Button } from '@/components/ui/button'
import { RowButton } from '@/components/ui/row-button'
import { OverflowTip, Tip } from '@/components/ui/tooltip'
import type { SessionInfo } from '@/hermes'
import { useI18n } from '@/i18n'
import { sessionTitle } from '@/lib/chat-runtime'
import { Pencil, X } from '@/lib/icons'
import { useStoreSelector } from '@/lib/use-session-slice'
import { $composerAttachments, $freshDraftKey, $heldDrafts, isFreshDraftScope } from '@/store/composer'
import { $draftChoices, discardDraft, keepDraftChoices, prepareDraft, showsNewChat } from '@/store/inbox-drafts'
import { $newChatShown } from '@/store/launch-restore'
import { requestFreshSession } from '@/store/profile'
import { $selectedStoredSessionId } from '@/store/session'
import { $focusedStoredSessionId } from '@/store/session-focus'
import { $sessionTiles, closeSessionTile, reopenSessionTile } from '@/store/session-states'

import { NEW_SESSION_DRAFT_ID, openProvisionalChat, useProvisionalChats } from '../provisional-chats'
import { startSimplifiedAgentSession } from '../simplified-new-session-model'
import { sessionRowKey } from '../simplified-session-identity'

import { CardNameList, type CardNames, DraftCells, spokenNames } from './inbox-card'
import { useInboxCopy } from './inbox-copy'
import { focusPast } from './inbox-focus'
import { noteUndo } from './settle-notice'

/** A chat with nothing in it: a tab of its own that nothing was sent from. A gateway can list it like any other. */
export const isUnsent = (row: SessionInfo): boolean =>
  row.message_count === 0 && row.tool_call_count === 0 && !row.title?.trim() && !row.preview?.trim()

/** The new chats that hold something unsent, as rows: those of the main chat, and the ones in tabs of their own, of
 *  which `listed` are those that the gateway lists. */
export function useInboxDrafts(listed: readonly SessionInfo[]): SessionInfo[] {
  const held = useStore($heldDrafts)
  const choices = useStore($draftChoices)
  const provisional = useProvisionalChats()
  const { t } = useI18n()
  const untitled = t.sidebar.row.untitledPlaceholder
  const current = useStore($freshDraftKey)
  const inNewChat = useStore($newChatShown)
  const selected = useStoreSelector($selectedStoredSessionId, id => id !== null)
  // The composer keeps the files of the chat on screen to itself until another one takes its place.
  const files = useStoreSelector($composerAttachments, list => list.length)
  const onlyFiles = inNewChat && !selected && files > 0 && !held[current]

  useEffect(keepDraftChoices, [])

  return useMemo(() => {
    const kept = Object.entries(onlyFiles ? { ...held, [current]: { files, title: '' } } : held)
      .filter(([key]) => isFreshDraftScope(key))
      .map(([key, { title }]): SessionInfo => {
        const chosen = choices[key]
        const profile = chosen?.targetProfile ?? chosen?.profile ?? 'default'
        const at = (chosen?.at ?? 0) / 1000

        return {
          connection_id: chosen?.connectionId ?? undefined,
          cwd: chosen?.cwd || null,
          ended_at: null,
          id: key,
          input_tokens: 0,
          is_active: false,
          is_default_profile: profile === 'default',
          last_active: at,
          message_count: 0,
          model: null,
          output_tokens: 0,
          preview: null,
          profile,
          project_id: chosen?.project?.id ?? null,
          provisional: true,
          source: 'desktop',
          started_at: at,
          title: title || untitled,
          tool_call_count: 0
        }
      })

    const inTabs = [...provisional.filter(row => row.id !== NEW_SESSION_DRAFT_ID), ...listed]
      .filter(row => held[row.id])
      .map(row => ({ ...row, title: held[row.id].title || untitled }))

    return [...kept, ...inTabs].sort((a, b) => b.started_at - a.started_at || a.id.localeCompare(b.id))
  }, [choices, current, files, held, listed, onlyFiles, provisional, untitled])
}

function openDraft(row: SessionInfo, resume: Resume): void {
  const key = row.id

  if (!isFreshDraftScope(key)) {
    if (row.provisional) {
      openProvisionalChat(key)
    } else {
      resume(key, row)
    }

    requestComposerFocus()

    return
  }

  if ($freshDraftKey.get() === key && showsNewChat() && !$workspaceIsPage.get()) {
    openProvisionalChat(NEW_SESSION_DRAFT_ID)
  } else {
    const chosen = $draftChoices.get()[key]
    const kept = { draftKey: key, ...(chosen ? { workspaceTarget: chosen.cwd || null } : {}) }
    prepareDraft(key)

    if (chosen) {
      startSimplifiedAgentSession(chosen, { kept, preservePendingProject: Boolean(chosen.project) })
    } else {
      requestFreshSession(kept)
    }
  }

  requestComposerFocus()
}

/** A draft in a tab of its own goes with its tab. The empty chat behind it is left as closing the tab leaves it. */
function discard(row: SessionInfo): void {
  const tab = $sessionTiles.get().find(tile => tile.storedSessionId === row.id)
  focusPast([sessionRowKey(row)])
  const restore = discardDraft(row.id, tab ? `tile:${row.id}` : 'main')

  if (tab) {
    closeSessionTile(row.id)
  }

  noteUndo(() => {
    restore()

    if (tab) {
      reopenSessionTile({ ...tab, anchor: 'workspace', dir: 'center' })
    }

    return [row]
  })
}

type Resume = (id: string, row: SessionInfo) => void

interface DraftCardProps {
  names: CardNames
  onResume: Resume
  open: boolean
  row: SessionInfo
}

function DraftCard({ names, onResume, open, row }: DraftCardProps) {
  const { t } = useI18n()
  const copy = useInboxCopy()
  const title = sessionTitle(row)

  const items = (kit: MenuKit) =>
    renderActionItem(kit, { icon: 'close', label: copy.discardDraft, onSelect: () => discard(row) })

  return (
    <ActionsContextMenu ariaLabel={t.sidebar.row.sessionActions} items={items}>
      <div className="portal-session-item" data-card="" data-draft="" data-session-key={sessionRowKey(row)}>
        <div
          aria-current={open ? 'page' : undefined}
          className="portal-session-row"
          onClick={() => openDraft(row, onResume)}
        >
          <DraftCells />
          <RowButton
            aria-current={open ? 'page' : undefined}
            aria-label={[copy.draft, title, ...spokenNames(names)].join(', ')}
            className="portal-session-open"
          >
            <OverflowTip label={title}>
              <span className="portal-session-title" data-slot="session-title">
                {title}
              </span>
            </OverflowTip>
          </RowButton>
        </div>
        <div className="portal-inbox-line">
          <CardNameList names={names}>
            <span aria-hidden className="portal-inbox-icon" data-icon="edit">
              <Pencil />
            </span>
          </CardNameList>
          <Tip label={copy.discardDraft}>
            <Button
              aria-label={`${copy.discardDraft}: ${title}`}
              className="portal-inbox-discard"
              onClick={() => discard(row)}
              size="icon-xs"
              variant="ghost"
            >
              <X aria-hidden />
            </Button>
          </Tip>
        </div>
      </div>
    </ActionsContextMenu>
  )
}

interface DraftsProps {
  drafts: readonly SessionInfo[]
  namesOf: (row: SessionInfo) => CardNames
  onResume: Resume
}

/** Unsent new chats, over everything else in the list. */
export function InboxDrafts({ drafts, namesOf, onResume }: DraftsProps) {
  const copy = useInboxCopy()
  const current = useStore($freshDraftKey)
  const focused = useStore($focusedStoredSessionId)
  const newChat = useStore($newChatShown)
  const page = useStore($workspaceIsPage)
  const isOpen = ({ id }: SessionInfo) =>
    isFreshDraftScope(id) ? id === current && newChat && !focused && !page : id === focused

  if (drafts.length === 0) {
    return null
  }

  return (
    <div aria-label={copy.drafts} className="portal-inbox-drafts" role="group">
      {drafts.map(row => (
        <DraftCard key={row.id} names={namesOf(row)} onResume={onResume} open={isOpen(row)} row={row} />
      ))}
    </div>
  )
}
