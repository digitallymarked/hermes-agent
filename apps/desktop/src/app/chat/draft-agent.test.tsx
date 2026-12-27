// The agent chosen in a new chat's message box: its first message goes there and nowhere else, every other new chat starts
// with the agent it started with before, and what is open beside it stays as it is.
import { useStore } from '@nanostores/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useFreshSessionRequest } from '@/app/contrib/wiring-effects'
import { DeleteProfileDialog } from '@/app/profiles/delete-profile-dialog'
import { routeSessionId } from '@/app/routes'
import { useRouteResume } from '@/app/session/hooks/use-route-resume'
import { useSessionActions } from '@/app/session/hooks/use-session-actions'
import { prepareDefaultNewSession } from '@/app/session/new-session-route'
import { disconnectSavedConnection } from '@/app/settings/disconnect-connection'
import { useOverlayRouting } from '@/app/shell/hooks/use-overlay-routing'
import type { ClientSessionState } from '@/app/types'
import { I18nProvider } from '@/i18n'
import { createClientSessionState } from '@/lib/chat-runtime'
import { agentSidebarKey } from '@/store/agent-sidebar-preferences'
import { $inboxProject, setInboxSidebar } from '@/store/chat-inbox'
import {
  clearSessionDraft,
  type ComposerAttachment,
  freshDraftScope,
  stashedDraftScopes,
  stashSessionDraft,
  takeSessionDraft
} from '@/store/composer'
import { $connectionsRegistry } from '@/store/connection-registry-state'
import { $defaultProfileRoute, clearProfilePick } from '@/store/default-profile'
import { $tabsChangingAgent, agentChosenFor } from '@/store/draft-agent'
import { $fleetRoster } from '@/store/fleet-roster'
import { ensureGatewayForAgent, requestGatewayForAgent } from '@/store/gateway'
import { publishRequestConnection } from '@/store/gateway-request-scope'
import { $notifications, clearNotifications } from '@/store/notifications'
import { $portalAgentProjects, armPortalProjectNewChat } from '@/store/portal-projects'
import {
  $activeGatewayProfile,
  $gatewaySwapTarget,
  $newChatProfile,
  $newChatRoute,
  captureNewChatSource,
  ensureGatewayAgent,
  newSessionInAgent,
  resolveNewChatOwnerRoute
} from '@/store/profile'
import { $projectScope, ALL_PROJECTS } from '@/store/project-scope'
import {
  $currentCwd,
  $currentReasoningEffort,
  $freshDraftReady,
  $gatewayState,
  $selectedStoredSessionId,
  _resetSessionOwnerHintsForTests,
  getSessionOwnerHint,
  setActiveSessionId,
  setConnection,
  setCurrentCwd,
  setCurrentCwdExplicit,
  setCurrentFastMode,
  setCurrentReasoningEffort,
  setCurrentServiceTier,
  setFreshDraftReady,
  setSelectedStoredSessionId,
  setSessions
} from '@/store/session'
import {
  $sessionStates,
  $sessionTiles,
  openSessionTile,
  publishSessionState,
  saveTiles,
  type SessionTileDelegate,
  setSessionTileDelegate
} from '@/store/session-states'
import { $shellChoice } from '@/store/shell-variant'
import { stubMenuDomApis, stubResizeObserver } from '@/test/jsdom'

import { giveDraftTo, moveDraftTab, useDraftAgents } from './draft-agent'
import { isUntouchedDraftTile } from './reuse-draft-tab'
import { SessionTilePane, startTileBackendIdentityGuard } from './session-tile'
import { useOrchestrator } from './sidebar/inbox/use-orchestrator'
import { newSessionSplitTarget, startSimplifiedAgentSession } from './sidebar/simplified-new-session-model'

/** The gateway the window is on, and one that does not answer. */
const wire = vi.hoisted(() => ({ away: '', connectionId: 'local' as null | string }))

vi.mock('@/store/gateway', async original => ({
  ...(await original<Record<string, unknown>>()),
  activeGatewayConnectionId: () => wire.connectionId,
  ensureGatewayForAgent: vi.fn(async (connectionId: string, profile: string) => {
    if (connectionId === wire.away) {
      return false
    }

    wire.connectionId = connectionId
    publishRequestConnection(connectionId, profile)

    return true
  }),
  requestGatewayForAgent: vi.fn(),
  retainGatewayForAgent: vi.fn(async () => () => undefined),
  retainGatewayForSessionTurn: vi.fn(async () => () => undefined)
}))
vi.mock('@/components/assistant-ui/thread', () => ({ Thread: () => null }))

const HERMES = { connectionId: 'local', profile: 'default' }
const ATLAS = { connectionId: 'local', profile: 'atlas' }
const STUDIO_ATLAS = { connectionId: 'studio', profile: 'atlas' }

const requestGateway = vi.fn()

function publish(runtimeId: string, patch: Partial<ClientSessionState>): ClientSessionState {
  const state = { ...($sessionStates.get()[runtimeId] ?? createClientSessionState()), ...patch }

  publishSessionState(runtimeId, state)

  return state
}

function mountActions() {
  const ref = <T,>(current: T) => ({ current })

  return renderHook(() => {
    const actions = useSessionActions({
      activeSessionId: null,
      activeSessionIdRef: ref<string | null>(null),
      busyRef: ref(false),
      creatingSessionRef: ref(false),
      ensureSessionState: (runtimeId, storedSessionId) => publish(runtimeId, { storedSessionId }),
      getRouteToken: () => 'route',
      getRoutedStoredSessionId: () => null,
      navigate: vi.fn(),
      requestGateway,
      resetViewSync: vi.fn(),
      routedSessionId: null,
      runtimeIdByStoredSessionIdRef: ref(new Map()),
      selectedStoredSessionId: null,
      selectedStoredSessionIdRef: ref<string | null>(null),
      sessionStateByRuntimeIdRef: ref(new Map()),
      syncSessionStateToView: vi.fn(),
      updateSessionState: (runtimeId, _update, storedSessionId) => publish(runtimeId, { storedSessionId })
    })

    useDraftAgents(actions.openNewSessionTile)

    return actions
  }).result
}

