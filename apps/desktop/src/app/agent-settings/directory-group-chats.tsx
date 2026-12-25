import { useContext, useState } from 'react'
import { useNavigate } from 'react-router'

import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useI18n } from '@/i18n'
import { openGroupChat } from '@/plugins/hermes-bots/group-chat-view'
import { useBots } from '@/plugins/hermes-bots/i18n'
import { $selectedStoredSessionId } from '@/store/session'

import {
  type GroupChatMatches,
  GroupChatRows,
  PortalNewGroupChatAction
} from '../chat/sidebar/portal/portal-group-chats'
import { RouteTileContext } from '../overlays/overlay-view'
import { PanelEmpty } from '../overlays/panel'
import { PageCard, PageSection } from '../redesign/page-section'
import { NEW_CHAT_ROUTE, sessionRoute } from '../routes'

import { useAgentDirectoryCopy } from './directory-copy'

/** The rows' own shape while the first read is out, so what replaces them lands where they stood. */
function GroupChatsSkeleton() {
  const b = useBots()

  return (
    <>
      <p className="sr-only" role="status">
        {b.canonical.loadingGroups}
      </p>
      <div aria-hidden className="agent-directory-grid">
        {Array.from({ length: 2 }, (_, index) => (
          <div className="flex items-center gap-2.5 py-2" key={index}>
            <Skeleton className="size-8 shrink-0" />
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <Skeleton className="h-3.5 w-32 max-w-full" />
              <Skeleton className="h-3 w-20 max-w-full" />
            </div>
          </div>
        ))}
      </div>
    </>
  )
}

function GroupChatsFailure({ onRetry }: { onRetry: () => Promise<unknown> }) {
  const { t } = useI18n()
  const copy = useAgentDirectoryCopy()
  const [retrying, setRetrying] = useState(false)

  return (
    <div className="agent-directory-shared-row">
      <p className="agent-collection-empty" role="alert">
        {copy.groupChatsFailed}
      </p>
      <Button
        loading={retrying}
        onClick={() => {
          setRetrying(true)
          void onRetry().finally(() => setRetrying(false))
        }}
        size="sm"
        variant="secondary"
      >
        {t.common.retry}
      </Button>
    </div>
  )
}

interface AgentDirectoryGroupChatsProps {
  groups: GroupChatMatches
  searching: boolean
}

/** Group chats on the Agents page, while the sidebar is the one list of chats, which has none: the rows, menus
 *  and dialog the sidebar by agent has. Bot Mode's, like them: mounted only while that plugin is loaded. */
export function AgentDirectoryGroupChats({ groups, searching }: AgentDirectoryGroupChatsProps) {
  const b = useBots()
  const navigate = useNavigate()
  const docked = useContext(RouteTileContext)
  const { read } = groups
  const count = groups.rooms.length + groups.names.length
  const loading = count === 0 && read.state === 'loading'
  // A read that missed some agents' group chats does not know that there are none, either.
  const failed = read.state === 'failed' || Boolean(read.unreadProfiles?.length)
  const none = count === 0 && !loading && !failed

  // A search drops the section it emptied, as it does one of agents.
  if (none && searching) {
    return null
  }

  // A group chat is a tab beside the open chat, under this page: go to that chat first, as the rail's Chats does,
  // and Back returns here. Docked beside the chat, the page covers nothing.
  const open: typeof openGroupChat = (...args) => {
    if (!docked) {
      const selected = $selectedStoredSessionId.get()

      void navigate(selected ? sessionRoute(selected) : NEW_CHAT_ROUTE)
    }

    openGroupChat(...args)
  }

  return (
    <PageSection
      action={<PortalNewGroupChatAction onOpen={open} variant="labelled" />}
      aria-label={b.roster.groupChats}
      meta={count || undefined}
      title={b.roster.groupChats}
    >
      {none ? (
        <PanelEmpty title={b.canonical.emptyGroups} />
      ) : (
        <PageCard>
          {loading && <GroupChatsSkeleton />}
          {count > 0 && (
            <div className="agent-directory-grid agent-directory-group-chats">
              <GroupChatRows matches={groups} onOpen={open} />
            </div>
          )}
          {failed && <GroupChatsFailure onRetry={read.retry} />}
        </PageCard>
      )}
    </PageSection>
  )
}
