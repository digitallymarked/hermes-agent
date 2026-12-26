// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'

import { agentSidebarKey } from '@/store/agent-sidebar-preferences'
import { $portalAgentProjects, type PortalProject } from '@/store/portal-projects'

import type { SimplifiedAgent } from '../use-simplified-agents'

import { matchProjects, orderProjects, projectChoices, projectCopies } from './project-choices'

const agent = (connectionId: null | string, profile: string, label: string): SimplifiedAgent => ({
  connectionId,
  gateway: connectionId ?? 'This computer',
  id: `${connectionId}:${profile}`,
  label,
  profile
})

const owner = (connectionId: null | string, profile: string) => ({ connectionId, profile })
const shared = { agents: ['default', 'scout'], backend: true, createdAt: 1, id: 'web', name: 'Website' }
const [hermes, scout, studio, studioScout] = [
  agent(null, 'default', 'Hermes'),
  agent(null, 'scout', 'Scout'),
  agent('studio', 'default', 'Studio'),
  agent('studio', 'scout', 'Scout')
]
const agents = [hermes, scout, studio, studioScout]

/** One agent's projects, as the sidebar holds them. */
const projectsOf = ({ connectionId, profile }: SimplifiedAgent, ...projects: PortalProject[]) => ({
  [agentSidebarKey(owner(connectionId, profile))]: { projects, sessionProject: {} }
})

/** Both hosts share a project with the same id between their own two agents. */
function shareOnBothHosts() {
  const all = Object.assign({}, ...agents.map(each => projectsOf(each, shared)))

  $portalAgentProjects.set(all)

  return all
}

/** Projects of one agent by these names. */
const projectsNamed = (names: readonly string[]) =>
  projectChoices([hermes], projectsOf(hermes, ...names.map((name, at) => ({ createdAt: at, id: `p${at}`, name }))))

const names = (choices: readonly { name: string }[]) => choices.map(choice => choice.name)
const said = (choices: readonly { agents: string | undefined; name: string }[]) =>
  choices.map(choice => [choice.name, choice.agents])

afterEach(() => $portalAgentProjects.set({}))

it('lists a project shared on one host once, and the same id on another host as another project', () => {
  const choices = projectChoices(agents, shareOnBothHosts())

  expect(said(choices)).toEqual([
    ['Website', 'Hermes · This computer, Scout · This computer'],
    ['Website', 'Studio, Scout · studio']
  ])
  expect(new Set(choices.map(choice => choice.key)).size).toBe(2)
})

it('a shared project stands for the copy of each agent on its own host, and no other', () => {
  const copies = projectCopies(shareOnBothHosts(), { owner: owner('studio', 'scout'), projectId: 'web' })

  expect(copies.map(copy => [copy.owner.connectionId, copy.owner.profile]).sort()).toEqual([
    ['studio', 'default'],
    ['studio', 'scout']
  ])
})

it('goes by the default agent’s copy, and where that has none by the one the project was chosen by', () => {
  const first = (by: string, defaultAgent: { connectionId: null | string; profile: string }) => {
    const chosen = { owner: owner('studio', by), projectId: 'web' }

    return projectCopies(shareOnBothHosts(), chosen, agentSidebarKey(defaultAgent))[0].owner.profile
  }

  expect(first('default', owner('studio', 'scout'))).toBe('scout')
  expect(first('scout', owner(null, 'default'))).toBe('scout')
})

it('names the agents of projects that share a name, and of no others', () => {
  const website = { createdAt: 1, id: 'web', name: 'Website' }
  const notes = { createdAt: 2, id: 'notes', name: 'Notes' }
  const here = { ...projectsOf(hermes, website, notes), ...projectsOf(scout, website) }

  expect(said(projectChoices([hermes, scout], here))).toEqual([
    ['Website', 'Hermes'],
    ['Notes', undefined],
    ['Website', 'Scout']
  ])

  // One agent name on two machines would not tell the two apart.
  const both = { ...projectsOf(scout, website), ...projectsOf(studioScout, website) }

  expect(said(projectChoices(agents, both))).toEqual([
    ['Website', 'Scout · This computer'],
    ['Website', 'Scout · studio']
  ])
})

