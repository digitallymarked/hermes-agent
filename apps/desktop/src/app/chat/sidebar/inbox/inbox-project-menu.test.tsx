/** The project's own menu, on the strip over the list narrowed to it: what it holds, and which agent each of its
 *  actions goes by where several have the project. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'

import { preparePendingProjectForCreate } from '@/app/session/hooks/use-session-actions/pending-project-create'
import { StableNavigateProvider } from '@/app/stable-navigate'
import { ConfirmHost } from '@/components/confirm-host'
import { SidebarProvider } from '@/components/ui/sidebar'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import type { SessionInfo } from '@/hermes'
import { PROFILE_SWATCHES } from '@/lib/profile-color'
import { $inboxProject, $inboxSidebarChoice, setInboxSidebar } from '@/store/chat-inbox'
import { $confirmRequest } from '@/store/confirm'
import { $fleetRoster } from '@/store/fleet-roster'
import { previewInterfaceMode } from '@/store/interface-mode'
import { $notifications, clearNotifications } from '@/store/notifications'
import {
  $portalAgentProjects,
  $portalLocalProjectSessions,
  $portalProjectSessions,
  agentPortalProjectsFor,
  clearPendingPortalProjectNewChat
} from '@/store/portal-projects'
import { syncPortalAgentProjects } from '@/store/portal-projects-sync'
import { $newChatProfile, $profiles, resolveNewChatOwnerRoute } from '@/store/profile'
import { $activeProjectId, $startWorkSessionRequest } from '@/store/projects'
import { $freshDraftReady, $messagingSessions, $selectedStoredSessionId, $sessions } from '@/store/session'
import { $settledHasMore, $settledSessions, $settledShelfOpen } from '@/store/session-settled'
import { setPortalPreferred } from '@/store/shell-variant'
import { deferred } from '@/test/deferred'
import { stubMenuDomApis } from '@/test/jsdom'
import { makeSessionInfo } from '@/test/session-info'

import { PortalAgentProjects } from '../portal/portal-agent-projects'

import { clearInboxSelection } from './inbox-selection'
import { InboxSidebar } from './inbox-sidebar'

vi.mock('@/plugins/hermes-bots/i18n', async original =>
  (await import('@/test/bots-screen-mocks')).botsI18nMock(original)
)

const gateway = vi.hoisted(() => ({
  pickFolder: vi.fn<() => Promise<null | string>>(),
  request: vi.fn<(...args: never[]) => Promise<unknown>>(),
  setActive: vi.fn<(id: null | string) => Promise<void>>()
}))

vi.mock('@/store/gateway', async importOriginal => ({
  ...(await importOriginal<object>()),
  requestGatewayForAgent: gateway.request
}))

vi.mock('@/store/projects', async importOriginal => ({
  ...(await importOriginal<object>()),
  pickProjectFolder: gateway.pickFolder,
  setActiveProject: gateway.setActive
}))

const { document } = window
const noop = () => {}
const onSplit = vi.fn()

interface HostProject {
  agents: string[]
  color?: string
  folders: { path: string }[]
  id: string
  name: string
  /** When each agent settled it: the one thing about it that is an agent's own. */
  settled?: Record<string, number>
}

interface Params {
  agents?: string[]
  id?: string
  path?: string
  profile?: string
  project_id?: string
}

/** What each gateway keeps: one record of a project, which every agent that shares it reads. */
let hosts: Record<string, HostProject[]> = {}
/** The one change a gateway refuses. */
let refused = ''
/** What a gateway waits for before it answers a change. */
let saving: () => Promise<unknown> = async () => {}
/** The changes asked for, each with the gateway and the agent it went by. */
let written: [machine: string, profile: string, method: string, params: Params][] = []

const CHANGES: Record<string, (record: HostProject, params: Params) => HostProject[]> = {
  'projects.add_folder': (record, { path = '' }) => [{ ...record, folders: [...record.folders, { path }] }],
  'projects.delete': () => [],
  'projects.set_agents': (record, { agents = [] }) => [{ ...record, agents }],
  'projects.update': (record, patch) => [{ ...record, ...patch }]
}