/** Which agent on which gateway each chat was made with, and what was asked for. */
const creates = () =>
  vi
    .mocked(requestGatewayForAgent)
    .mock.calls.filter(([, , method]) => method === 'session.create')
    .map(([connectionId, profile, , params]) => ({ connectionId, params, profile }))

const windowIsWith = () => ({ connectionId: wire.connectionId, profile: $activeGatewayProfile.get() })

/** Whatever the window is on its way to, it is there. */
const arrived = () => act(() => vi.waitFor(() => expect($gatewaySwapTarget.get()).toBeNull()))

const choose = async (agent: typeof HERMES) => {
  act(() => giveDraftTo(agent))
  await arrived()
}

const listAgents = (listed: (typeof HERMES)[], ...sources: { connectionId: string; error: string }[]) =>
  $fleetRoster.set({
    agents: listed.map(({ connectionId, profile }) => ({
      connectionId,
      connectionKind: connectionId === 'local' ? 'local' : 'ssh',
      connectionLabel: connectionId === 'local' ? 'This device' : 'Studio',
      profile,
      profileMetadata: { display_name: profile === 'atlas' ? 'Atlas' : 'Hermes' }
    })),
    primaryConnectionId: 'local',
    sources
  } as never)

beforeEach(async () => {
  let made = 0

  requestGateway.mockReset()
  vi.mocked(requestGatewayForAgent).mockReset()
  vi.mocked(requestGatewayForAgent).mockImplementation(async (_connectionId, _profile, method, params) => {
    if (method !== 'session.create') {
      return { admission_id: params?.submission_id, status: 'started' } as never
    }

    made += 1

    return { info: {}, session_id: `runtime-${made}`, stored_session_id: `stored-${made}` } as never
  })
  _resetSessionOwnerHintsForTests()
  wire.away = ''
  wire.connectionId = 'local'
  publishRequestConnection('local', 'default')
  $shellChoice.set(true)
  setInboxSidebar(true)
  $activeGatewayProfile.set('default')
  $projectScope.set(ALL_PROJECTS)
  window.hermesDesktop = { getConnectionFor: async (agent: object) => ({ ...agent, mode: 'remote' }) } as never
  setConnection({ connectionId: 'local', mode: 'local' } as never)
  setCurrentReasoningEffort('')
  setCurrentFastMode(false)
  setCurrentServiceTier('')
  startSimplifiedAgentSession(HERMES)
  await arrived()
})

afterEach(() => {
  cleanup()
  setSelectedStoredSessionId(null)
  setActiveSessionId(null)
  $newChatRoute.set(null)
  $newChatProfile.set(null)
  captureNewChatSource(null)
  $defaultProfileRoute.set(null)
  clearProfilePick()

  for (const profile of ['scout', 'default']) {
    $activeGatewayProfile.set(profile)
    saveTiles([])
  }

  $sessionStates.set({})
  stashedDraftScopes().forEach(clearSessionDraft)
  setConnection(null)
  publishRequestConnection(null, 'default')
  setSessions([])
  $fleetRoster.set(null)
  $connectionsRegistry.set(null)
  clearNotifications()
  $shellChoice.set(null)
  Reflect.deleteProperty(window, 'hermesDesktop')
})

describe('the first message of a new chat', () => {
  it('goes to the agent chosen for it, on the gateway it was chosen on', async () => {
    const actions = mountActions()

    await choose(STUDIO_ATLAS)
    await act(() => actions.current.createBackendSessionForSend('Map a two-day hike.'))

    expect(creates()).toMatchObject([{ ...STUDIO_ATLAS, params: { profile: 'atlas' } }])
    expect(getSessionOwnerHint('stored-1')).toMatchObject(STUDIO_ATLAS)
  })

  it('tells two agents of one name apart by their machine', async () => {
    const actions = mountActions()

    await choose(STUDIO_ATLAS)
    await choose(ATLAS)
    await act(() => actions.current.createBackendSessionForSend())

    expect(creates()).toMatchObject([ATLAS])
  })

  it('goes nowhere when that agent cannot be reached', async () => {
    const actions = mountActions()

    wire.away = 'studio'
    vi.mocked(requestGatewayForAgent).mockRejectedValue(new Error('studio is away'))
    await choose(STUDIO_ATLAS)

    await act(() => expect(actions.current.createBackendSessionForSend()).rejects.toThrow('studio is away'))
    expect(creates()).toMatchObject([STUDIO_ATLAS])
    expect(resolveNewChatOwnerRoute()).toMatchObject(STUDIO_ATLAS)
  })

  it.each([
    ['before the window is with the chosen one', () => act(() => giveDraftTo(STUDIO_ATLAS))],
    ['as soon as it is', () => choose(STUDIO_ATLAS)]
  ])('takes no setting of the agent before along, sent %s', async (_when, chosen) => {
    const actions = mountActions()

    setCurrentReasoningEffort('high')
    setCurrentFastMode(true)
    await chosen()
    await act(() => actions.current.createBackendSessionForSend())

    // Nor "normal speed", which its gateway would put over the agent's own.
    for (const setting of ['reasoning_effort', 'fast', 'service_tier']) {
      expect(creates()[0].params).not.toHaveProperty(setting)
    }
  })

  it.each([
    {
      effort: 'high',
      taken: { reasoning_effort: 'high' },
      tier: '',
      what: 'the effort set in its box, and no speed yet'
    },
    { effort: '', taken: { fast: false }, tier: 'normal', what: 'the speed set in its box, normal as it is' },
    {
      effort: 'low',
      taken: { fast: true, reasoning_effort: 'low' },
      tier: 'priority',
      what: 'the settings of its own agent, once they are read'
    }
  ])('takes along $what', async ({ effort, taken, tier }) => {
    const actions = mountActions()

    await choose(STUDIO_ATLAS)
    setCurrentReasoningEffort(effort)
    setCurrentFastMode(tier === 'priority')
    setCurrentServiceTier(tier)
    await act(() => actions.current.createBackendSessionForSend())

    const { fast, reasoning_effort } = creates()[0].params ?? {}

    expect({ fast, reasoning_effort }).toEqual(taken)
  })

  it('takes them along as before while the sidebar is by agent', async () => {
    const actions = mountActions()

    setInboxSidebar(false)
    setCurrentReasoningEffort('high')
    newSessionInAgent(STUDIO_ATLAS)
    await act(() => actions.current.createBackendSessionForSend())

    expect(creates()[0].params).toMatchObject({ fast: false, reasoning_effort: 'high' })
  })
})