it('orders the chosen project first, the ones with a chat by the latest, and the others by name', () => {
  const choices = projectsNamed(['Sprint 10', 'Zebra', 'Sprint 2', 'Élan', 'Bakery', 'Garden'])
  const key = (name: string) => choices.find(choice => choice.name === name)!.key
  const activity = new Map([
    [key('Bakery'), 100],
    [key('Garden'), 300]
  ])

  expect(names(orderProjects(choices, activity))).toEqual([
    'Garden',
    'Bakery',
    'Élan',
    'Sprint 2',
    'Sprint 10',
    'Zebra'
  ])
  expect(names(orderProjects(choices, activity, key('Zebra'))).slice(0, 2)).toEqual(['Zebra', 'Garden'])
})

it.each([0, 1, 7, 8, 240])('orders and finds each of %i projects exactly once', count => {
  const all = Array.from({ length: count }, (_, at) => `Project ${count - at}`)
  const ordered = orderProjects(projectsNamed(all), new Map())

  expect(names(ordered)).toEqual(all.toReversed())
  expect(matchProjects(ordered, '')).toEqual(ordered)
  expect(matchProjects(ordered, 'project')).toEqual(ordered)
  expect(names(matchProjects(ordered, `${count} project`)).at(0)).toBe(all.at(0))
})

it('finds a project by every word typed, in any order, whatever its accents, case and separators', () => {
  const choices = projectsNamed(['Bakery Website Café Étoile', 'Bakery Orders', 'my_side-project.v2'])
  const found = (query: string) => names(matchProjects(choices, query))

  expect(found('etoile bakery')).toEqual(['Bakery Website Café Étoile'])
  expect(found(' CAFÉ ')).toEqual(['Bakery Website Café Étoile'])
  // The space of a Japanese keyboard.
  expect(found('cafe　bakery')).toEqual(['Bakery Website Café Étoile'])
  expect(found('side project-v2')).toEqual(['my_side-project.v2'])
  expect(found('bakery zebra')).toEqual([])
})

it('puts the projects with a word that begins as typed before ones that only contain it, else keeps the order', () => {
  const choices = projectsNamed(['Rebaked', 'Website (bakery)', 'Unbaked', 'Bakery orders'])
  const found = (query: string) => names(matchProjects(choices, query))

  expect(found('bak')).toEqual(['Website (bakery)', 'Bakery orders', 'Rebaked', 'Unbaked'])
  // Each word typed has to begin one: "site" is within "Website".
  expect(names(matchProjects(projectsNamed(['Website bakery', 'Bakery site']), 'site bak'))).toEqual([
    'Bakery site',
    'Website bakery'
  ])
})

it('finds a project by each of its agents, also where the list does not name them', () => {
  const website = { createdAt: 1, id: 'web', name: 'Website' }
  const notes = { agents: ['default', 'scout'], backend: true, createdAt: 2, id: 'notes', name: 'Notes' }
  const all = { ...projectsOf(hermes, website, notes), ...projectsOf(scout, website, notes) }
  const found = (query: string) => said(matchProjects(projectChoices([hermes, scout], all), query))

  expect(found('scout web')).toEqual([['Website', 'Scout']])
  expect(found('hermes')).toEqual([
    ['Website', 'Hermes'],
    ['Notes', undefined]
  ])
  expect(found('no scout')).toEqual([['Notes', undefined]])
  expect(found('zebra')).toEqual([])
})

it('goes by every agent’s copy where one of them says that the project is shared, though the chosen one does not yet', () => {
  const chosen = { owner: owner(null, 'default'), projectId: 'web' }
  const alone = { ...shared, agents: ['default'] }
  const all = { ...projectsOf(hermes, alone), ...projectsOf(scout, shared), ...projectsOf(studioScout, shared) }
  $portalAgentProjects.set(all)

  expect(projectCopies(all, chosen).map(copy => [copy.owner.connectionId, copy.owner.profile])).toEqual([
    [null, 'default'],
    [null, 'scout']
  ])

  // The same id in a project that each agent keeps to itself is another project.
  const apart = { ...projectsOf(hermes, alone), ...projectsOf(scout, { ...shared, agents: ['scout'] }) }
  $portalAgentProjects.set(apart)
  expect(projectCopies(apart, chosen)).toHaveLength(1)
})
