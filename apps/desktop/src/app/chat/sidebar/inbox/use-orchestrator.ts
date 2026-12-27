import { useStore } from '@nanostores/react'

import { $defaultProfileRoute } from '@/store/default-profile'
import { $usualMachine } from '@/store/draft-agent'
import { $profiles } from '@/store/profile'

import { useSimplifiedOwner } from '../use-simplified-agents'

/** The agent every new chat starts with: the one saved as default, else the machine's own default. */
export function useOrchestrator(): { connectionId: null | string; profile: string } {
  const route = useStore($defaultProfileRoute)
  const profiles = useStore($profiles)
  const usualMachine = useStore($usualMachine)
  const ambientOwner = useSimplifiedOwner()

  return route
    ? { connectionId: route.connectionId, profile: route.profile }
    : {
        connectionId: usualMachine ?? ambientOwner,
        profile: profiles.find(item => item.is_default)?.name ?? 'default'
      }
}