describe('what its box offers', () => {
  it('is that of the chosen agent, whose gateway the window goes to', async () => {
    mountActions()
    await choose(STUDIO_ATLAS)

    expect(windowIsWith()).toEqual(STUDIO_ATLAS)
  })

  it('is so again after a look at another chat', async () => {
    mountActions()
    await choose(STUDIO_ATLAS)

    act(() => setSelectedStoredSessionId('with-hermes'))
    await act(() => ensureGatewayAgent('local', 'default'))
    expect(windowIsWith()).toEqual(HERMES)

    act(() => setSelectedStoredSessionId(null))
    await arrived()
    expect(windowIsWith()).toEqual(STUDIO_ATLAS)
  })

  it.each([
    ['was deleted', () => listAgents([HERMES, { connectionId: 'studio', profile: 'default' }])],
    ['went with its machine', () => $connectionsRegistry.set({ connections: [{ id: 'local' }] } as never)]
  ])('is nothing to ask for any more once that one %s, and the box says so already', async (_how, goes) => {
    mountActions()
    listAgents([HERMES, STUDIO_ATLAS])
    await choose(STUDIO_ATLAS)
    act(() => setSelectedStoredSessionId('with-hermes'))
    await act(() => ensureGatewayAgent('local', 'default'))
    goes()
    wire.away = 'studio'
    vi.mocked(ensureGatewayForAgent).mockClear()

    act(() => setSelectedStoredSessionId(null))
    await arrived()
    expect(ensureGatewayForAgent).not.toHaveBeenCalled()
    expect($notifications.get()).toEqual([])
  })

  it('stays what the open chat has when that is opened before the agent answers', async () => {
    mountActions()
    act(() => giveDraftTo(STUDIO_ATLAS))
    act(() => setSelectedStoredSessionId('with-hermes'))
    await arrived()

    expect(windowIsWith()).toEqual(HERMES)
  })
})

describe('the new chats after it', () => {
  it('start with the usual agent', async () => {
    const actions = mountActions()

    await choose(STUDIO_ATLAS)
    act(() => actions.current.startFreshSessionDraft())
    await act(() => actions.current.createBackendSessionForSend())

    expect(creates()).toMatchObject([HERMES])
  })

  it('start with the usual agent once the draft is a chat of its own', async () => {
    const actions = mountActions()

    await choose(STUDIO_ATLAS)
    await act(() => actions.current.createBackendSessionForSend())

    expect(resolveNewChatOwnerRoute()).toMatchObject(HERMES)
  })

  it('start with the usual agent after a launch too, when no new chat has named one yet', async () => {
    const actions = mountActions()

    $newChatRoute.set(null)
    $newChatProfile.set(null)
    captureNewChatSource(null)
    await choose(STUDIO_ATLAS)
    await act(() => actions.current.createBackendSessionForSend())

    expect(resolveNewChatOwnerRoute()).toMatchObject(HERMES)
  })

  it('start with the usual agent in a tab beside it, while it is still unsent', async () => {
    const actions = mountActions()

    await choose(STUDIO_ATLAS)
    await act(() => actions.current.openNewSessionTile('center'))

    expect(creates()).toMatchObject([HERMES])
    // The draft keeps its own.
    expect(resolveNewChatOwnerRoute()).toMatchObject(STUDIO_ATLAS)
  })

  it('start with the usual agent from Quick Entry, while it is still unsent', async () => {
    const actions = mountActions()

    await choose(STUDIO_ATLAS)
    await act(async () => void (await actions.current.submitTextToNewSession('What is the weather?')))

    expect(creates()).toMatchObject([HERMES])
  })

  it.each([
    { chosen: ATLAS, saved: null, where: 'on this machine' },
    { chosen: STUDIO_ATLAS, saved: null, where: 'on another machine' },
    { chosen: STUDIO_ATLAS, saved: { connectionId: 'office', profile: 'scout' }, where: 'beside a saved default' }
  ])('start where they did, by every way there is, once an agent was chosen $where', async ({ chosen, saved }) => {
    const actions = mountActions()
    // The sidebar's New chat, its shortcuts and a split drawn from it.
    const sidebar = renderHook(() => useOrchestrator()).result

    act(() => $defaultProfileRoute.set(saved))

    const usual = saved ?? HERMES

    const startEveryWay = async () => {
      const before = creates().length

      await act(() => actions.current.openNewSessionTile('center'))
      await act(() => actions.current.openNewSessionTile('right', newSessionSplitTarget(sidebar.current)))
      act(() => startSimplifiedAgentSession(sidebar.current))
      await arrived()
      await act(() => actions.current.createBackendSessionForSend())

      return creates().slice(before)
    }

    await choose(chosen)
    expect(await startEveryWay()).toMatchObject([usual, usual, usual])

    // And so once such a chat was sent, whose agent the window is still with.
    act(() => actions.current.startFreshSessionDraft())
    await choose(chosen)
    await act(() => actions.current.createBackendSessionForSend())
    expect(windowIsWith()).toEqual(chosen)
    expect(await startEveryWay()).toMatchObject([usual, usual, usual])
  })

  it('start on the machine that the person goes to, as ever, and not on that of the draft they come back to', async () => {
    const sidebar = renderHook(() => useOrchestrator()).result

    mountActions()
    await choose(STUDIO_ATLAS)
    expect(sidebar.current).toEqual(HERMES)

    act(() => setSelectedStoredSessionId('at-the-office'))
    await act(() => ensureGatewayAgent('office', 'atlas'))
    expect(sidebar.current).toEqual({ connectionId: 'office', profile: 'default' })

    act(() => setSelectedStoredSessionId(null))
    await arrived()
    expect(windowIsWith()).toEqual(STUDIO_ATLAS)
    expect(sidebar.current).toEqual({ connectionId: 'office', profile: 'default' })
  })

  it('go on with the agent last picked for them, however many follow', async () => {
    const actions = mountActions()

    // Over a saved default, as from an agent's page.
    $defaultProfileRoute.set({ connectionId: 'office', profile: 'scout' })
    newSessionInAgent(HERMES)
    await arrived()
    await choose(STUDIO_ATLAS)

    for (const _nth of ['first', 'second']) {
      act(() => prepareDefaultNewSession())
      act(() => actions.current.startFreshSessionDraft())
      await arrived()
      expect(resolveNewChatOwnerRoute()).toMatchObject(HERMES)
    }
  })

  it('leave the saved default alone', async () => {
    const saved = { connectionId: 'local', profile: 'default' }

    $defaultProfileRoute.set(saved)
    await choose(STUDIO_ATLAS)

    expect($defaultProfileRoute.get()).toBe(saved)
  })

  it('leave the draft its agent when it is only left for another chat', async () => {
    const draft = freshDraftScope()

    await choose(STUDIO_ATLAS)
    act(() => setSelectedStoredSessionId('another-chat'))
    act(() => setSelectedStoredSessionId(null))
    await arrived()

    expect(freshDraftScope()).toBe(draft)
    expect(resolveNewChatOwnerRoute()).toMatchObject(STUDIO_ATLAS)
  })
})