async function answer(connectionId: null | string, profile: string, method: string, params: Params) {
  const machine = connectionId ?? 'local'

  if (method === 'projects.list') {
    const theirs = hosts[machine].filter(({ agents }) => agents.includes(profile))

    return {
      projects: theirs.map(({ settled, ...record }) => ({
        ...record,
        created_at: 1,
        settled_at: settled?.[profile] ?? null
      }))
    }
  }

  if (method === 'projects.project_sessions') {
    const id = params.project_id
    const sessions = $sessions.get().filter(row => row.project_id === id && row.profile === profile)

    return { project: { id, repos: [{ groups: [{ id: 'main', sessions }], id: 'main' }] } }
  }

  if (CHANGES[method]) {
    const { profile: _profile, ...change } = params
    written.push([machine, profile, method, change])
    await saving()

    if (method === refused) {
      throw new Error('Not on this gateway')
    }

    hosts[machine] = hosts[machine].flatMap(record =>
      record.id === params.id ? CHANGES[method](record, change) : [record]
    )
  }

  return {}
}

const chat = (title: string, last_active: number, profile: string, project_id: null | string, extra = {}) =>
  makeSessionInfo({ id: title, last_active, profile, project_id, settled_at: null, started_at: 50, title, ...extra })

const agent = (connectionId: string, profile: string, display_name: string) => ({
  connectionId,
  connectionKind: 'remote',
  connectionLabel: connectionId,
  handle: profile,
  profile,
  profileMetadata: { display_name },
  targetProfile: profile
})

const here = (profile: string) => ({ connectionId: 'local', profile })
const OWNERS = [here('default'), here('scout'), here('ops'), { connectionId: 'studio', profile: 'default' }]
const ALL = ['Order flour', 'Draw a logo', 'Water it', 'Paint the wall', 'Call home']

/** The window reads each agent's projects again, as it does by itself now and then. */
const readAgain = () => act(async () => void (await Promise.all(OWNERS.map(syncPortalAgentProjects))))

/** The app with the list narrowed to a project, by the agent whose chat or line in the filter named it. */
async function mount({ by = 'default', id = 'web' }: { by?: string; id?: string } = {}) {
  render(<ConfirmHost />)

  const view = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <StableNavigateProvider>
          <RootTooltipProvider>
            <SidebarProvider>
              <InboxSidebar
                currentView="chat"
                onArchiveSession={noop}
                onBranchSession={noop}
                onDeleteSession={noop}
                onLoadMoreSessions={noop}
                onManageCronJob={noop}
                onNavigate={noop}
                onNewSessionInWorkspace={noop}
                onNewSessionSplit={onSplit}
                onResumeSession={noop}
                onRetrySessions={noop}
                onTriggerCronJob={async () => {}}
              />
            </SidebarProvider>
          </RootTooltipProvider>
        </StableNavigateProvider>
      </MemoryRouter>
    </QueryClientProvider>
  )

  await readAgain()
  act(() => $inboxProject.set({ owner: here(by), projectId: id }))
  await rest()

  return view
}

const strip = () => document.querySelector<HTMLElement>('[data-slot="inbox-project-header"]')
const shown = () => strip()?.getAttribute('aria-label')
const list = () => document.querySelector('.portal-inbox-scroll')
const titles = () => [...document.querySelectorAll('[data-slot="session-title"]')].map(title => title.textContent)
const rowOf = (title: string) => screen.getByText(title).closest<HTMLElement>('.portal-session-item')!
const pick = (title: string) =>
  fireEvent.click(rowOf(title).querySelector('.portal-session-open')!, { ctrlKey: true, metaKey: true })
const picked = () => titles().filter(title => rowOf(title!).hasAttribute('data-selected'))
const buttonsIn = (root: HTMLElement) =>
  within(root)
    .getAllByRole('button')
    .map(button => button.getAttribute('aria-label') ?? button.textContent)

// A dialog hides the rest of the page from assistive technology until it has gone.
const trigger = (project = 'Website') =>
  screen.getByRole('button', { hidden: true, name: `Project actions: ${project}` })
