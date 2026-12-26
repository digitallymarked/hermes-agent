import { useEffect, useEffectEvent } from 'react'

import { sessionRowKey } from '@/app/chat/sidebar/simplified-session-identity'
import { gatewayRouteState } from '@/store/gateway'
import { $gatewaySocketStates } from '@/store/gateway-socket-states'
import { $untoldChats } from '@/store/inbox-outcomes'
import { $sessionsChangeTick, sessionsChangeNoticeForTick, sessionsNoticeMatchesOwner } from '@/store/live-sync'
import { sessionMatchesStoredId } from '@/store/session'
import { $focusedStoredSessionId } from '@/store/session-focus'
import { listedTurns } from '@/store/session-live-source'
import { isSessionOwnerRoute, type SessionOwnerRoute, type SessionOwnerScope } from '@/store/session-request-router'
import { isAuxiliaryWindow } from '@/store/windows'
import type { SessionInfo } from '@/types/hermes'

import { ownerForSidebarRow, routeOf } from './use-live-work-roster'

const MAX_ASKS_AT_ONCE = 4

// A turn can end some time after its last message, and then no row tells of it. Until it has, the agent is asked again
// after this long, each time after twice the pause before, in all for about eight minutes.
const FIRST_PAUSE_MS = 4_000
const MAX_REPEATS = 7

type Owner = SessionOwnerRoute | string

interface Agent {
  owner: Owner
  /** Its part of `$untoldChats`. */
  rows: SessionInfo[]
}

interface AskedAgent {
  /** It is time to ask it again. */
  due: boolean
  /** The chats that it could not tell of yet: their turn runs, or it did not answer. */
  open: ReadonlySet<string>
  owner: Owner
  /** How often it was asked again since the last news of it. */
  repeats: number
  timer?: ReturnType<typeof setTimeout>
  /** By chat, the turn that its row told of as the agent was asked. */
  turns: ReadonlyMap<string, string>
}

const turnOf = (row: SessionInfo): string => `${row.runtime_generation}:${row.runtime_revision}`

/** Whether the agent's gateway is there. Of a gateway's agents only the default one keeps a socket for good. */
const isConnected = (owner: Owner): boolean =>
  routeOf(owner).open || (isSessionOwnerRoute(owner) && gatewayRouteState(owner.connectionId, 'default').open)

const isNewsOf = (owner: Owner, tick: number): boolean => {
  const { connectionId, profile } = isSessionOwnerRoute(owner) ? owner : { connectionId: null, profile: owner }

  return sessionsNoticeMatchesOwner(sessionsChangeNoticeForTick(tick), connectionId, profile)
}

/** The agents to ask, by the socket that a question to them takes, where that is open. For a chat whose row says that it
 *  runs or waits it is enough that the gateway is there: nothing else would ever take that back. */
function untoldAgents(polled: string): Map<string, Agent> {
  const agents = new Map<string, Agent>()
  const live = listedTurns()

  for (const row of $untoldChats.get()) {
    const owner = ownerForSidebarRow(row)
    const { key, open } = routeOf(owner)
    const saysLive = live.some(id => sessionMatchesStoredId(row, id))

    if (owner && key !== polled && (open || (saysLive && isConnected(owner)))) {
      const agent = agents.get(key) ?? { owner, rows: [] }
      agents.set(key, agent)
      agent.rows.push(row)
    }
  }

  return agents
}

/** The live poll tells of the turns of one agent, the open chat's. The Inbox lists chats of every agent, and to say in
 *  Finished how the last turn of an unread one ended it asks each of the others once: as the app starts, as its gateway
 *  is back, and then for a chat or a turn that it was not asked about. Where that turn was not over yet it asks again,
 *  and at once as the agent's connection has news, as the poll does. Until then the chat's row says that it runs or
 *  waits, as the poll would have it say (`ask`). It goes by the open sockets, and dials for such a chat alone.
 *
 *  `ask` answers with the chats whose turn is not over, or null where the agent did not answer. */
export function useUntoldTurns(
  ask: (owner: Owner, chats: readonly SessionInfo[]) => Promise<null | readonly string[]>,
  polledOwner: () => SessionOwnerScope
): void {
  const onAsk = useEffectEvent(ask)
  const polledRoute = useEffectEvent(() => routeOf(polledOwner()).key)

  useEffect(() => {
    if (isAuxiliaryWindow()) {
      return
    }

    const asked = new Map<string, AskedAgent>()
    const asking = new Set<string>()
    let stopped = false

    const askAgent = async (key: string, { owner, rows }: Agent, repeats: number) => {
      clearTimeout(asked.get(key)?.timer)
      const turns = new Map(rows.map(row => [sessionRowKey(row), turnOf(row)]))
      const agent: AskedAgent = { due: false, open: new Set(), owner, repeats, turns }
      asked.set(key, agent)
      asking.add(key)
      const running = await onAsk(owner, rows).catch(() => null)
      asking.delete(key)

      // Not where its gateway went away meanwhile: that one starts over.
      if (asked.get(key) === agent) {
        const open = rows.filter(row => !running || running.some(id => sessionMatchesStoredId(row, id)))
        agent.open = new Set(open.map(row => sessionRowKey(row)))

        if (open.length > 0 && repeats < MAX_REPEATS) {
          agent.timer = setTimeout(
            () => {
              agent.due = true
              agent.repeats += 1
              askOthers()
            },
            FIRST_PAUSE_MS * 2 ** repeats
          )
        }
      }

      askOthers()
    }

    const askOthers = () => {
      if (stopped) {
        return
      }

      for (const [key, { owner, timer }] of asked) {
        if (!isConnected(owner)) {
          clearTimeout(timer)
          asked.delete(key)
        }
      }

      for (const [key, agent] of untoldAgents(polledRoute())) {
        const before = asked.get(key)
        const isNew = agent.rows.some(row => before?.turns.get(sessionRowKey(row)) !== turnOf(row))
        const isDue = before?.due && agent.rows.some(row => before.open.has(sessionRowKey(row)))

        if ((isNew || isDue) && !asking.has(key) && asking.size < MAX_ASKS_AT_ONCE) {
          void askAgent(key, agent, isNew || !before ? 0 : before.repeats)
        }
      }
    }

    // While an agent answers, too: what it says can be from before the news.
    const onNews = (tick: number) => {
      for (const agent of asked.values()) {
        if (isNewsOf(agent.owner, tick)) {
          agent.due = true
          agent.repeats = 0
        }
      }

      askOthers()
    }

    const stops = [
      $untoldChats.listen(askOthers),
      // The poll goes along with the open chat.
      $focusedStoredSessionId.listen(askOthers),
      $gatewaySocketStates.listen(askOthers),
      $sessionsChangeTick.listen(onNews)
    ]

    askOthers()

    return () => {
      stopped = true
      stops.forEach(stop => stop())
      asked.forEach(({ timer }) => clearTimeout(timer))
      asked.clear()
    }
  }, [])
}
