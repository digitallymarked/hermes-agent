/** The project's own menu, on the strip over the list narrowed to it: what it holds, and which agent each of its
 *  actions goes by where several have the project. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { preparePendingProjectForCreate } from '@/app/session/hooks/use-session-actions/pending-project-create'
import { StableNavigateProvider } from '@/app/stable-navigate'
import { ConfirmHost } from '@/components/confirm-host'
import { SidebarProvider } from '@/components/ui/sidebar'
import { RootTooltipProvider } from '@/components/ui/tooltip'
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
/** The gateways are from before one agent could leave a project, or a delete say whose project it is meant for. */
let older = false
/** What a gateway waits for before it answers a change. */
let saving: () => Promise<unknown> = async () => {}
/** The changes asked for, each with the gateway and the agent it went by. */
let written: [machine: string, profile: string, method: string, params: Params][] = []

const refusal = (code: number, message: string, data?: object) => Object.assign(new Error(message), { code, data })
const hasOthers = (agents: string[]) => refusal(5064, `the project is attached to: ${agents.join(', ')}`, { agents })

const CHANGES: Record<string, (record: HostProject, params: Params, profile: string) => HostProject[]> = {
  'projects.add_folder': (record, { path = '' }) => [{ ...record, folders: [...record.folders, { path }] }],
  'projects.delete': (record, { agents = record.agents }) => {
    if (agents.join() !== record.agents.join()) {
      throw hasOthers(record.agents)
    }

    return []
  },
  'projects.leave': (record, _params, profile) => {
    if (record.agents.length === 1) {
      throw hasOthers(record.agents)
    }

    return [{ ...record, agents: record.agents.filter(name => name !== profile) }]
  },
  'projects.set_agents': (record, { agents = [] }) => [{ ...record, agents }],
  'projects.update': (record, patch) => [{ ...record, ...patch }]
}

function refuseUnknown(method: string, { agents }: Params) {
  if (method === 'projects.leave') {
    throw refusal(-32601, `unknown method: ${method}`)
  }

  if (method === 'projects.delete' && agents) {
    const why = 'the client and the Hermes backend are out of sync (different versions)'
    throw refusal(4000, `invalid params for ${method}: agents: Extra inputs are not permitted — ${why}`)
  }
}

