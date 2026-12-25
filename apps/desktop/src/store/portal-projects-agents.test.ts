// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { agentsOnMachine, backendProfileOf } from '@/app/chat/sidebar/portal/portal-share-agents'
import type { SimplifiedAgent } from '@/app/chat/sidebar/use-simplified-agents'
import { agentSidebarKey } from '@/store/agent-sidebar-preferences'
import type * as GatewayStore from '@/store/gateway'
import {
  $portalAgentProjects,
  agentPortalProjectsFor,
  mergeBackendPortalProjects,
  type PortalProject
} from '@/store/portal-projects'
import { setPortalProjectSettledSynced } from '@/store/portal-projects-settle'
import { removePortalProjectAgentSynced, setPortalProjectAgentsSynced } from '@/store/portal-projects-sync'

const requestGatewayForAgent = vi.fn()

vi.mock('@/store/gateway', async importOriginal => ({
  ...(await importOriginal<typeof GatewayStore>()),
  activeGatewayConnectionId: () => 'ham',
  requestGatewayForAgent: (...args: unknown[]) => requestGatewayForAgent(...args)
}))

const owner = { connectionId: 'ham', profile: 'default' }

function project(agents: string[]): PortalProject {
  return { agents, backend: true, createdAt: 1, id: 'p_shared', name: 'Shared', path: '/srv/shared' }
}

beforeEach(() => {
  window.localStorage.clear()
  $portalAgentProjects.set({})
  requestGatewayForAgent.mockReset()
})

describe('setPortalProjectAgentsSynced', () => {
  it('patches every affected agent and calls projects.set_agents', async () => {
    mergeBackendPortalProjects(owner, [
      { agents: ['default'], created_at: 1, id: 'p_shared', name: 'Shared', primary_path: '/srv/shared' }
    ])
    requestGatewayForAgent.mockImplementation((_connection, _profile, method) =>
      method === 'projects.set_agents'
        ? Promise.resolve({ project: { agents: ['default', 'ops'], id: 'p_shared' } })
        : Promise.resolve({
            projects: [
              { agents: ['default', 'ops'], created_at: 1, id: 'p_shared', name: 'Shared', primary_path: '/srv/shared' }
            ]
          })
    )

    setPortalProjectAgentsSynced(owner, project(['default']), ['default', 'ops'])

    expect(
      agentPortalProjectsFor($portalAgentProjects.get(), owner).projects.find(row => row.id === 'p_shared')?.agents
    ).toEqual(['default', 'ops'])
    expect(requestGatewayForAgent).toHaveBeenCalledWith(
      'ham',
      'default',
      'projects.set_agents',
      { agents: ['default', 'ops'], id: 'p_shared', profile: 'default' },
      expect.anything(),
      undefined,
      { spawnPriority: 'foreground' }
    )
  })

  it('removes this agent locally and refreshes the agents it was shared with', async () => {
    mergeBackendPortalProjects(owner, [
      { agents: ['default', 'ops'], created_at: 1, id: 'p_shared', name: 'Shared', primary_path: '/srv/shared' }
    ])
    requestGatewayForAgent.mockImplementation((_connection, _profile, method) =>
      method === 'projects.set_agents'
        ? Promise.resolve({ project: { agents: ['ops'], id: 'p_shared' } })
        : Promise.resolve({ projects: [] })
    )

    expect(removePortalProjectAgentSynced(owner, project(['default', 'ops']))).toBe(true)
    expect(
      agentPortalProjectsFor($portalAgentProjects.get(), owner).projects.find(row => row.id === 'p_shared')
    ).toBeUndefined()
    expect(removePortalProjectAgentSynced(owner, project(['default']))).toBe(false)

    await vi.waitFor(() =>
      expect(requestGatewayForAgent).toHaveBeenCalledWith(
        'ham',
        'ops',
        'projects.list',
        { profile: 'ops' },
        expect.anything()
      )
    )
  })
})