describe('started in a project', () => {
  /** With Hermes, which shares the project with Atlas on this machine. */
  async function startInProject() {
    const actions = mountActions()
    const project = { agents: ['default', 'atlas'], backend: true, createdAt: 1, id: 'p-hike', name: 'Hike' }

    $portalAgentProjects.set(
      Object.fromEntries(
        [HERMES, ATLAS].map(owner => [agentSidebarKey(owner), { projects: [project], sessionProject: {} }])
      )
    )
    $inboxProject.set({ owner: HERMES, projectId: 'p-hike' })
    armPortalProjectNewChat(HERMES, 'p-hike', [], null, { backend: true })
    act(() => startSimplifiedAgentSession(HERMES, { preservePendingProject: true }))
    act(() => actions.current.startFreshSessionDraft({ rotateFreshDraftKey: false, workspaceTarget: '/work/hike' }))
    await arrived()

    return actions
  }

  afterEach(() => {
    $portalAgentProjects.set({})
    $inboxProject.set(null)
  })

  it('stays in it with an agent that shares it', async () => {
    const actions = await startInProject()

    await choose(ATLAS)
    await act(() => actions.current.createBackendSessionForSend())

    expect(creates()).toMatchObject([{ ...ATLAS, params: { cwd: '/work/hike', project_id: 'p-hike' } }])
    expect($inboxProject.get()).toMatchObject({ projectId: 'p-hike' })
  })

  it('leaves it with one that does not, and its row stays in the list', async () => {
    const actions = await startInProject()

    await choose(STUDIO_ATLAS)
    await act(() => actions.current.createBackendSessionForSend())

    expect(creates()).toMatchObject([STUDIO_ATLAS])
    expect(creates()[0].params).not.toHaveProperty('project_id')
    expect(creates()[0].params).not.toHaveProperty('cwd')
    expect($inboxProject.get()).toBeNull()
  })
})