async function answer(connectionId: null | string, profile: string, method: string, params: Params) {
  const machine = connectionId ?? 'local'

  if (older) {
    refuseUnknown(method, params)
  }

  if (method === 'projects.list') {
    const theirs = hosts[machine].filter(({ agents }) => agents.includes(profile))

    return { projects: theirs.map(record => ({ ...record, created_at: 1 })) }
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
      record.id === params.id ? CHANGES[method](record, change, profile) : [record]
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

/** What asks about the project's agents comes up once the gateway has said who has it. */
async function askToDelete(project?: string) {
  choose('Delete project', project)

  return screen.findByRole('dialog')
}

async function askToShare(project?: string) {
  choose('Share with agents…', project)

  return screen.findByRole('dialog')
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
  older = false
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
  expect(buttonsIn(strip()!)).toEqual(['Project actions: Website', 'Show all chats'])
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
    await askToShare()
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

// ── Deleting it ─────────────────────────────────────────────────────────────────────────────────

it.each([
  { agents: ['scout'], button: 'Remove from Hermes', by: 'default' },
  { agents: ['default'], button: 'Remove from Scout', by: 'scout' }
])(
  '$button takes the project from that agent alone, and the list goes back to all chats',
  async ({ agents, button, by }) => {
    await mount()
    pick('Order flour')
    const question = await askToDelete()
    expect(question.textContent).toContain('Shared with Hermes, Scout')
    expect(buttonsIn(question)).toEqual(
      expect.arrayContaining(['Cancel', 'Remove from Hermes', 'Remove from Scout', 'Delete for all agents'])
    )
    click(button)

    expect(strip()).toBeNull()
    expect(titles()).toEqual(ALL)
    expect(picked()).toEqual([])
    await focused(list)
    await waitFor(() => expect(Object.keys(copies())).toEqual(agents))
    expect(written).toEqual([['local', by, 'projects.leave', { id: 'web' }]])
    expect(strip()).toBeNull()
  }
)

it('two agents of one name go by their profiles where the project is to be taken from one of them', async () => {
  $profiles.set($profiles.get().map(profile => ({ ...profile, display_name: 'Hermes' })))
  await mount()
  expect(buttonsIn(await askToDelete())).toEqual(expect.arrayContaining(['Remove from default', 'Remove from scout']))
})

it('deleted for all its agents, the project goes at once, and another computer’s of the same id does not', async () => {
  await mount({ by: 'scout' })
  await askToDelete()
  click('Delete for all agents')

  expect(strip()).toBeNull()
  expect(titles()).toEqual(ALL)
  await focused(list)
  await waitFor(() => expect(copies()).toEqual({}))
  expect(written).toEqual([['local', 'default', 'projects.delete', { agents: ['default', 'scout'], id: 'web' }]])
  expect(hosts.studio).toHaveLength(1)
  expect(within(rowOf('Paint the wall')).getByRole('button', { name: 'Show project: Website' })).toBeTruthy()
})

it('one agent’s own project asks first: Cancel gives the button the focus back, and a yes leaves it to the list', async () => {
  letDialogsFade()
  await mount({ by: 'ops', id: 'garden' })
  await askToDelete('Garden')
  click('Cancel')
  await focused(() => trigger('Garden'))
  expect(screen.getByRole('dialog').getAttribute('data-state')).toBe('closed')
  expect(written).toEqual([])

  choose('Delete project', 'Garden')
  await waitFor(() => expect(screen.getByRole('dialog').getAttribute('data-state')).toBe('open'))
  await act(async () => click('Delete'))
  expect(strip()).toBeNull()
  expect(titles()).toEqual(ALL)
  await focused(list)
  expect(written).toEqual([['local', 'ops', 'projects.delete', { agents: ['ops'], id: 'garden' }]])
})

it('that question stays where a narrow window folds the sidebar away, and a yes still deletes the project', async () => {
  const view = await mount({ by: 'ops', id: 'garden' })
  await askToDelete('Garden')
  view.unmount()
  click('Delete')

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: 2_000 })
  expect(written).toEqual([['local', 'ops', 'projects.delete', { agents: ['ops'], id: 'garden' }]])
})

const notices = () => $notifications.get().map(({ message }) => message)

it('it is said to be deleted, by the question and by the notice, only once its gateway has done it', async () => {
  const saved = deferred<void>()
  saving = () => saved.promise
  await mount({ by: 'ops', id: 'garden' })
  const question = await askToDelete('Garden')
  click('Delete')
  await rest()
  expect(strip()).toBeNull()
  expect([within(question).queryByText('Done'), notices()]).toEqual([null, []])

  await act(async () => saved.resolve())
  expect(within(question).getByText('Done')).toBeTruthy()
  expect(notices()).toEqual(['Garden deleted.'])
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: 2_000 })
})

it('the question holds nobody up while a gateway takes long: it goes, not as done, and the notice comes with the answer', async () => {
  const saved = deferred<void>()
  saving = () => saved.promise
  await mount({ by: 'ops', id: 'garden' })
  const question = await askToDelete('Garden')
  click('Delete')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: 3_000 })
  expect(question.textContent).not.toContain('Done')
  expect(notices()).toEqual([])

  await act(async () => saved.resolve())
  await waitFor(() => expect(notices()).toEqual(['Garden deleted.']))
})

// ── Who has it by then ──────────────────────────────────────────────────────────────────────────

/** Another window shares a project here with these agents, which this one has not heard of. */
const shareElsewhere = (id: string, agents: string[]) =>
  (hosts.local = hosts.local.map(record => (record.id === id ? { ...record, agents } : record)))
const having = (id: string) => hosts.local.find(record => record.id === id)?.agents

