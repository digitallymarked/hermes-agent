import { useEffect, useEffectEvent } from 'react'

import { sessionRowKey } from '@/app/chat/sidebar/simplified-session-identity'
import { gatewayRouteState } from '@/store/gateway'
import { $gatewaySocketStates } from '@/store/gateway-socket-states'
import { $untoldChats } from '@/store/inbox-outcomes'
import { isSessionOwnerRoute, type SessionOwnerRoute, type SessionOwnerScope } from '@/store/session-request-router'
import { isAuxiliaryWindow } from '@/store/windows'

import { ownerForSidebarRow, routeOf } from './use-live-work-roster'

const MAX_ASKS_AT_ONCE = 4

type Owner = SessionOwnerRoute | string

interface Agent {
  owner: Owner
  /** By chat, the turn that its row told of: those of which nothing here can say how it ended. */
  turns: Map<string, string>
}

/** Whether the agent's gateway is there. Of a gateway's agents only the default one keeps a socket for good. */
const isConnected = ({ owner }: Agent): boolean =>
  routeOf(owner).open || (isSessionOwnerRoute(owner) && gatewayRouteState(owner.connectionId, 'default').open)

/** The agents with such a chat, by the socket that a question to them takes, where that is open. */
function untoldAgents(polled: string): Map<string, Agent> {
  const agents = new Map<string, Agent>()

  for (const row of $untoldChats.get()) {
    const owner = ownerForSidebarRow(row)
    const { key, open } = routeOf(owner)

    if (owner && open && key !== polled) {
      const agent = agents.get(key) ?? { owner, turns: new Map() }
      agents.set(key, agent)
      agent.turns.set(sessionRowKey(row), `${row.runtime_generation}:${row.runtime_revision}`)
    }
  }

  return agents
}

/** The live poll tells of the turns of one agent, the open chat's. The Inbox lists unread chats of every agent, and to
 *  say in Finished how their last turn ended it asks each of the others once: as the app starts, as its gateway is
 *  back, and then for a chat or a turn that it was not asked about. It goes by the open sockets and dials none. */
export function useUntoldTurns(ask: (owner: Owner) => Promise<unknown>, polledOwner: () => SessionOwnerScope): void {
  const onAsk = useEffectEvent(ask)
  const polledRoute = useEffectEvent(() => routeOf(polledOwner()).key)

  useEffect(() => {
    if (isAuxiliaryWindow()) {
      return
    }

    const asked = new Map<string, Agent>()
    const asking = new Set<string>()

    const askOthers = () => {
      for (const [key, agent] of asked) {
        if (!isConnected(agent)) {
          asked.delete(key)
        }
      }

      for (const [key, agent] of untoldAgents(polledRoute())) {
        const before = asked.get(key)?.turns
        const isNew = [...agent.turns].some(([chat, turn]) => before?.get(chat) !== turn)

        if (isNew && !asking.has(key) && asking.size < MAX_ASKS_AT_ONCE) {
          asked.set(key, agent)
          asking.add(key)
          void onAsk(agent.owner).finally(() => {
            asking.delete(key)
            askOthers()
          })
        }
      }
    }

    const stops = [$untoldChats, $gatewaySocketStates].map(store => store.listen(askOthers))
    askOthers()

    return () => stops.forEach(stop => stop())
  }, [])
}