const openMenu = (project?: string) => fireEvent.pointerDown(trigger(project), { button: 0, ctrlKey: false })
const items = () => screen.getAllByRole('menuitem').map(item => item.textContent)

function choose(item: string, project?: string) {
  openMenu(project)
  fireEvent.click(screen.getByRole('menuitem', { name: item }))
}

const field = () => screen.getByRole<HTMLInputElement>('textbox', { name: /^Rename/ })
const type = (value: string) => fireEvent.change(field(), { target: { value } })
const press = (target: Element, key: string, extra = {}) => fireEvent.keyDown(target, { key, ...extra })
const click = (name: string) => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name }))

function rename(name: string) {
  choose('Rename…')
  type(name)
  press(field(), 'Enter')
}

const [, , COLOR] = PROFILE_SWATCHES

/** Gives the project a color, and says how the page paints that. */
function paint() {
  choose('Appearance')
  const swatch = screen.getByRole('button', { name: COLOR })
  fireEvent.click(swatch)
  press(swatch, 'Escape')

  return swatch.style.backgroundColor
}

const dotColor = (title: string) =>
  rowOf(title).querySelector<HTMLElement>('.portal-row-mark > span > span')?.style.backgroundColor ?? null

/** The project as this window has it for each agent of this computer. */
const copies = (id = 'web') =>
  Object.fromEntries(
    ['default', 'scout', 'ops'].flatMap(profile => {
      const { projects } = agentPortalProjectsFor($portalAgentProjects.get(), here(profile))

      return projects.filter(project => project.id === id).map(project => [profile, project])
    })
  )

const errors = () => $notifications.get().filter(({ kind }) => kind === 'error')

/** Long enough for a menu or a dialog to hand the focus on. */
const rest = () => act(() => new Promise(resolve => setTimeout(resolve, 60)))
const focused = (target: () => Element | null) =>
  waitFor(() => expect(document.activeElement).toBe(target()), { timeout: 2_000 })

/** Dialogs fade before they go, as on screen: a closed one is still there, and so is the focus in it. */
function letDialogsFade() {
  const { getComputedStyle } = window

  const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
    const style = getComputedStyle.call(window, element, pseudo)
    const get = () => (element.getAttribute('data-state') === 'closed' ? 'fade' : 'none')

    return element.getAttribute('role') === 'dialog' ? Object.defineProperty(style, 'animationName', { get }) : style
  })

  onTestFinished(() => spy.mockRestore())
}

beforeEach(() => {
  stubMenuDomApis()
  setPortalPreferred(true)
  setInboxSidebar(true)
  Object.defineProperty(window, 'hermesDesktop', {
    configurable: true,
    value: { api: async () => ({ sessions: [], total: 0 }) }
  })
  clearNotifications()
  onSplit.mockClear()
  gateway.request.mockReset().mockImplementation(answer)
  gateway.pickFolder.mockReset().mockResolvedValue(null)
  gateway.setActive.mockReset().mockResolvedValue()
  refused = ''
  saving = async () => {}
  written = []
  hosts = {
    local: [
      { agents: ['default', 'scout'], folders: [], id: 'web', name: 'Website' },
      { agents: ['ops'], folders: [{ path: '/work/garden' }], id: 'garden', name: 'Garden' }
    ],
    // Another computer's own, made from a copy of this one's.
    studio: [{ agents: ['default'], folders: [], id: 'web', name: 'Website' }]
  }
  $profiles.set([
    { display_name: 'Hermes', is_default: true, name: 'default' },
    { display_name: 'Scout', name: 'scout' },
    { display_name: 'Ops', name: 'ops' }
  ] as typeof $profiles.value)
  $fleetRoster.set({
    agents: [agent('studio', 'default', 'Studio')],
    primaryConnectionId: 'local',
    sources: ['local', 'studio'].map(connectionId => ({
      connectionId,
      kind: connectionId === 'local' ? 'local' : 'remote',
      label: connectionId,
      reachable: true
    }))
  } as typeof $fleetRoster.value)
  $sessions.set([
    chat('Order flour', 500, 'default', 'web'),
    chat('Draw a logo', 400, 'scout', 'web'),
    chat('Water it', 300, 'ops', 'garden'),
    chat('Paint the wall', 200, 'default', 'web', { connection_id: 'studio' }),
    chat('Call home', 100, 'default', null)
  ])
  $messagingSessions.set([])
  $settledSessions.set([])
  $settledHasMore.set(false)
  $settledShelfOpen.set(false)
  $portalAgentProjects.set({})
  $portalProjectSessions.set({})
  $portalLocalProjectSessions.set({})
  $activeProjectId.set(null)
  $startWorkSessionRequest.set(null)
  $inboxProject.set(null)
})