describe('in the web app, whose address names the usual agent', () => {
  const STUDIO_HERMES = { connectionId: 'studio', profile: 'default' }

  beforeEach(() => void (window.document.documentElement.dataset.hermesDesktopHost = 'browser'))

  afterEach(() => {
    delete window.document.documentElement.dataset.hermesDesktopHost
    window.history.replaceState(null, '', '/')
  })

  /** A new chat with the usual agent, at its address. */
  async function mountRoute(usual: typeof HERMES, address: string) {
    const ref = <T,>(current: T) => ({ current })

    act(() => startSimplifiedAgentSession(usual))
    window.history.replaceState(null, '', address)

    const route = renderHook(
      (props: { gatewayState: string }) =>
        useRouteResume({
          activeSessionId: null,
          activeSessionIdRef: ref<string | null>(null),
          creatingSessionRef: ref(false),
          currentView: 'chat',
          freshDraftReady: true,
          locationPathname: '/',
          locationSearch: address.split('#/')[1],
          resumeExhaustedSessionId: null,
          resumeFailedSessionId: null,
          resumeSession: vi.fn(),
          routedSessionId: null,
          runtimeIdByStoredSessionIdRef: ref(new Map()),
          selectedStoredSessionId: null,
          selectedStoredSessionIdRef: ref<string | null>(null),
          sessionResumeRequest: null,
          startFreshSessionDraft: vi.fn(),
          ...props
        }),
      { initialProps: { gatewayState: 'open' } }
    )

    await arrived()

    return route
  }

  const back = () => act(() => void window.dispatchEvent(new PopStateEvent('popstate')))

  it('keeps the chosen one as Back returns to it', async () => {
    await mountRoute(HERMES, '/?profile=default#/')
    await choose(STUDIO_ATLAS)
    back()
    await arrived()

    expect(resolveNewChatOwnerRoute()).toMatchObject(STUDIO_ATLAS)
    expect(windowIsWith()).toEqual(STUDIO_ATLAS)
  })

  it('keeps the chosen one as the gateway comes back', async () => {
    const route = await mountRoute(STUDIO_HERMES, '/#/?connection=studio&profile=default')

    await choose(ATLAS)
    act(() => route.rerender({ gatewayState: 'connecting' }))
    act(() => route.rerender({ gatewayState: 'open' }))
    await arrived()

    expect(resolveNewChatOwnerRoute()).toMatchObject(ATLAS)
    expect(windowIsWith()).toEqual(ATLAS)
  })

  it('gives way to an address that names a third', async () => {
    await mountRoute(HERMES, '/?profile=default#/')
    await choose(STUDIO_ATLAS)
    window.history.replaceState(null, '', '/?profile=scout#/')
    back()
    await arrived()

    expect(resolveNewChatOwnerRoute()).toMatchObject({ connectionId: 'local', profile: 'scout' })
  })
})

