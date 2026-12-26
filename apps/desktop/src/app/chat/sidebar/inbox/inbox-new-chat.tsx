import { useEffect, useEffectEvent } from 'react'

import { opensOneChat } from '@/app/open-session'
import { $inboxProject } from '@/store/chat-inbox'
import { standInForNewSessionRow } from '@/store/simplified-new-session'

import { startSimplifiedAgentSession } from '../simplified-new-session-model'

import { clearInboxSelection } from './inbox-selection'
import { useOrchestrator } from './use-orchestrator'

/** A new chat begins in the whole list, with none picked. */
export function startOver(): void {
  clearInboxSelection()
  $inboxProject.set(null)
}

/** New chat by its shortcuts while its row is not on screen, as in a narrow window with the sidebar put away. */
export function InboxNewChatCommand() {
  const orchestrator = useOrchestrator()

  const onCommand = useEffectEvent(() => {
    if (!opensOneChat()) {
      return false
    }

    startOver()
    startSimplifiedAgentSession(orchestrator)

    return true
  })

  useEffect(() => standInForNewSessionRow(() => onCommand()), [])

  return null
}
