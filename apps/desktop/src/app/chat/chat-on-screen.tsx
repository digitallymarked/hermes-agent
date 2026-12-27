import { useStore } from '@nanostores/react'
import { useLayoutEffect } from 'react'

import { usePaneGroup, usePaneVisible } from '@/components/pane-shell/pane-visibility'
import { useStoreSelector } from '@/lib/use-session-slice'
import { $sessions } from '@/store/session'
import { showChat } from '@/store/session-focus'

import { primaryRouteSelectedSessionId } from '../routes'
import { $openSheet } from '../shell/shell-sheet'

import { isRouteSessionMismatch } from './route-session-state'
import type { SessionView } from './session-view'

interface ChatOnScreenProps {
  /** An error stands in the transcript's place. */
  failed?: boolean
  /** Main's route, which is ahead of its selection while a chat is being opened. */
  pathname?: string
  view: SessionView
}

/** Says which chat a view has on screen, and whether its transcript can be read there. Renders nothing, so that a
 *  change of that re-renders only this. */
export function ChatOnScreen({ failed = false, pathname, view }: ChatOnScreenProps) {
  const selected = useStore(view.$storedId)
  const id = pathname === undefined ? selected : primaryRouteSelectedSessionId(pathname, selected)
  const opening = useStoreSelector($sessions, rows => isRouteSessionMismatch(id, selected, rows))
  const empty = useStore(view.$messagesEmpty)
  const sheet = useStore($openSheet)
  const readable = !failed && !opening && !empty && !sheet
  const zone = usePaneGroup()
  const visible = usePaneVisible()

  useLayoutEffect(() => {
    if (visible) {
      showChat(zone, { id, readable })
    }
  }, [id, readable, visible, zone])

  // Apart, so that a chat which changes on screen is never gone from it in between.
  useLayoutEffect(() => (visible ? () => showChat(zone) : undefined), [visible, zone])

  return null
}