describe('setPortalProjectSettledSynced', () => {
  const listed = (settled_at: null | number) => ({
    projects: [
      {
        agents: ['default', 'ops'],
        created_at: 1,
        id: 'p_shared',
        name: 'Shared',
        primary_path: '/srv/shared',
        settled_at
      }
    ]
  })

  it.each([
    ['settling', true, 50],
    ['reopening', false, null]
  ])('%s a shared project changes it for this agent alone', async (_name, settled, settledAt) => {
    mergeBackendPortalProjects(owner, listed(settled ? null : 50).projects)
    requestGatewayForAgent.mockResolvedValue(listed(settledAt))

    await setPortalProjectSettledSynced(owner, project(['default', 'ops']), settled)
    // Let a read for another agent, if one were started, reach the gateway.
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(agentPortalProjectsFor($portalAgentProjects.get(), owner).projects[0].settledAt).toBe(settledAt ?? undefined)
    // The mark is this agent's own: the agents the project is shared with have nothing new to read.
    expect(requestGatewayForAgent.mock.calls.map(call => call.slice(0, 3))).toEqual([
      ['ham', 'default', 'projects.settle']
    ])
  })

  it('an Undo takes back the settle it was made for, and leaves a later one as it is', async () => {
    requestGatewayForAgent.mockResolvedValueOnce(listed(50))
    const mark = await setPortalProjectSettledSynced(owner, project(['default']), true)
    expect(mark).toBe(50)

    // Another window reopened the project meanwhile, and settled it anew.
    requestGatewayForAgent.mockResolvedValueOnce(listed(80))
    await setPortalProjectSettledSynced(owner, project(['default']), false, mark)

    expect(requestGatewayForAgent.mock.lastCall![3]).toMatchObject({ reopen: true, settled_at: 50 })
    expect(agentPortalProjectsFor($portalAgentProjects.get(), owner).projects[0].settledAt).toBe(80)
  })

  it('does the same for a project only this window has', async () => {
    const { backend: _backend, ...local } = project(['default'])
    $portalAgentProjects.set({ [agentSidebarKey(owner)]: { projects: [local], sessionProject: {} } })
    const settledAt = () => agentPortalProjectsFor($portalAgentProjects.get(), owner).projects[0].settledAt
    await setPortalProjectSettledSynced(owner, local, true)
    const first = settledAt()!
    await new Promise(resolve => setTimeout(resolve, 5))
    await setPortalProjectSettledSynced(owner, local, true)
    const second = settledAt()!
    expect(second).toBeGreaterThan(first)

    await setPortalProjectSettledSynced(owner, local, false, first)
    expect(settledAt()).toBe(second)
    await setPortalProjectSettledSynced(owner, local, false, second)
    expect(settledAt()).toBeUndefined()
  })

  it('takes back whichever settle there is on a gateway that cannot tell them apart', async () => {
    requestGatewayForAgent
      .mockRejectedValueOnce(
        new Error('settled_at: Extra inputs are not permitted — the backend is out of sync (different versions)')
      )
      .mockResolvedValueOnce(listed(null))

    await setPortalProjectSettledSynced(owner, project(['default']), false, 50)
    expect(requestGatewayForAgent.mock.lastCall![3]).toEqual({ id: 'p_shared', profile: 'default', reopen: true })
    expect(agentPortalProjectsFor($portalAgentProjects.get(), owner).projects[0].settledAt).toBeUndefined()
  })
})

describe('agentsOnMachine', () => {
  it('dedupes rows by the backend target profile', () => {
    const agents = [
      { connectionId: 'box', id: 'a', label: 'Alias', profile: 'alias', targetProfile: 'work' },
      { connectionId: 'box', id: 'b', label: 'Work', profile: 'work', targetProfile: 'work' },
      { connectionId: 'other', id: 'c', label: 'Other', profile: 'work' }
    ] as unknown as SimplifiedAgent[]

    expect(agentsOnMachine(agents, 'box').map(backendProfileOf)).toEqual(['work'])
  })
})
