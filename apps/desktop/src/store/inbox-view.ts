/**
 * The Inbox: the redesigned sidebar as one list of chats, chosen in its Filters menu. Until someone chooses it the
 * sidebar by agent is what there is, and nothing about settling is read or shown there.
 */
import { computed } from 'nanostores'

import { Codecs, persistentAtom } from '@/lib/persisted'

import { $portalShell } from './shell-variant'

export const $inboxSidebar = persistentAtom('hermes.desktop.inboxSidebar.v1', false, Codecs.bool)

/** Whether the Inbox is what this window shows: the choice outlives a return to the classic shell. */
export const $inboxShowing = computed([$inboxSidebar, $portalShell], (inbox, portal) => inbox && portal)

export const $settledShelfOpen = persistentAtom('hermes.desktop.portalSidebar.settledOpen.v1', false, Codecs.bool)
