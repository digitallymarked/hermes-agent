import { useStore } from '@nanostores/react'

import { $defaultProfileRoute } from '@/store/default-profile'
import { $profiles } from '@/store/profile'

/** The agent every new chat starts with: the one saved as default, else the machine's own default. */
export function useOrchestrator(ambientOwner: null | string): { connectionId: null | string; profile: string } {
  const route = useStore($defaultProfileRoute)
  const profiles = useStore($profiles)

  return route
    ? { connectionId: route.connectionId, profile: route.profile }
    : { connectionId: ambientOwner, profile: profiles.find(item => item.is_default)?.name ?? 'default' }
}