it.each([
  { now: ['default', 'ops', 'scout'], said: 'Shared with Hermes, Ops, Scout', was: ['default', 'scout'] },
  { now: ['default', 'scout'], said: 'Shared with Hermes, Scout', was: ['default'] },
  { now: ['default'], said: 'This removes the saved project from Hermes.', was: ['default', 'scout'] }
])(
  'the question goes by who has the project by then ($now), not by the copies here ($was)',
  async ({ now, said, was }) => {
    shareElsewhere('web', was)
    await mount()
    shareElsewhere('web', now)

    expect((await askToDelete()).textContent).toContain(said)
    expect(written).toEqual([])
  }
)

it('the agents to share it with are ticked by that word too, so that saving takes it from no one unseen', async () => {
  await mount()
  shareElsewhere('web', ['default', 'ops', 'scout'])
  await askToShare()
  expect(boxes()).toEqual(['Hermes checked', 'Ops checked', 'Scout checked'])

  tick('Scout')
  click('Save')
  await waitFor(() => expect(having('web')).toEqual(['default', 'ops']))
})

it.each([
  { answer: () => Promise.reject(new Error('not connected')), what: 'cannot be reached' },
  // Its connection is opened first, which takes far longer than the request may.
  { answer: () => new Promise(() => {}), what: 'has yet to answer' }
])('the question does without the word of a gateway that $what', async ({ answer: none }) => {
  await mount()
  vi.useFakeTimers()
  gateway.request.mockImplementation(none)
  choose('Delete project')
  await act(() => vi.advanceTimersByTimeAsync(2_500))
  expect(screen.getByRole('dialog').textContent).toContain('Shared with Hermes, Scout')
})

// A gateway from before this refuses what it does not know, and is asked who has the project right before the change.
describe.each([{ was: false }, { was: true }])('at a gateway from before this ($was),', ({ was }) => {
  beforeEach(() => void (older = was))

  it('a project taken from one agent stays with one that joined it since the question was asked', async () => {
    await mount()
    await askToDelete()
    shareElsewhere('web', ['default', 'ops', 'scout'])
    click('Remove from Scout')

    await waitFor(() => expect(Object.keys(copies())).toEqual(['default', 'ops']))
    expect(having('web')).toEqual(['default', 'ops'])
    expect(hosts.studio[0].agents).toEqual(['default'])
    expect(errors()).toEqual([])
  })

  it.each([
    { by: 'ops', id: 'garden', name: 'Garden', now: ['ops', 'scout'], said: 'Shared with Ops, Scout', yes: 'Delete' },
    {
      by: 'scout',
      id: 'web',
      name: 'Website',
      now: ['default', 'ops', 'scout'],
      said: 'Shared with Hermes, Ops, Scout',
      yes: 'Delete for all agents'
    }
  ])(
    '$name, which has others than the question named, stays, and that is asked again by the names it has',
    async one => {
      await mount(one)
      await askToDelete(one.name)
      shareElsewhere(one.id, one.now)
      click(one.yes)

      await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain(one.said))
      expect([having(one.id), shown(), notices()]).toEqual([one.now, one.name, []])

      click('Delete for all agents')
      await waitFor(() => expect(having(one.id)).toBeUndefined())
      await waitFor(() => expect(notices()).toEqual([`${one.name} deleted.`]))
      expect(strip()).toBeNull()
    }
  )

  it('a yes is for the agents that the question named, though this window has read of another one meanwhile', async () => {
    await mount()
    const question = await askToDelete()
    const asked = question.textContent
    expect(asked).toContain('Shared with Hermes, Scout')
    shareElsewhere('web', ['default', 'ops', 'scout'])
    await readAgain()
    expect(Object.keys(copies())).toEqual(['default', 'scout', 'ops'])
    expect(question.textContent).toBe(asked)

    click('Delete for all agents')
    await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('Shared with Hermes, Ops, Scout'))
    expect([having('web'), shown(), notices()]).toEqual([['default', 'ops', 'scout'], 'Website', []])
  })

  it('an agent that is the last to have a project keeps it, still shown, until a yes deletes it', async () => {
    await mount()
    await askToDelete()
    shareElsewhere('web', ['scout'])
    click('Remove from Scout')

    await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('This removes the saved project'))
    await waitFor(() => expect(Object.keys(copies())).toEqual(['scout']))
    expect([having('web'), shown(), notices()]).toEqual([['scout'], 'Website', []])

    click('Delete')
    await waitFor(() => expect(having('web')).toBeUndefined())
    await waitFor(() => expect(notices()).toEqual(['Website deleted.']))
  })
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
    change: async () => {
      await askToShare()
      tick('Hermes')
      click('Save')
    },
    method: 'projects.set_agents',
    what: 'other agents'
  },
  {
    change: async () => {
      await askToDelete()
      click('Remove from Hermes')
    },
    method: 'projects.leave',
    what: 'to take it from one agent'
  },
  {
    change: async () => {
      await askToDelete()
      click('Delete for all agents')
    },
    method: 'projects.delete',
    what: 'to delete it'
  }
])('refused $what, the project is as it was, still shown, and the refusal is said', async ({ change, method }) => {
  await mount()
  const before = copies()
  refused = method
  await change()

  await waitFor(() => expect(errors()).toHaveLength(1))
  await waitFor(() => expect(copies()).toEqual(before))
  expect(shown()).toBe('Website')
  expect(titles()).toEqual(['Order flour', 'Draw a logo'])
})

