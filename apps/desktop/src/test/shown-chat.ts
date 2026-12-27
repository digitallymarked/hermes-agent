import { NO_PANE_GROUP } from '@/components/pane-shell/pane-visibility'
import { $selectedStoredSessionId } from '@/store/session'
import { showChat } from '@/store/session-focus'

/** Stands in for the chat's view, in a suite that renders none: the selected chat is on screen with its transcript.
 *  Returns the stop. */
export function showSelectedChat(): () => void {
  const stop = $selectedStoredSessionId.subscribe(id => showChat(NO_PANE_GROUP, { id, readable: true }))

  return () => {
    stop()
    showChat(NO_PANE_GROUP)
  }
}
