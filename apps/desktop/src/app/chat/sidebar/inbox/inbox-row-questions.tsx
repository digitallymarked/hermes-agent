/**
 * What a chat's row has open: one of its menus, or the question for a new name. Each section of the Inbox is a list of
 * its own, so a chat that goes to another is mounted anew there, and what its row had open would go.
 */
import { useStore } from '@nanostores/react'
import { atom } from 'nanostores'
import { useEffect, useEffectEvent, useLayoutEffect } from 'react'

import type { SessionInfo } from '@/hermes'
import { sessionTitle } from '@/lib/chat-runtime'
import { $shownOutcomes } from '@/store/inbox-outcomes'
import { $inboxTurns } from '@/store/inbox-turns'
import { $sessionDotStateById } from '@/store/session-dot-state'
import { sessionOwnerRouteFromRow } from '@/store/session-request-router'

import { RenameSessionDialog } from '../session-actions-menu'
import { sessionRowKey } from '../simplified-session-identity'

import { type HeldChat, placeOf } from './inbox-model'

/** The chat with an open menu, which belongs to its row. */
export const $heldChat = atom<HeldChat | null>(null)

/** Part of a chat's menu: for as long as that is on screen, the chat stays in its section. */
export function HoldPlace({ row }: { row: SessionInfo }) {
  const key = sessionRowKey(row)

  const place = useEffectEvent(() =>
    placeOf(row, { dots: $sessionDotStateById.get(), outcomes: $shownOutcomes.get(), turns: $inboxTurns.get() })
  )

  useLayoutEffect(() => {
    const held = { key, ...place() }
    $heldChat.set(held)

    return () => {
      if ($heldChat.get() === held) {
        $heldChat.set(null)
      }
    }
  }, [key])

  return null
}

const $renaming = atom<{ open: boolean; row: SessionInfo } | null>(null)

export const askForName = (row: SessionInfo): void => $renaming.set({ open: true, row })

/** Asks above the sections, for the chat as it was then: a title that it gets meanwhile leaves what was typed. */
export function InboxRenameDialog() {
  const asked = useStore($renaming)

  useEffect(() => () => $renaming.set(null), [])

  if (!asked) {
    return null
  }

  const { open, row } = asked

  return (
    <RenameSessionDialog
      currentTitle={sessionTitle(row)}
      // Another one for each chat: a name still being saved does not close the question about the next.
      key={sessionRowKey(row)}
      onOpenChange={next => {
        if ($renaming.get()?.row === row) {
          $renaming.set({ open: next, row })
        }
      }}
      open={open}
      ownerRoute={sessionOwnerRouteFromRow(row)}
      profile={row.profile}
      sessionId={row.id}
    />
  )
}