it.each([
  { has: 'scout', refuses: '', what: 'it is shown as that one’s' },
  { has: 'ops', refuses: 'projects.set_agents', what: 'refused, it is still shown as the first one’s' }
])('given by the only agent that has it to another, $what', async ({ has, refuses }) => {
  await mount({ by: 'ops', id: 'garden' })
  refused = refuses
  await askToShare('Garden')
  // Some agent has it at any time.
  tick('Scout')
  tick('Ops')
  click('Save')

  await waitFor(() => expect(errors()).toHaveLength(refuses ? 1 : 0))
  await waitFor(() => expect(Object.keys(copies('garden'))).toEqual([has]))
  await rest()
  expect(shown()).toBe('Garden')
})

it.each([
  { by: 'ops', id: 'garden', name: 'Garden', yes: 'Delete' },
  { by: 'default', id: 'web', name: 'Website', yes: 'Delete for all agents' },
  { by: 'default', id: 'web', name: 'Website', yes: 'Remove from Scout' }
])(
  '$yes at a gateway that cannot be reached: said once, and nothing is said to be deleted; $name is shown',
  async one => {
    await mount(one)
    await askToDelete(one.name)
    gateway.request.mockRejectedValue(new Error('not connected'))
    click(one.yes)

    await waitFor(() => expect(errors()).toHaveLength(1))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: 2_000 })
    await rest()
    expect([notices().length, shown()]).toEqual([1, one.name])
  }
)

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
  { id: 'garden', left: [], name: 'Garden', of: 'ops', what: 'deleted', yes: 'Delete' },
  {
    id: 'web',
    left: [],
    name: 'Website',
    of: 'default',
    what: 'deleted for all agents',
    yes: 'Delete for all agents'
  },
  {
    id: 'web',
    left: ['scout'],
    name: 'Website',
    of: 'default',
    what: 'taken from its agent',
    yes: 'Remove from Hermes'
  }
]

it.each(REMOVALS.flatMap(removal => [true, false].map(first => ({ ...removal, first }))))(
  '$what, a project does not come back with an answer from before, whether that is first ($first) or last',
  async ({ first, id, left, name, of, yes }) => {
    await mount({ by: of, id })
    await askToDelete(name)
    const answerNow = askBefore()
    const saved = deferred<void>()
    saving = () => saved.promise
    click(yes)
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
    await askToDelete(one.name)
    const answerNow = askBefore()
    const saved = deferred<void>()
    refused = one.what === 'taken from its agent' ? 'projects.leave' : 'projects.delete'
    saving = () => saved.promise
    click(one.yes)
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