afterEach(async () => {
  $confirmRequest.set(null)
  cleanup()
  vi.useRealTimers()
  await rest()
  clearInboxSelection()
  clearPendingPortalProjectNewChat()
  previewInterfaceMode(null)
  $freshDraftReady.set(false)
  $selectedStoredSessionId.set(null)
  $fleetRoster.set(null)
  $activeProjectId.set(null)
  $startWorkSessionRequest.set(null)
  $inboxProject.set(null)
  $inboxSidebarChoice.set(null)
  setPortalPreferred(false)
  Reflect.deleteProperty(window, 'hermesDesktop')
})

// ── What it holds ───────────────────────────────────────────────────────────────────────────────

it('the strip has the project’s menu before its ×: the sidebar by agent’s own, without what moves a row there', async () => {
  const view = await mount()
  expect(buttonsIn(strip()!)).toEqual(['Settle project: Website', 'Project actions: Website', 'Show all chats'])
  openMenu()
  const said = items()

  act(() => $inboxProject.set(null))
  expect(screen.queryAllByRole('button', { hidden: true, name: /^Project actions/ })).toEqual([])
  view.unmount()

  const { projects } = agentPortalProjectsFor($portalAgentProjects.get(), here('default'))
  const simplified = (profile: string, label: string) => ({ gateway: 'local', id: profile, label, ...here(profile) })
  render(
    <RootTooltipProvider>
      <PortalAgentProjects
        agent={simplified('default', 'Hermes')}
        agentRoster={[simplified('default', 'Hermes'), simplified('scout', 'Scout')]}
        allAgentSessionIds={[]}
        gatewayOpen={false}
        owner={here('default')}
        projects={[...projects, { createdAt: 2, id: 'attic', name: 'Attic' }]}
        renderChats={() => null}
        searching={false}
        sessionsByProject={new Map()}
      />
    </RootTooltipProvider>
  )
  openMenu()
  expect(items().filter(name => !name?.startsWith('Move '))).toEqual(said)
  expect(items().length - said.length).toBe(2)
})

it('the project can be made the active one only where the window’s own agent has it, and a failure is said', async () => {
  gateway.setActive.mockRejectedValue(new Error('Not on this gateway'))
  await mount({ by: 'scout' })
  choose('Set active')
  expect(gateway.setActive).toHaveBeenCalledWith('web')
  await waitFor(() => expect(errors()).toHaveLength(1))

  act(() => $activeProjectId.set('web'))
  choose('Clear active')
  expect(gateway.setActive).toHaveBeenLastCalledWith(null)

  act(() => $inboxProject.set({ owner: here('ops'), projectId: 'garden' }))
  openMenu('Garden')
  expect(items().filter(name => name?.endsWith(' active'))).toEqual([])
})

// ── Its name and color ──────────────────────────────────────────────────────────────────────────

it('a new name is every agent’s, by one change of the default agent’s, and the button has the focus again', async () => {
  await mount({ by: 'scout' })
  choose('Rename…')
  await rest()
  expect(document.activeElement).toBe(field())
  expect([field().value, field().maxLength]).toEqual(['Website', 25])

  // The Enter that ends an IME's composition is not one for the field.
  type('Webshop')
  press(field(), 'Enter', { isComposing: true })
  press(field(), 'Enter')
  expect(shown()).toBe('Webshop')

  await waitFor(() => expect(Object.values(copies()).map(({ name }) => name)).toEqual(['Webshop', 'Webshop']))
  expect(written).toEqual([['local', 'default', 'projects.update', { id: 'web', name: 'Webshop' }]])
  await focused(() => trigger('Webshop'))
})