describe('with another chat beside it', () => {
  const FILE: ComposerAttachment = { id: 'file:/route.gpx', kind: 'file', label: 'route.gpx', path: '/route.gpx' }
  const tabs = () =>
    $sessionTiles
      .get()
      .map(({ dir, error, ownerRoute, storedSessionId }) => [storedSessionId, dir, error ?? ownerRoute])

  /** An unsent chat with Hermes in a pane to the right, with something typed in it. */
  async function openDraftBeside() {
    const actions = mountActions()

    await act(() => actions.current.openNewSessionTile('right', { listed: false, ...newSessionSplitTarget(HERMES) }))
    stashSessionDraft('stored-1', 'Map a two-day hike.', [FILE])

    return actions
  }

  let stopGuard: () => void

  // As the app does from its start: it takes a tab of another machine than the window's for a stale one.
  beforeEach(() => void (stopGuard = startTileBackendIdentityGuard()))
  afterEach(() => stopGuard())

  const openBeside = (chat: string, ownerRoute: typeof HERMES) =>
    act(() => openSessionTile(chat, 'right', undefined, undefined, { ownerRoute, workspaceMode: 'sessions' }))

  it('leaves that where it is', async () => {
    const actions = mountActions()

    openBeside('with-hermes', HERMES)
    await choose(STUDIO_ATLAS)
    expect(tabs()).toEqual([['with-hermes', 'right', HERMES]])

    await act(() => actions.current.createBackendSessionForSend())
    act(() => setSelectedStoredSessionId('stored-1'))
    // A reconnect says again which machine the window is on.
    act(() => setConnection(connection => ({ ...connection! })))
    expect(tabs()).toEqual([['with-hermes', 'right', HERMES]])
  })

  it('shows each agent its own again once the window goes to one for a chat of its', async () => {
    mountActions()
    openBeside('with-hermes', HERMES)
    await act(() => ensureGatewayAgent('local', 'scout'))
    openBeside('with-scout', { connectionId: 'local', profile: 'scout' })
    await act(() => ensureGatewayAgent('local', 'default'))
    await choose(STUDIO_ATLAS)
    expect(tabs()).toEqual([['with-hermes', 'right', HERMES]])

    act(() => setSelectedStoredSessionId('another-with-scout'))
    await act(() => ensureGatewayAgent('local', 'scout'))
    expect($sessionTiles.get().map(tile => tile.storedSessionId)).toEqual(['with-scout'])
  })

  it('gives each of two new chats an agent of its own', async () => {
    const actions = await openDraftBeside()

    await act(() => moveDraftTab('stored-1', STUDIO_ATLAS))

    // The window is main's: the chat in the pane has its own gateway.
    expect(windowIsWith()).toEqual(HERMES)
    expect(resolveNewChatOwnerRoute()).toMatchObject(HERMES)

    await choose(ATLAS)
    await act(() => actions.current.createBackendSessionForSend())

    expect(creates()).toMatchObject([HERMES, STUDIO_ATLAS, ATLAS])
    expect(tabs()).toEqual([['stored-2', 'right', STUDIO_ATLAS]])
  })

  it('takes what is typed and attached in a pane along to its new agent', async () => {
    await openDraftBeside()
    await act(() => moveDraftTab('stored-1', STUDIO_ATLAS))

    expect(takeSessionDraft('stored-2')).toMatchObject({ attachments: [FILE], text: 'Map a two-day hike.' })
    expect(takeSessionDraft('stored-1')).toEqual({ attachments: [], text: '' })
  })

  it.each([
    ['is with its new agent', { info: { cwd: '/home/atlas' }, session_id: 'runtime-2', stored_session_id: 'stored-2' }],
    ['could not be', { session_id: 'runtime-2' }]
  ])('keeps the folder picked for the new chat in main when the pane %s', async (_how, created) => {
    const actions = await openDraftBeside()

    setCurrentCwd('/work/hermes')
    setCurrentCwdExplicit(true)
    vi.mocked(requestGatewayForAgent).mockResolvedValueOnce(created as never)
    await act(() => moveDraftTab('stored-1', STUDIO_ATLAS))
    expect($currentCwd.get()).toBe('/work/hermes')

    await act(() => actions.current.createBackendSessionForSend())
    expect(creates().at(-1)).toMatchObject({ ...HERMES, params: { cwd: '/work/hermes', cwd_explicit: true } })
  })

  it('is not what the next new chat opens, blank as it is', async () => {
    const standsInForNewChat = () => $sessionTiles.get().filter(isUntouchedDraftTile).length

    await openDraftBeside()
    clearSessionDraft('stored-1')
    expect(standsInForNewChat()).toBe(1)

    await act(() => moveDraftTab('stored-1', STUDIO_ATLAS))
    expect(standsInForNewChat()).toBe(0)
  })

  it('leaves the pane as it is when its new agent cannot be reached', async () => {
    await openDraftBeside()
    vi.mocked(requestGatewayForAgent).mockRejectedValue(new Error('studio is away'))
    await act(() => moveDraftTab('stored-1', STUDIO_ATLAS))

    expect(tabs()).toEqual([['stored-1', 'right', HERMES]])
    expect(takeSessionDraft('stored-1')).toMatchObject({ attachments: [FILE], text: 'Map a two-day hike.' })
  })

  it('leaves another chat alone that was opened at the pane while its new agent was not answering', async () => {
    await openDraftBeside()

    let refuse: (reason: Error) => void = () => undefined

    vi.mocked(requestGatewayForAgent).mockReturnValueOnce(new Promise((_answer, reject) => (refuse = reject)) as never)
    const moved = moveDraftTab('stored-1', STUDIO_ATLAS)

    act(() =>
      openSessionTile('other', 'center', 'session-tile:stored-1', 'session-tile:stored-1', {
        ownerRoute: ATLAS,
        workspaceMode: 'sessions'
      })
    )
    stashSessionDraft('other', 'Order new boots.', [])
    refuse(new Error('studio is away'))
    await act(() => moved)

    expect(tabs()).toEqual([
      ['stored-1', 'right', HERMES],
      ['other', 'center', ATLAS]
    ])
    expect(takeSessionDraft('other')).toEqual({ attachments: [], text: 'Order new boots.' })
    expect(takeSessionDraft('stored-1')).toMatchObject({ attachments: [FILE], text: 'Map a two-day hike.' })
  })

  it('puts its words over none that are in the chat opened for them', async () => {
    await openDraftBeside()
    stashSessionDraft('stored-2', 'Order new boots.', [])
    await act(() => moveDraftTab('stored-1', STUDIO_ATLAS))

    expect(tabs().map(([chat]) => chat)).toEqual(['stored-1', 'stored-2'])
    expect(takeSessionDraft('stored-2')).toEqual({ attachments: [], text: 'Order new boots.' })
    expect(takeSessionDraft('stored-1')).toMatchObject({ attachments: [FILE], text: 'Map a two-day hike.' })
  })

  it.each([
    ['was closed', () => saveTiles([]), []],
    ['has its first message', () => void publish('runtime-1', { busy: true }), [['stored-1', 'right', HERMES]]]
  ])('opens nothing in the place of a pane that %s before the new agent answered', async (_what, happens, left) => {
    await openDraftBeside()

    let answer: (created: unknown) => void = () => undefined

    vi.mocked(requestGatewayForAgent).mockReturnValueOnce(new Promise(resolve => (answer = resolve)) as never)
    const moved = moveDraftTab('stored-1', STUDIO_ATLAS)

    expect($tabsChangingAgent.get()).toEqual({ 'stored-1': STUDIO_ATLAS })
    await act(async () => happens())
    answer({ info: {}, session_id: 'runtime-2', stored_session_id: 'stored-2' })
    await act(() => moved)

    expect($tabsChangingAgent.get()).toEqual({})
    expect(tabs()).toEqual(left)
    expect(takeSessionDraft('stored-1')).toMatchObject({ text: 'Map a two-day hike.' })
  })

  describe('and its message box', () => {
    const avatars = () => screen.queryAllByRole('button', { name: /^New chat in: / })
    const agents = () => avatars().map(avatar => avatar.getAttribute('aria-label')?.replace('New chat in: ', ''))
    const box = () => window.document.querySelector<HTMLElement>('[data-slot="composer-rich-input"]')!
    const enter = () => fireEvent.keyDown(box(), { key: 'Enter' })

    const sent = () =>
      vi
        .mocked(requestGatewayForAgent)
        .mock.calls.filter(([, , method]) => method === 'prompt.submit')
        .map(([connectionId, profile, , params]) => ({ connectionId, profile, text: params?.text }))

    const chooseStudioAtlas = (pane: number) => {
      fireEvent.pointerDown(avatars()[pane], { button: 0, ctrlKey: false })
      fireEvent.click(screen.getByRole('menuitemradio', { name: /^Atlas.*Studio/ }))
    }

    /** Every pane there is, as the app draws it. */
    const Panes = () =>
      useStore($sessionTiles).map(({ storedSessionId }) => (
        <SessionTilePane key={storedSessionId} storedSessionId={storedSessionId} />
      ))

    const showPanes = () =>
      render(
        <I18nProvider configClient={null} initialLocale="en">
          <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <MemoryRouter>
              <Panes />
            </MemoryRouter>
          </QueryClientProvider>
        </I18nProvider>
      )

    beforeEach(() => {
      stubMenuDomApis()
      stubResizeObserver()
      $gatewayState.set('open')
      setSessionTileDelegate({
        updateSession: (runtimeId: string, update: (state: ClientSessionState) => ClientSessionState) =>
          publish(runtimeId, update($sessionStates.get()[runtimeId]))
      } as unknown as SessionTileDelegate)
      listAgents([HERMES, ATLAS, STUDIO_ATLAS])
    })

    afterEach(() => {
      cleanup()
      setSessionTileDelegate(null as never)
      $gatewayState.set('idle')
    })

    it('has the chosen agent at once, and sends nothing until the chat is with that one', async () => {
      await openDraftBeside()

      let arrives: () => void = () => undefined
      const underway = new Promise<void>(resolve => (arrives = resolve))
      const answer = vi.mocked(requestGatewayForAgent).getMockImplementation()!

      vi.mocked(requestGatewayForAgent).mockImplementation(async (...asked) => {
        if (asked[2] === 'session.create') {
          await underway
        }

        return answer(...asked)
      })
      clearSessionDraft('stored-1')
      stashSessionDraft('stored-1', 'Map a two-day hike.', [])
      showPanes()
      expect(agents()).toEqual(['Hermes · This device'])

      chooseStudioAtlas(0)
      expect(agents()).toEqual(['Atlas · Studio'])
      enter()
      expect(box().textContent).toBe('Map a two-day hike.')

      await act(async () => arrives())
      await waitFor(() => expect(tabs()).toEqual([['stored-2', 'right', STUDIO_ATLAS]]))
      expect(agents()).toEqual(['Atlas · Studio'])
      expect(box().textContent).toBe('Map a two-day hike.')
      expect(sent()).toEqual([])

      enter()
      await waitFor(() => expect(sent()).toEqual([{ ...STUDIO_ATLAS, text: 'Map a two-day hike.' }]))
      expect(agents()).toEqual([])
      expect(screen.getByTestId('chat-agent-chip').textContent).toBe('Atlas')
    })

    it('sends nothing once the agent chosen for it is gone, until it is given another', async () => {
      await openDraftBeside()
      stashSessionDraft('stored-1', 'Map a two-day hike.', [])
      showPanes()
      chooseStudioAtlas(0)
      await waitFor(() => expect(tabs()).toEqual([['stored-2', 'right', STUDIO_ATLAS]]))

      act(() => listAgents([ATLAS]))
      expect(agents()).toEqual(['Atlas · Unavailable'])
      enter()
      await act(() => new Promise<void>(resolve => setTimeout(resolve, 50)))
      expect(sent()).toEqual([])
      expect(box().textContent).toBe('Map a two-day hike.')

      fireEvent.pointerDown(avatars()[0], { button: 0, ctrlKey: false })
      fireEvent.click(screen.getAllByRole('menuitemradio')[0])
      await waitFor(() => expect(tabs()).toEqual([['stored-3', 'right', ATLAS]]))
      enter()
      await waitFor(() => expect(sent()).toEqual([{ ...ATLAS, text: 'Map a two-day hike.' }]))
    })

    it('is as it was in every other pane', async () => {
      const actions = await openDraftBeside()

      await act(() => actions.current.openNewSessionTile('right', { listed: false, ...newSessionSplitTarget(ATLAS) }))
      showPanes()
      expect(agents()).toEqual(['Hermes · This device', 'Atlas · This device'])

      chooseStudioAtlas(0)
      await waitFor(() => expect(tabs()[0]).toEqual(['stored-3', 'right', STUDIO_ATLAS]))
      expect(agents()).toEqual(['Atlas · Studio', 'Atlas · This device'])
    })
  })
})

