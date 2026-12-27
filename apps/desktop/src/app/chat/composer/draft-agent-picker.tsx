import './draft-agent-picker.css'

import { useStore } from '@nanostores/react'
import { type KeyboardEvent, useEffect, useRef, useState } from 'react'

import { useAgentSettingsCopy } from '@/app/agent-settings/copy'
import { giveDraftTo, moveDraftTab } from '@/app/chat/draft-agent'
import { useSessionView } from '@/app/chat/session-view'
import { useOrchestrator } from '@/app/chat/sidebar/inbox/use-orchestrator'
import { useDraftOwner } from '@/app/chat/sidebar/provisional-chats'
import { useBotModeLoaded } from '@/app/chat/sidebar/simplified-bot-chat-row'
import { useNewSessionCopy } from '@/app/chat/sidebar/simplified-new-session-copy'
import {
  agentKey,
  agentOwner,
  type SimplifiedAgent,
  useSimplifiedAgents
} from '@/app/chat/sidebar/use-simplified-agents'
import { AgentOrb } from '@/components/ui/agent-orb'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSearch,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { HighlightMatches } from '@/components/ui/highlight-matches'
import { Tip } from '@/components/ui/tooltip'
import type { SessionInfo } from '@/hermes'
import { useI18n } from '@/i18n'
import { CONNECTION_SEARCH_THRESHOLD } from '@/lib/connection-display'
import { Users } from '@/lib/icons'
import { isImeComposing } from '@/lib/ime'
import { qualifiedAgentLabel } from '@/lib/machine-label'
import { $touchPointer } from '@/lib/touch-interaction'
import { useStoreSelector, useStoresSelector } from '@/lib/use-session-slice'
import { cn } from '@/lib/utils'
import { useBots } from '@/plugins/hermes-bots/i18n'
import { agentSidebarKey } from '@/store/agent-sidebar-preferences'
import { $inboxShowing } from '@/store/chat-inbox'
import { $activeConnectionId } from '@/store/connections'
import { $chatsWithoutAgent, $tabsChangingAgent, agentChosenFor } from '@/store/draft-agent'
import { $fleetRoster } from '@/store/fleet-roster'
import { machineReachable, useMachineRowFactsOf } from '@/store/machine-status'
import { machineOrderKey } from '@/store/portal-agent-order'
import { $activeGatewayProfile, $newChatProfile, $newChatRoute } from '@/store/profile'
import { $freshDraftReady, $gatewayState } from '@/store/session'
import { $draftSessionIds, $sessionTiles } from '@/store/session-states'
import { $signUpRequired } from '@/store/visitor-access'
import { isAuxiliaryWindow } from '@/store/windows'

import { GHOST_ICON_BTN } from './control-classes'
import { DraftGroupDialog } from './draft-group-dialog'
import { requestComposerFocus, yieldComposerFocus } from './focus'
import { useAgentName } from './portal/portal-voice-strip'
import { PORTAL_TIP_DELAY } from './portal/tip'
import { useComposerScope } from './scope'
import { usePaneGatedMenu } from './use-pane-gated-menu'

/** One array, or the agents would be put together anew with each render. */
const NO_CHATS: SessionInfo[] = []

/** The agent a new chat is with, by its avatar, and the menu to choose another. It is there until the first message. */
export function DraftAgentPicker() {
  const view = useSessionView()
  const empty = useStore(view.$messagesEmpty)
  const busy = useStore(view.$busy)
  const oneList = useStore($inboxShowing)
  const signUpFirst = useStore($signUpRequired)

  if (!oneList || isAuxiliaryWindow() || signUpFirst || !empty || busy) {
    return null
  }

  return view.kind === 'primary' ? <MainDraftAgent /> : <TabDraftAgent />
}

function MainDraftAgent() {
  const view = useSessionView()
  const storedId = useStore(view.$storedId)
  const runtimeId = useStore(view.$runtimeId)
  const isUnsent = useStore($freshDraftReady)

  return isUnsent && !storedId && !runtimeId ? <DraftAgentMenu chat={null} /> : null
}

function TabDraftAgent() {
  const chat = useStore(useSessionView().$storedId)
  // A chat with an empty list can be one whose messages are still to come.
  const isUnsent = useStoreSelector($draftSessionIds, ids => chat !== null && ids.includes(chat))
  const inBotMode = useStoreSelector($sessionTiles, tiles =>
    tiles.some(tile => tile.storedSessionId === chat && tile.workspaceMode === 'bots')
  )

  return isUnsent && !inBotMode ? <DraftAgentMenu chat={chat} /> : null
}

/** Who an unsent chat is with, as its first message finds them. A tab on its way to another agent is that one's: nothing
 *  is sent from it until it is there. */
