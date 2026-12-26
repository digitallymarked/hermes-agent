/**
 * The Inbox: the redesigned sidebar as one list of chats, with one chat on screen.
 *
 * `$inboxSidebar` is the single switch, on unless this machine's own choice in Settings or an explicit
 * `desktop.inbox_sidebar: false` turns it off. Off, the sidebar by agent, the chat tabs and the New chat
 * picker are exactly as they were, and a settled chat is listed there like any other.
 */
import { atom, computed } from 'nanostores'

import { Codecs, persistentAtom } from '@/lib/persisted'

import type { AgentSidebarOwner } from './agent-sidebar-preferences'
import { $portalShell } from './shell-variant'

/** What Settings was last told on this machine, in the app or in its Webapp (lib/ui-preferences/keys.ts); null
 *  until someone chooses. */
export const $inboxSidebarChoice = persistentAtom<boolean | null>('hermes.desktop.inboxSidebar.v1', null, {
  decode: raw => raw === 'true',
  encode: value => (value === null ? null : String(value))
})

// `desktop.inbox_sidebar` as last read, kept so the next start paints the configured sidebar before its
// own config read lands.
const $inboxSidebarDefault = persistentAtom('hermes.desktop.inboxSidebarDefault.v1', true, Codecs.bool)

export const $inboxSidebar = computed(
  [$inboxSidebarChoice, $inboxSidebarDefault],
  (choice, configured) => choice ?? configured
)

/** Whether the Inbox is what this window shows. The setting is the redesigned sidebar's and outlives a return to
 *  the classic one, so whatever the Inbox alone may change asks this and not the setting. */
export const $inboxShowing = computed([$inboxSidebar, $portalShell], (inbox, portal) => inbox && portal)

export function setInboxSidebar(on: boolean): void {
  $inboxSidebarChoice.set(on)
}

export function setInboxSidebarFromConfig(value: unknown): void {
  $inboxSidebarDefault.set(value !== false)
}

export const $inboxAgentsOpen = persistentAtom('hermes.desktop.inboxAgentsOpen.v1', false, Codecs.bool)

export interface InboxProject {
  /** The agent that is handing it over to `owner`: it has the project still where their gateway refuses that. */
  from?: AgentSidebarOwner
  owner: AgentSidebarOwner
  projectId: string
}

/** The project every section of the list is narrowed to, until cleared or a new chat starts. Null is all chats. */
export const $inboxProject = atom<InboxProject | null>(null)

/** False once the Inbox's chats show that no agent's gateway can settle (session-settled.ts): the settle
 *  shortcuts are then not offered. */
export const $inboxCanSettle = atom(true)