describe('behind another chat, whose agent goes and the chat with it', () => {
  const STUDIO_HERMES = { connectionId: 'studio', profile: 'default' }

  const deleteStudioAtlas = () => {
    render(
      <DeleteProfileDialog
        onClose={() => undefined}
        onDeleted={() => listAgents([HERMES, ATLAS, STUDIO_HERMES])}
        open
        owner={STUDIO_ATLAS}
        profile={{ name: 'atlas', path: '/home/atlas' }}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
  }

  const removeStudio = () =>
    act(async () => void (await disconnectSavedConnection('studio', { activeConnectionId: 'studio' })))

  it.each([
    { chosen: STUDIO_ATLAS, goes: deleteStudioAtlas, left: STUDIO_HERMES, what: 'its own agent is deleted' },
    { chosen: STUDIO_ATLAS, goes: removeStudio, left: HERMES, what: 'its own agent goes with the machine' },
    { chosen: ATLAS, goes: deleteStudioAtlas, left: ATLAS, what: 'another agent is deleted' },
    {
      away: 'local',
      chosen: STUDIO_ATLAS,
      goes: removeStudio,
      left: STUDIO_ATLAS,
      said: ['Failed to switch to profile "default"'],
      what: 'the machine goes and this computer does not answer, which is said'
    }
  ])('keeps its words and who it is for: $what', async ({ away = '', chosen, goes, left, said = [] }) => {
    const connections = [{ id: 'local', kind: 'local', label: 'This device' }]
    const actions = mountActions()

    window.hermesDesktop = {
      ...window.hermesDesktop,
      api: async () => ({ ok: true }),
      connections: { remove: async () => ({ ok: true, registry: { connections, primary: 'local', version: 2 } }) }
    } as never
    renderHook(() => useFreshSessionRequest(actions.current.startFreshSessionDraft))
    listAgents([HERMES, ATLAS, STUDIO_HERMES, STUDIO_ATLAS])
    await choose(chosen)
    stashSessionDraft(freshDraftScope(), 'Map a two-day hike.', [])
    act(() => setSelectedStoredSessionId('with-studio-atlas'))
    await act(() => ensureGatewayAgent('studio', 'atlas'))
    wire.away = away

    await goes()
    await waitFor(() => expect($selectedStoredSessionId.get()).toBeNull())
    await arrived()

    expect(takeSessionDraft(freshDraftScope()).text).toBe('Map a two-day hike.')
    expect(agentChosenFor(null)).toEqual(chosen)
    expect(windowIsWith()).toEqual(left)
    expect($notifications.get().map(({ title }) => title)).toEqual(said)
  })

  it('is what Escape leads to from the Agents page that was opened over the chat which went', async () => {
    const ref = <T,>(current: T) => ({ current })
    const resumeSession = vi.fn(async (chat: string) => {
      setFreshDraftReady(false)
      setSelectedStoredSessionId(chat)
    })
    let go: ReturnType<typeof useNavigate>
    let escape: () => void
    let path = ''

    /** What contrib/wiring puts together of the pages and the chat in main. */
    function Main() {
      const { pathname } = useLocation()
      const selected = useStore($selectedStoredSessionId)
      const routing = useOverlayRouting()
      const chat = routeSessionId(pathname)
      const main = {
        activeSessionId: null,
        activeSessionIdRef: ref<string | null>(null),
        creatingSessionRef: ref(false),
        routedSessionId: chat,
        runtimeIdByStoredSessionIdRef: ref(new Map()),
        selectedStoredSessionId: selected,
        selectedStoredSessionIdRef: ref(selected)
      }
      const { openNewSessionTile, startFreshSessionDraft } = useSessionActions({
        ...main,
        busyRef: ref(false),
        ensureSessionState: vi.fn(),
        getRouteToken: () => pathname,
        getRoutedStoredSessionId: () => chat,
        navigate: useNavigate(),
        requestGateway,
        resetViewSync: vi.fn(),
        sessionStateByRuntimeIdRef: ref(new Map()),
        syncSessionStateToView: vi.fn(),
        updateSessionState: vi.fn()
      })

      go = useNavigate()
      escape = () => void routing.closeOverlayToPreviousRoute()
      path = pathname
      useDraftAgents(openNewSessionTile)
      useFreshSessionRequest(startFreshSessionDraft)
      useRouteResume({
        ...main,
        currentView: routing.currentView,
        freshDraftReady: useStore($freshDraftReady),
        gatewayState: 'open',
        locationPathname: pathname,
        resumeExhaustedSessionId: null,
        resumeFailedSessionId: null,
        resumeSession,
        sessionResumeRequest: null,
        startFreshSessionDraft
      })

      return null
    }

    window.hermesDesktop = { ...window.hermesDesktop, api: async () => ({ ok: true }) } as never
    render(<Main />, { wrapper: MemoryRouter })
    listAgents([HERMES, ATLAS, STUDIO_HERMES, STUDIO_ATLAS])
    await choose(ATLAS)
    stashSessionDraft(freshDraftScope(), 'Map a two-day hike.', [])
    act(() => void go('/with-studio-atlas'))
    await act(() => ensureGatewayAgent('studio', 'atlas'))
    act(() => void go('/profiles'))
    deleteStudioAtlas()
    await waitFor(() => expect($selectedStoredSessionId.get()).toBeNull())
    await arrived()
    resumeSession.mockClear()
    act(() => escape())

    expect([path, resumeSession.mock.calls]).toEqual(['/', []])
    expect(takeSessionDraft(freshDraftScope()).text).toBe('Map a two-day hike.')
    expect(agentChosenFor(null)).toEqual(ATLAS)
  })

  const WAYS = {
    'Quick Entry': (actions: ReturnType<typeof mountActions>) =>
      act(async () => void (await actions.current.submitTextToNewSession('What is the weather?'))),
    'the + of the tabs': (actions: ReturnType<typeof mountActions>) =>
      act(async () => void (await actions.current.openNewSessionTile('center')))
  }

  /** New chats start with Atlas of the studio, but for the one in main. */
  async function giveOneAnother() {
    const actions = mountActions()

    window.hermesDesktop = { ...window.hermesDesktop, api: async () => ({ ok: true }) } as never
    renderHook(() => useFreshSessionRequest(actions.current.startFreshSessionDraft))
    listAgents([HERMES, STUDIO_HERMES, STUDIO_ATLAS])
    act(() => startSimplifiedAgentSession(STUDIO_ATLAS))
    await arrived()
    await choose(HERMES)

    return actions
  }

  it.each(Object.entries(WAYS))(
    'leaves the next new chat from %s to the default agent there, when it is who they start with',
    async (_way, start) => {
      const actions = await giveOneAnother()

      act(() => setSelectedStoredSessionId('with-studio-atlas'))
      await act(() => ensureGatewayAgent('studio', 'atlas'))
      deleteStudioAtlas()
      await waitFor(() => expect($selectedStoredSessionId.get()).toBeNull())
      await arrived()
      await start(actions)

      expect(creates()).toMatchObject([STUDIO_HERMES])
      expect(agentChosenFor(null)).toEqual(HERMES)
    }
  )

  it.each([
    { lists: () => $fleetRoster.set(null), what: 'before the agents are listed' },
    { lists: () => listAgents([HERMES]), what: 'while none are listed for its machine' },
    {
      lists: () => listAgents([HERMES, STUDIO_HERMES], { connectionId: 'studio', error: 'connect-on-demand' }),
      what: 'while its machine sleeps, and has its default agent in the list for all it has'
    },
    {
      lists: () => listAgents([HERMES, STUDIO_HERMES], { connectionId: 'studio', error: 'fetch failed' }),
      what: 'while its machine does not answer, and the list is one from before'
    }
  ])('is not taken for gone $what', async ({ lists }) => {
    const actions = await giveOneAnother()

    act(lists)
    await WAYS['Quick Entry'](actions)

    expect(creates()).toMatchObject([STUDIO_ATLAS])
  })
})

it('drops the effort of the agent before as the window arrives, until its own is read', async () => {
  mountActions()
  setCurrentReasoningEffort('high')
  await choose(STUDIO_ATLAS)

  expect($currentReasoningEffort.get()).toBe('')
})