it('Escape in the field leaves the name, and the picked chats, as they are', async () => {
  await mount()
  pick('Order flour')
  choose('Rename…')
  type('Webshop')
  press(field(), 'Escape')

  expect(shown()).toBe('Website')
  expect(picked()).toEqual(['Order flour'])
  expect(written).toEqual([])
  await focused(trigger)

  press(trigger(), 'Escape')
  expect(picked()).toEqual([])
})

it('leaving the field saves the name, and the focus stays where it went', async () => {
  await mount()
  choose('Rename…')
  await rest()
  type('Webshop')
  const agents = screen.getByRole('button', { name: 'Agents' })
  act(() => agents.focus())

  expect(shown()).toBe('Webshop')
  expect(written).toHaveLength(1)
  await rest()
  expect(document.activeElement).toBe(agents)
})

it('a color is on every chat of the project at once, whichever agent it is with, and on each agent’s copy after', async () => {
  const saved = deferred<void>()
  saving = () => saved.promise
  await mount()
  const color = paint()
  const dots = () => [dotColor('Order flour'), dotColor('Draw a logo')]
  expect(dots()).toEqual([color, color])

  await act(async () => saved.resolve())
  await waitFor(() => expect(Object.values(copies()).map(project => project.color)).toEqual([COLOR, COLOR]))
  expect(written).toEqual([['local', 'default', 'projects.update', { color: COLOR, id: 'web' }]])
  act(() => $inboxProject.set(null))
  expect(dots()).toEqual([color, color])
  expect(dotColor('Paint the wall')).toBeNull()
})

// ── A new chat in it ────────────────────────────────────────────────────────────────────────────

it('New chat starts with the default agent where that has the project, in place of the open chat, and the list stays', async () => {
  previewInterfaceMode('advanced')
  $selectedStoredSessionId.set('Draw a logo')
  await mount({ by: 'scout' })
  pick('Order flour')
  choose('New chat')
  expect($newChatProfile.get()).toBe('default')
  expect(onSplit).not.toHaveBeenCalled()
  expect(picked()).toEqual([])
  const sentTo = () => preparePendingProjectForCreate(resolveNewChatOwnerRoute(), undefined).requestedProjectId
  expect(sentTo()).toBe('web')

  // The app opens the draft. The project has no folder that would tell whose it is.
  act(() => {
    $selectedStoredSessionId.set(null)
    $freshDraftReady.set(true)
  })
  expect(shown()).toBe('Website')
  expect(titles()).toEqual([expect.stringMatching(/untitled/i), 'Order flour', 'Draw a logo'])

  // Another chat is opened instead: the next draft is no project's.
  act(() => $selectedStoredSessionId.set('Order flour'))
  act(() => $selectedStoredSessionId.set(null))
  expect(titles()).toEqual(['Order flour', 'Draw a logo'])
  expect(sentTo()).toBeUndefined()
})

it('New chat in a project of another agent’s alone starts with that one, in the project’s folder', async () => {
  await mount({ by: 'ops', id: 'garden' })
  choose('New chat', 'Garden')

  expect($startWorkSessionRequest.get()).toMatchObject({ owner: { profile: 'ops' }, path: '/work/garden' })
  expect($startWorkSessionRequest.get()?.openTab).toBeUndefined()
  expect(shown()).toBe('Garden')
})

// ── Who has it ──────────────────────────────────────────────────────────────────────────────────

const boxes = () =>
  within(screen.getByRole('dialog'))
    .getAllByRole('checkbox')
    .map(box => `${box.getAttribute('aria-label')} ${box.getAttribute('data-state')}`)
const tick = (name: string) => fireEvent.click(within(screen.getByRole('dialog')).getByRole('checkbox', { name }))