function useUnsentOwner(chat: null | string) {
  const main = useDraftOwner()
  const { connectionId = null, profile } = useComposerScope()
  const ambient = useStore($activeGatewayProfile)
  const next = useStore($tabsChangingAgent)[chat ?? '']

  if (next) {
    return agentOwner(next)
  }

  return chat === null ? main : { connectionId, profile: profile || ambient }
}

interface DraftAgentMenuProps {
  /** The unsent chat: null in main, its id in a tab. */
  chat: null | string
}

function DraftAgentMenu({ chat }: DraftAgentMenuProps) {
  const { newSessionIn } = useNewSessionCopy()
  const { unavailable } = useAgentSettingsCopy()
  const { agents } = useSimplifiedAgents(NO_CHATS)
  const usual = agentSidebarKey(useOrchestrator())
  const owner = useUnsentOwner(chat)
  const changing = (chat ?? '') in useStore($tabsChangingAgent)
  const { target } = useComposerScope()
  const menu = usePaneGatedMenu()
  const groups = useBotModeLoaded()
  const [grouping, setGrouping] = useState(false)
  // What takes the focus as the menu goes. Without one it is the avatar's again.
  const next = useRef<(() => void) | null>(null)
  const unlisted = useAgentName(owner.profile, owner.connectionId)
  const given = useStoresSelector([$newChatRoute, $newChatProfile], () => agentChosenFor(chat))
  const current = agentSidebarKey(owner)
  const listed = agents.find(agent => agentKey(agent) === current)
  // Chosen for this chat, and in no list any more: it stays the chat's, as its row had it, until another is chosen.
  const gone = listed || !given ? undefined : { gateway: '', id: current, label: unlisted, ...given }
  const chosen = listed ?? gone
  const machines = new Set(agents.map(agent => agent.gateway)).size
  const label = chosen ? (machines > 1 ? qualifiedAgentLabel(chosen.label, chosen.gateway) : chosen.label) : unlisted
  const name = gone ? `${label} · ${unavailable}` : label
  const notice = gone && name

  useEffect(() => {
    $chatsWithoutAgent.setKey(chat ?? '', notice)

    return () => $chatsWithoutAgent.setKey(chat ?? '', undefined)
  }, [chat, notice])

  // A group chat takes two as well.
  if (agents.length < 2 && !gone) {
    return null
  }

  const choose = (agent: SimplifiedAgent) => {
    next.current = () => requestComposerFocus(target)

    if (agentKey(agent) === current) {
      return
    }

    if (chat === null) {
      giveDraftTo(agent)
    } else {
      void moveDraftTab(chat, agent)
    }
  }

  return (
    <>
      <DropdownMenu onOpenChange={menu.setOpen} open={menu.open}>
        <Tip
          className={menu.open ? 'hidden' : undefined}
          delayDuration={PORTAL_TIP_DELAY}
          label={name}
          placement="control"
        >
          <DropdownMenuTrigger asChild>
            <Button
              aria-busy={changing || undefined}
              aria-label={`${newSessionIn}: ${name}`}
              className={cn(GHOST_ICON_BTN, 'portal-composer-agent')}
              disabled={changing}
              // Or the box takes the caret back with a retry from before that, and the Enter meant for this sends.
              onFocus={() => yieldComposerFocus(null)}
              onKeyDown={event => {
                // Radix opens on the other keys that open a menu.
                if (event.key === 'ArrowUp') {
                  event.preventDefault()
                  menu.setOpen(true)
                }
              }}
              size="icon"
              type="button"
              variant="ghost"
            >
              <AgentOrb
                className={gone && 'opacity-50'}
                connectionId={owner.connectionId}
                profile={owner.profile}
                size={24}
              />
            </Button>
          </DropdownMenuTrigger>
        </Tip>
        <DropdownMenuContent
          align="end"
          className="portal-draft-agents"
          data-searchable={agents.length >= CONNECTION_SEARCH_THRESHOLD ? '' : undefined}
          onCloseAutoFocus={event => {
            const takesFocus = next.current

            next.current = null

            if (takesFocus || !menu.paneVisible) {
              event.preventDefault()
            }

            if (menu.paneVisible) {
              takesFocus?.()
            }
          }}
          side="top"
          sideOffset={8}
        >
          <AgentList
            agents={gone ? [...agents, gone] : agents}
            chosen={chosen}
            gone={gone}
            onChoose={choose}
            usual={usual}
            withMachine={machines > 1}
          />
          {groups && (
            <NewGroupChat
              onSelect={() => {
                next.current = () => undefined
                setGrouping(true)
              }}
            />
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {grouping && <DraftGroupDialog chat={chat} onClose={() => setGrouping(false)} />}
    </>
  )
}

/** Its words are the bots', which are there with them. */
function NewGroupChat({ onSelect }: { onSelect: () => void }) {
  const b = useBots()

  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuItem onSelect={onSelect}>
          <Users aria-hidden />
          {b.group.newTitle}
        </DropdownMenuItem>
      </DropdownMenuGroup>
    </>
  )
}

/** Whether an agent's machine does not answer, as the machine's own dot has it. */
function useIsOffline(): (agent: SimplifiedAgent) => boolean {
  const roster = useStore($fleetRoster)
  const factsOf = useMachineRowFactsOf()
  const ownMachine = machineOrderKey(useStore($activeConnectionId))
  const ownState = useStore($gatewayState)

  return ({ connectionId }) =>
    !machineReachable(
      connectionId,
      roster,
      factsOf(connectionId),
      machineOrderKey(connectionId) === ownMachine ? ownState : undefined
    )
}

interface AgentListProps {
  agents: readonly SimplifiedAgent[]
  /** None where the chat's agent is not listed. */
  chosen: SimplifiedAgent | undefined
  /** The one of them that is only there to say that it is not any more. */
  gone: SimplifiedAgent | undefined
  onChoose: (agent: SimplifiedAgent) => void
  /** Who new chats start with, by `agentSidebarKey`. */
  usual: string
  withMachine: boolean
}

/** Mounted while the menu is open, so each opening begins with an empty search. */
function AgentList({ agents, chosen, gone, onChoose, usual, withMachine }: AgentListProps) {
  const { t } = useI18n()
  const { unavailable } = useAgentSettingsCopy()
  const [query, setQuery] = useState('')
  const [typing, setTyping] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  const isOffline = useIsOffline()
  const typed = query.trim().toLocaleLowerCase()
  const isUsual = (agent: SimplifiedAgent) => agentKey(agent) === usual
  const ordered = agents.toSorted((a, b) => Number(isUsual(b)) - Number(isUsual(a)))
  const found = ordered.filter(({ gateway, label }) => `${label} ${gateway}`.toLocaleLowerCase().includes(typed))

  useEffect(() => {
    listRef.current?.querySelector('[aria-checked="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [])

  const onFieldKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const rows = event.currentTarget.closest('[role="menu"]')?.querySelectorAll<HTMLElement>('[role^="menuitem"]')

    if (!rows?.length || isImeComposing(event)) {
      return
    }

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      rows[event.key === 'ArrowDown' ? 0 : rows.length - 1].focus()
    } else if (event.key === 'Enter' && typed && found.length > 0) {
      event.preventDefault()
      rows[0].click()
    }
  }

  return (
    <>
      {agents.length >= CONNECTION_SEARCH_THRESHOLD && (
        <>
          <DropdownMenuSearch
            aria-label={t.profiles.search}
            // The on-screen keyboard would cover the list a tap has just opened.
            autoFocus={!$touchPointer.get()}
            className="h-5 text-[length:var(--portal-type-ui-size)]"
            onBlur={() => setTyping(false)}
            onFocus={() => setTyping(true)}
            onKeyDown={onFieldKeyDown}
            onValueChange={setQuery}
            placeholder={t.profiles.search}
            value={query}
          />
          <DropdownMenuSeparator />
        </>
      )}
      <DropdownMenuRadioGroup
        className="dt-portal-scrollbar"
        onValueChange={id => {
          const agent = agents.find(item => item.id === id)

          if (agent) {
            onChoose(agent)
          }
        }}
        ref={listRef}
        value={chosen?.id ?? ''}
      >
        {found.map((agent, place) => (
          <DropdownMenuRadioItem
            disabled={agent === gone}
            key={agent.id}
            value={agent.id}
            // What Enter takes, while it is the field's Enter. Left out, not undefined: a focused row has its own.
            {...(typed && typing && place === 0 ? { 'data-highlighted': '' } : {})}
          >
            <AgentOrb connectionId={agent.connectionId} profile={agent.profile} size={22} />
            <span className="min-w-0 flex-1 wrap-anywhere">
              <HighlightMatches query={query} text={agent.label} />
            </span>
            <span className="max-w-1/2 shrink-0 wrap-anywhere text-end text-[length:var(--portal-type-meta-size)] text-(--ui-text-tertiary)">
              {[
                isUsual(agent) && t.profiles.defaultBadge,
                withMachine && agent.gateway,
                agent === gone ? unavailable : isOffline(agent) && t.shell.gatewayMenu.offline
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </DropdownMenuRadioItem>
        ))}
        {found.length === 0 && (
          <p className="p-2.5 text-[length:var(--portal-type-meta-size)] text-(--ui-text-tertiary)" role="status">
            {t.commandCenter.noResults}
          </p>
        )}
      </DropdownMenuRadioGroup>
    </>
  )
}
