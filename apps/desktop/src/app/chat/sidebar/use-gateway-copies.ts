import { useStore } from '@nanostores/react'
import { useMemo } from 'react'

import type { SessionInfo } from '@/hermes'
import { $connectionsRegistry } from '@/store/connection-registry-state'
import { $fleetRoster, installIdsOf } from '@/store/fleet-roster'
import { sessionOwnerRouteFromRow } from '@/store/session'
import { $sessionTiles, sessionOwnerOpenable } from '@/store/session-states'

/** Which gateway each connection reaches, by its install id. Two connections to one gateway share it. A connection
 *  is unusable while unreachable or signed out: it may list the chat but cannot open it. `selectedId`: the main
 *  chat, where that is one of the chats to choose a copy of. */
export function useGatewayCopies(selectedId: null | string) {
  const connectionsRegistry = useStore($connectionsRegistry)
  const fleetRoster = useStore($fleetRoster)
  // The open tiles and the main chat decide which copy of a chat the click guard accepts.
  const sessionTiles = useStore($sessionTiles)

  return useMemo(() => {
    const ids = installIdsOf(fleetRoster, connectionsRegistry)
    const unusable = new Set<string>()

    for (const source of fleetRoster?.sources ?? []) {
      if (!source.reachable || source.needsSignIn) {
        unusable.add(source.connectionId)
      }
    }

    // Only an open chat (a tile or the main chat) is held to one route.
    const open = new Set(sessionTiles.map(tile => tile.storedSessionId))

    if (selectedId) {
      open.add(selectedId)
    }

    return {
      installIdOf: (connectionId: string) => ids.get(connectionId),
      // The click's own guard (simplified-session-list.tsx), so the kept copy is one it accepts.
      openable: (row: SessionInfo) => !open.has(row.id) || sessionOwnerOpenable(row.id, sessionOwnerRouteFromRow(row)),
      unusable
    }
  }, [connectionsRegistry, fleetRoster, selectedId, sessionTiles])
}