it.each([
  { agents: ['scout', 'ops'], by: 'default', leaves: 'Hermes' },
  { agents: ['default', 'ops'], by: 'scout', leaves: 'Scout' }
])(
  'it is shared among the agents of its own computer, and stays shown where $leaves, who it was chosen by, gives it up',
  async ({ agents, by, leaves }) => {
    await mount({ by })
    choose('Share with agents…')
    expect(boxes()).toEqual(['Hermes checked', 'Ops unchecked', 'Scout checked'])
    tick(leaves)
    tick('Ops')
    click('Save')

    expect(shown()).toBe('Website')
    await waitFor(() => expect(Object.keys(copies())).toEqual(agents))
    expect(written).toEqual([['local', 'default', 'projects.set_agents', { agents, id: 'web' }]])
    expect(shown()).toBe('Website')
    await focused(trigger)
  }
)

it('a settled project stays settled with a new name, another color and one agent more', async () => {
  const old = chat('Old order', 60, 'default', 'web', { settled_at: 900, settled_with: 'web' }) as SessionInfo
  hosts.local[0].agents = ['default']
  hosts.local[0].settled = { default: 900 }
  $sessions.set([chat('Call home', 100, 'default', null)])
  $settledSessions.set([old])
  await mount()
  const settled = () => buttonsIn(strip()!)[0]
  expect(settled()).toBe('Reopen: Website')

  rename('Webshop')
  await focused(() => trigger('Webshop'))
  choose('Share with agents…', 'Webshop')
  tick('Scout')
  click('Save')
  await waitFor(() => expect(Object.keys(copies())).toEqual(['default', 'scout']))
  expect(settled()).toBe('Reopen: Webshop')
  expect(titles()).toEqual(['Old order'])
  await focused(() => trigger('Webshop'))
})

it('for an agent that has not settled it itself, the project is settled as of when another last did', async () => {
  hosts.local[0].agents = ['default', 'ops', 'scout']
  hosts.local[0].settled = { default: 900, ops: 500 }
  $sessions.set([chat('Call home', 100, 'default', null)])
  $settledSessions.set([chat('Old logo', 700, 'scout', 'web', { settled_at: 900 })])
  await mount()

  expect(buttonsIn(strip()!)[0]).toBe('Reopen: Website')
})

// ── Deleting it ─────────────────────────────────────────────────────────────────────────────────

it.each([
  { agents: ['scout'], button: 'Remove from Hermes', by: 'default' },
  { agents: ['default'], button: 'Remove from Scout', by: 'scout' }
])(
  '$button takes the project from that agent alone, and the list goes back to all chats',
  async ({ agents, button, by }) => {
    await mount()
    pick('Order flour')
    choose('Delete project')
    expect(screen.getByRole('dialog').textContent).toContain('Shared with Hermes, Scout')
    expect(buttonsIn(screen.getByRole('dialog'))).toEqual(
      expect.arrayContaining(['Cancel', 'Remove from Hermes', 'Remove from Scout', 'Delete for all agents'])
    )
    click(button)

    expect(strip()).toBeNull()
    expect(titles()).toEqual(ALL)
    expect(picked()).toEqual([])
    await focused(list)
    await waitFor(() => expect(Object.keys(copies())).toEqual(agents))
    expect(written).toEqual([['local', by, 'projects.set_agents', { agents, id: 'web' }]])
    expect(strip()).toBeNull()
  }
)

it('two agents of one name go by their profiles where the project is to be taken from one of them', async () => {
  $profiles.set($profiles.get().map(profile => ({ ...profile, display_name: 'Hermes' })))
  await mount()
  choose('Delete project')
  expect(buttonsIn(screen.getByRole('dialog'))).toEqual(
    expect.arrayContaining(['Remove from default', 'Remove from scout'])
  )
})

it('deleted for all its agents, the project goes at once, and another computer’s of the same id does not', async () => {
  await mount({ by: 'scout' })
  choose('Delete project')
  click('Delete for all agents')

  expect(strip()).toBeNull()
  expect(titles()).toEqual(ALL)
  await focused(list)
  await waitFor(() => expect(copies()).toEqual({}))
  expect(written).toEqual([['local', 'default', 'projects.delete', { id: 'web' }]])
  expect(hosts.studio).toHaveLength(1)
  expect(within(rowOf('Paint the wall')).getByRole('button', { name: 'Show project: Website' })).toBeTruthy()
})

