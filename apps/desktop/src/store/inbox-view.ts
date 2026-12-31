/**
 * The Inbox: the redesigned sidebar as one list of chats, as shipped. Its Filters menu turns it off, which leaves the
 * sidebar by agent, where nothing about settling is read or shown.
 */
import { computed } from 'nanostores'

import { Codecs, persistentAtom } from '@/lib/persisted'

import { $portalShell } from './shell-variant'

export const $inboxSidebar = persistentAtom('hermes.desktop.inboxSidebar.v1', true, Codecs.bool)

/** Whether the Inbox is what this window shows: the choice outlives a return to the classic shell. */
export const $inboxShowing = computed([$inboxSidebar, $portalShell], (inbox, portal) => inbox && portal)

export const $runningShelfOpen = persistentAtom('hermes.desktop.portalSidebar.runningOpen.v1', false, Codecs.bool)
export const $settledShelfOpen = persistentAtom('hermes.desktop.portalSidebar.settledOpen.v1', false, Codecs.bool)
export const $workingDockOpen = persistentAtom('hermes.desktop.portalSidebar.workingOpen.v1', true, Codecs.bool)
