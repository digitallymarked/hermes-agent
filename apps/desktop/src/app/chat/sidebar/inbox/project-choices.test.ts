// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'

import { agentSidebarKey } from '@/store/agent-sidebar-preferences'
import { $portalAgentProjects, portalProjectCacheKey } from '@/store/portal-projects'

import type { SimplifiedAgent } from '../use-simplified-agents'

import { projectChoices, projectCopies } from './project-choices'

const agent = (connectionId: null | string, profile: string, label: string): SimplifiedAgent => ({
  connectionId,
  gateway: connectionId ?? 'This computer',
  id: `${connectionId}:${profile}`,
  label,
  profile
})

const owner = (connectionId: null | string, profile: string) => ({ connectionId, profile })
const shared = { agents: ['default', 'scout'], backend: true, createdAt: 1, id: 'web', name: 'Website' }
const agents = [
  agent(null, 'default', 'Hermes'),
  agent(null, 'scout', 'Scout'),
  agent('studio', 'default', 'Studio'),
  agent('studio', 'scout', 'Studio scout')
]

/** Both hosts share a project with the same id between their own two agents. */
function shareOnBothHosts() {
  const all = Object.fromEntries(
    agents.map(({ connectionId, profile }) => [
      agentSidebarKey(owner(connectionId, profile)),
      { projects: [shared], sessionProject: {} }
    ])
  )

  $portalAgentProjects.set(all)

  return all
}

afterEach(() => $portalAgentProjects.set({}))

it('lists a project shared on one host once, and the same id on another host as another project', () => {
  const choices = projectChoices(agents, shareOnBothHosts(), new Set())

  expect(choices.map(choice => choice.label)).toEqual(['Website · Hermes, Scout', 'Website · Studio, Studio scout'])
  expect(new Set(choices.map(choice => choice.key)).size).toBe(2)
})

it('a shared project stands for the copy of each agent on its own host, and no other', () => {
  const copies = projectCopies(shareOnBothHosts(), { owner: owner('studio', 'scout'), projectId: 'web' })

  expect(copies.map(copy => [copy.owner.connectionId, copy.owner.profile]).sort()).toEqual([
    ['studio', 'default'],
    ['studio', 'scout']
  ])
})

it('counts a shared project as settled once every one of its agents has settled it', () => {
  const all = shareOnBothHosts()
  const mine = portalProjectCacheKey(owner(null, 'default'), 'web')
  const scouts = portalProjectCacheKey(owner(null, 'scout'), 'web')
  const settledFor = (...keys: string[]) => projectChoices(agents.slice(0, 2), all, new Set(keys))[0].settled

  expect(settledFor(mine)).toBe(false)
  expect(settledFor(mine, scouts)).toBe(true)
})