it('one agent’s own project asks first: Cancel gives the button the focus back, and a yes leaves it to the list', async () => {
  letDialogsFade()
  await mount({ by: 'ops', id: 'garden' })
  choose('Delete project', 'Garden')
  click('Cancel')
  await focused(() => trigger('Garden'))
  expect(screen.getByRole('dialog').getAttribute('data-state')).toBe('closed')
  expect(written).toEqual([])

  choose('Delete project', 'Garden')
  await act(async () => click('Delete'))
  expect(strip()).toBeNull()
  expect(titles()).toEqual(ALL)
  await focused(list)
  expect(written).toEqual([['local', 'ops', 'projects.delete', { id: 'garden' }]])
})

it('that question stays where a narrow window folds the sidebar away, and a yes still deletes the project', async () => {
  const view = await mount({ by: 'ops', id: 'garden' })
  choose('Delete project', 'Garden')
  view.unmount()
  click('Delete')

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: 2_000 })
  expect(written).toEqual([['local', 'ops', 'projects.delete', { id: 'garden' }]])
})

it('a project that goes in another window gives way to all chats: the picks go, and the focus goes on from the list', async () => {
  await mount()
  pick('Order flour')
  act(() => trigger().focus())
  hosts.local = []
  await readAgain()

  expect(strip()).toBeNull()
  expect(picked()).toEqual([])
  await focused(list)
})

it('the list does not come back to a project that has been gone for a while', async () => {
  await mount()
  const [website] = hosts.local
  vi.useFakeTimers()
  hosts.local = []
  await readAgain()
  expect(strip()).toBeNull()

  act(() => void vi.advanceTimersByTime(60_000))
  hosts.local = [website]
  await readAgain()
  expect(Object.keys(copies())).toEqual(['default', 'scout'])
  expect(strip()).toBeNull()
})

// ── What a gateway refuses ──────────────────────────────────────────────────────────────────────

it.each([
  { change: () => rename('Webshop'), method: 'projects.update', what: 'a name' },
  { change: () => void paint(), method: 'projects.update', what: 'a color' },
  {
    change: () => {
      choose('Share with agents…')
      tick('Hermes')
      click('Save')
    },
    method: 'projects.set_agents',
    what: 'other agents'
  },
  {
    change: () => {
      choose('Delete project')
      click('Remove from Hermes')
    },
    method: 'projects.set_agents',
    what: 'to take it from one agent'
  },
  {
    change: () => {
      choose('Delete project')
      click('Delete for all agents')
    },
    method: 'projects.delete',
    what: 'to delete it'
  }
])('refused $what, the project is as it was, still shown, and the refusal is said', async ({ change, method }) => {
  await mount()
  const before = copies()
  refused = method
  change()

  await waitFor(() => expect(errors()).toHaveLength(1))
  await waitFor(() => expect(copies()).toEqual(before))
  expect(shown()).toBe('Website')
  expect(titles()).toEqual(['Order flour', 'Draw a logo'])
})

// ── What an agent was asked before ──────────────────────────────────────────────────────────────

/** Every agent is asked for its projects, and answers with what it has now once the test lets it. */
function askBefore() {
  const { promise, resolve } = deferred<void>()

  gateway.request.mockImplementation(async (...asked: Parameters<typeof answer>) => {
    const said = await answer(...asked)

    if (asked[2] === 'projects.list') {
      await promise
    }

    return said
  })
  OWNERS.forEach(owner => void syncPortalAgentProjects(owner))
  // The next test would wait for them.
  onTestFinished(() => resolve())

  return () => act(async () => resolve())
}

const REMOVALS = [
  {
    change: () => (choose('Delete project', 'Garden'), click('Delete')),
    id: 'garden',
    left: [],
    of: 'ops',
    what: 'deleted'
  },
  {
    change: () => (choose('Delete project'), click('Delete for all agents')),
    id: 'web',
    left: [],
    of: 'default',
    what: 'deleted for all agents'
  },
  {
    change: () => (choose('Delete project'), click('Remove from Hermes')),
    id: 'web',
    left: ['scout'],
    of: 'default',
    what: 'taken from its agent'
  }
]

it.each(REMOVALS.flatMap(removal => [true, false].map(first => ({ ...removal, first }))))(
  '$what, a project does not come back with an answer from before, whether that is first ($first) or last',
  async ({ change, first, id, left, of }) => {
    await mount({ by: of, id })
    const answerNow = askBefore()
    const saved = deferred<void>()
    saving = () => saved.promise
    change()
    await rest()
    expect(strip()).toBeNull()

    const steps = [answerNow, () => act(async () => saved.resolve())]

    for (const step of first ? steps : steps.reverse()) {
      await step()
      await rest()
      expect(strip()).toBeNull()
      expect(Object.keys(copies(id))).not.toContain(of)
    }

    await waitFor(() => expect(Object.keys(copies(id))).toEqual(left))
  }
)

it.each(REMOVALS)(
  'refused, one that was to be $what is back, though an answer from before came meanwhile',
  async one => {
    await mount({ by: one.of, id: one.id })
    const before = copies(one.id)
    const answerNow = askBefore()
    const saved = deferred<void>()
    refused = one.what === 'taken from its agent' ? 'projects.set_agents' : 'projects.delete'
    saving = () => saved.promise
    one.change()
    await answerNow()
    await rest()
    expect(strip()).toBeNull()

    await act(async () => saved.resolve())
    await waitFor(() => expect(copies(one.id)).toEqual(before))
    expect(strip()).not.toBeNull()
  }
)

// ── Its folder ──────────────────────────────────────────────────────────────────────────────────

it('a folder is attached for every agent, and choosing none changes nothing', async () => {
  // Another computer's folders are in a dialog, which leaves the focus to the page.
  gateway.pickFolder.mockImplementation(async () => {
    await rest()
    act(() => trigger().blur())

    return null
  })
  await mount()
  choose('Attach folder…')
  await rest()
  await focused(trigger)
  expect(written).toEqual([])

  gateway.pickFolder.mockResolvedValue('/work/shop')
  choose('Attach folder…')
  expect(gateway.pickFolder).toHaveBeenLastCalledWith({ connectionId: 'local', profile: 'default' })
  await waitFor(() => expect(Object.values(copies()).map(({ path }) => path)).toEqual(['/work/shop', '/work/shop']))
  openMenu()
  expect(items()).toContain('Add folder…')
})

// ── What happens meanwhile ──────────────────────────────────────────────────────────────────────

it.each([
  { open: () => openMenu(), still: () => screen.getByRole('menu'), what: 'the menu' },
  { open: () => (choose('Rename…'), type('Webs')), still: () => field(), what: 'the field' },
  { open: () => choose('Share with agents…'), still: () => screen.getByRole('dialog'), what: 'the list of agents' },
  { open: () => choose('Delete project'), still: () => screen.getByRole('dialog'), what: 'the question' }
])('$what stays open while the projects are read again, a chat arrives and an agent joins', async ({ open, still }) => {
  await mount()
  open()
  await rest()
  const it = still()
  const held = document.activeElement

  hosts.local[0].agents = ['default', 'scout', 'ops']
  await readAgain()
  act(() => $sessions.set([chat('Bake bread', 900, 'default', 'web'), ...$sessions.get()]))
  await rest()

  expect(Object.keys(copies())).toHaveLength(3)
  expect(still()).toBe(it)
  expect(document.activeElement).toBe(held)
})

it.each([
  { open: () => openMenu(), what: 'the menu' },
  { open: () => (choose('Rename…'), type('Webs')), what: 'the field' },
  { open: () => choose('Share with agents…'), what: 'the list of agents' },
  { open: () => choose('Delete project'), what: 'the question' }
])('$what goes with the sidebar where a narrow window folds that away, and has changed nothing', async ({ open }) => {
  const composer = document.body.appendChild(document.createElement('textarea'))
  const view = await mount()
  open()
  await rest()
  view.unmount()
  composer.focus()
  await rest()

  expect(screen.queryAllByRole('menu')).toEqual([])
  expect(screen.queryAllByRole('dialog')).toEqual([])
  expect(document.activeElement).toBe(composer)
  expect(written).toEqual([])
  composer.remove()
})
