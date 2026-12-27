// Who a new chat is with, chosen in its own message box (draft-agent-picker.tsx), in the chat as the app draws it.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { WritableAtom } from 'nanostores'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ChatView } from '@/app/chat'
import { startSimplifiedAgentSession } from '@/app/chat/sidebar/simplified-new-session-model'
import { useKeybinds } from '@/app/hooks/use-keybinds'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { $pluginRecords } from '@/contrib/plugins-store'
import { I18nProvider } from '@/i18n'
import { openGroupChat } from '@/plugins/hermes-bots/group-chat-view'
import { takeWrittenForGroup } from '@/plugins/hermes-bots/group-panes'
import { setInboxSidebar } from '@/store/chat-inbox'
import {
  type ComposerAttachment,
  freshDraftScope,
  mainComposerScope,
  stashSessionDraft,
  takeSessionDraft
} from '@/store/composer'
import { $fleetRoster } from '@/store/fleet-roster'
import { setInterfaceMode } from '@/store/interface-mode'
import {
  $gatewaySwapTarget,
  $newChatProfile,
  $newChatRoute,
  captureNewChatSource,
  resolveNewChatOwnerRoute
} from '@/store/profile'
import { $freshDraftReady, $gatewayState, $messages, setConnection, setSelectedStoredSessionId } from '@/store/session'
import { $shellChoice } from '@/store/shell-variant'
import { $signUpRequired } from '@/store/visitor-access'
import { stubMenuDomApis, stubResizeObserver } from '@/test/jsdom'

import { focusComposerInput } from './focus'

const wire = vi.hoisted(() => ({ connectionId: 'local' as null | string, poppedOut: false }))

vi.mock('@/store/gateway', async original => ({
  ...(await original<Record<string, unknown>>()),
  activeGatewayConnectionId: () => wire.connectionId,
  ensureGatewayForAgent: vi.fn(async (connectionId: string) => {
    wire.connectionId = connectionId

    return true
  }),
  requestGatewayForAgent: vi.fn(async () => ({}))
}))
vi.mock('@/store/visitor-access', async original => ({
  ...(await original<Record<string, unknown>>()),
  $signUpRequired: (await import('nanostores')).atom(false)
}))
vi.mock('@/store/windows', async original => ({
  ...(await original<Record<string, unknown>>()),
  isAuxiliaryWindow: () => wire.poppedOut
}))
vi.mock('@/components/assistant-ui/thread', () => ({ Thread: () => null }))
vi.mock('@/components/Backdrop', () => ({ Backdrop: () => null }))
vi.mock('@/components/prompt-overlays', () => ({ PromptOverlays: () => null }))
vi.mock('@/plugins/hermes-bots/i18n', async original =>
  (await import('@/test/bots-screen-mocks')).botsI18nMock(original)
)
vi.mock('@/plugins/hermes-bots/group-chat-view', () => ({ openGroupChat: vi.fn() }))
// The dialog is the app's own. What is asked here is that the box it was opened from hears nothing of what is done in it.
vi.mock('@/plugins/hermes-bots/create-dialog', () => ({
  CreateGroupChatDialog: ({
    onClose,
    onCreated
  }: {
    onClose: () => void
    onCreated: (key: string, by: 'key') => void
  }) => (
    <Dialog onOpenChange={open => void (open || onClose())} open>
      <DialogContent>
        <DialogTitle>New group chat</DialogTitle>
        <form onSubmit={event => event.preventDefault()}>
          <input aria-label="Group name" />
        </form>
        <button
          onClick={() => {
            onClose()
            onCreated('canonical:hikers', 'key')
          }}
        >
          Create
        </button>
      </DialogContent>
    </Dialog>
  )
}))

type Listed = [connectionId: string, profile: string, name: string]

const HERMES: Listed = ['local', 'default', 'Hermes']
const ATLAS: Listed = ['local', 'atlas', 'Atlas']
const STUDIO_ATLAS: Listed = ['studio', 'atlas', 'Atlas']
const MACHINES: Record<string, string> = { local: 'This device', studio: 'Studio' }
const more = (...names: string[]) => names.map((name): Listed => ['local', name.toLowerCase(), name])

function listAgents(listed: Listed[], unreachable: string[] = []) {
  const kind = (connectionId: string) => (connectionId === 'local' ? 'local' : 'ssh')

  $fleetRoster.set({
    agents: listed.map(([connectionId, profile, display_name]) => ({
      connectionId,
      connectionKind: kind(connectionId),
      connectionLabel: MACHINES[connectionId],
      profile,
      profileMetadata: { display_name }
    })),
    primaryConnectionId: 'local',
    sources: [...new Set(listed.map(([connectionId]) => connectionId))].map(connectionId => ({
      connectionId,
      kind: kind(connectionId),
      label: MACHINES[connectionId],
      reachable: !unreachable.includes(connectionId)
    }))
  } as never)
}

const onSubmit = vi.fn(async () => true)

const chat = () => (
  <I18nProvider configClient={null} initialLocale="en">
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <ChatView
          gateway={null}
          modelMenuContent={<div>Every model</div>}
          onAddContextRef={vi.fn()}
          onAddUrl={vi.fn()}
          onAttachDroppedItems={vi.fn()}
          onAttachImageBlob={vi.fn()}
          onCancel={vi.fn()}
          onDeleteSelectedSession={vi.fn()}
          onEdit={vi.fn()}
          onPasteClipboardImage={vi.fn()}
          onPickFiles={vi.fn()}
          onPickFolders={vi.fn()}
          onPickImages={vi.fn()}
          onReload={vi.fn()}
          onRemoveAttachment={vi.fn()}
          onRetryResume={vi.fn()}
          onSteer={vi.fn()}
          onSubmit={onSubmit}
          onThreadMessagesChange={vi.fn()}
          onToggleSelectedPin={vi.fn()}
        />
      </MemoryRouter>
    </QueryClientProvider>
  </I18nProvider>
)

/** The app's own keys, which also bring the caret back to the box when a menu there closes. */
function Shortcuts() {
  useKeybinds({
    archiveSelectedSession: vi.fn(),
    openNewSessionTab: vi.fn(),
    requestGateway: vi.fn(),
    startFreshSession: vi.fn(),
    toggleCommandCenter: vi.fn(),
    toggleSelectedPin: vi.fn()
  })

  return null
}

const avatar = () => screen.queryByRole('button', { name: /^New chat in: / })
const box = () => window.document.querySelector<HTMLElement>('[data-slot="composer-rich-input"]')!
const header = () => screen.queryByTestId('chat-agent-chip')
const openMenu = () => fireEvent.pointerDown(avatar()!, { button: 0, ctrlKey: false })
const rows = () => screen.queryAllByRole('menuitemradio')
const said = () => rows().map(row => row.textContent)
const groupChat = () => screen.queryByRole('menuitem', { name: 'New group chat' })
const focusIsOn = (element: () => Element | null) =>
  waitFor(() => expect(window.document.activeElement).toBe(element()))
const arrived = () => act(() => vi.waitFor(() => expect($gatewaySwapTarget.get()).toBeNull()))

/** The chat on screen, with the caret in its box as a new chat has it. */
async function show() {
  render(chat())
  await focusIsOn(box)
}

/** The box asks for the focus, and once more a little later (focusComposerInput). On a busy machine the person has gone
 *  on by then. */
const boxAsks = () => act(() => focusComposerInput(box()))
const boxHasAskedAgain = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 50)))

const isWith = () => resolveNewChatOwnerRoute()

beforeEach(async () => {
  stubMenuDomApis()
  stubResizeObserver()
  onSubmit.mockClear()
  vi.mocked(openGroupChat).mockClear()
  wire.connectionId = 'local'
  wire.poppedOut = false
  window.hermesDesktop = { getConnectionFor: async (agent: object) => ({ ...agent, mode: 'remote' }) } as never
  $shellChoice.set(true)
  setInboxSidebar(true)
  setInterfaceMode('advanced')
  $pluginRecords.set({ 'hermes-bots': { status: 'loaded' } } as never)
  setConnection({ connectionId: 'local', mode: 'local' } as never)
  $gatewayState.set('open')
  listAgents([HERMES, ATLAS])
  startSimplifiedAgentSession({ connectionId: 'local', profile: 'default' })
  await arrived()
  $freshDraftReady.set(true)
  stashSessionDraft(freshDraftScope(), 'Map a two-day hike.', [])
})

afterEach(() => {
  cleanup()
  mainComposerScope.clear()
  $messages.set([])
  setSelectedStoredSessionId(null)
  $freshDraftReady.set(false)
  $newChatRoute.set(null)
  $newChatProfile.set(null)
  captureNewChatSource(null)
  $fleetRoster.set(null)
  $gatewayState.set('idle')
  setConnection(null)
  $pluginRecords.set({})
  setInterfaceMode('simple')
  $shellChoice.set(null)
  ;($signUpRequired as WritableAtom<boolean>).set(false)
  Reflect.deleteProperty(window, 'hermesDesktop')
})

describe('the agent in a new chat’s message box', () => {
  it('is the one it starts with, and the menu has that first', async () => {
    listAgents([ATLAS, HERMES])
    await show()
    expect(avatar()?.getAttribute('aria-label')).toBe('New chat in: Hermes')
    expect(avatar()?.textContent).toBe('')

    openMenu()
    expect(said()).toEqual(['HermesDefault', 'Atlas'])
    expect(rows().map(row => row.getAttribute('aria-checked'))).toEqual(['true', 'false'])
    expect(groupChat()).toBeTruthy()
  })

  it('is whoever is chosen, with what is typed as it was and the caret back in the box', async () => {
    await show()
    act(() => avatar()!.focus())
    openMenu()
    fireEvent.click(rows()[1])
    await arrived()

    expect(rows()).toEqual([])
    expect(avatar()?.getAttribute('aria-label')).toBe('New chat in: Atlas')
    expect(isWith()).toMatchObject({ connectionId: 'local', profile: 'atlas' })
    expect(box().textContent).toBe('Map a two-day hike.')
    await focusIsOn(box)
  })

  it('stays as it was when the menu is closed without a choice, and has the focus again', async () => {
    await show()
    act(() => avatar()!.focus())
    openMenu()
    fireEvent.keyDown(rows()[0], { key: 'Escape' })

    await focusIsOn(avatar)
    expect(rows()).toEqual([])
    expect(isWith()).toMatchObject({ connectionId: 'local', profile: 'default' })
    expect(box().textContent).toBe('Map a two-day hike.')
  })

  it.each(['Enter', ' ', 'ArrowDown', 'ArrowUp'])('opens with the key "%s"', async key => {
    await show()
    fireEvent.keyDown(avatar()!, { key })

    expect(rows()).toHaveLength(2)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it.each([
    [
      'a key',
      () => {
        boxAsks()
        act(() => avatar()!.focus())
        fireEvent.keyDown(avatar()!, { key: 'Enter' })
      }
    ],
    [
      'a click as the pointer gets there',
      () => {
        act(() => box().blur())
        // Over the chat the box takes the caret by itself.
        fireEvent.pointerMove(avatar()!, { clientX: 40, clientY: 40, pointerType: 'mouse' })
        openMenu()
      }
    ]
  ])('keeps the menu that was opened by %s while the box still asks for the focus', async (_how, open) => {
    await show()
    open()
    expect(rows()).toHaveLength(2)

    await boxHasAskedAgain()
    expect(rows()).toHaveLength(2)
  })

  it('has Enter for itself once it has the focus, while the box still asks for that', async () => {
    await show()
    boxAsks()
    act(() => avatar()!.focus())
    await boxHasAskedAgain()
    fireEvent.keyDown(window.document.activeElement!, { key: 'Enter' })

    expect(rows()).toHaveLength(2)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('opens from the model menu, which gives the caret back to the box as it closes', async () => {
    render(<Shortcuts />, { wrapper: MemoryRouter })
    await show()
    fireEvent.pointerDown(screen.getByTestId('model-pill'), { button: 0, ctrlKey: false })
    expect(screen.getByRole('menu').textContent).toBe('Every model')

    openMenu()
    await boxHasAskedAgain()
    expect(rows()).toHaveLength(2)
  })

  it('is told apart by its machine where agents live on several', async () => {
    listAgents([HERMES, ATLAS, STUDIO_ATLAS], ['studio'])
    await show()
    openMenu()
    expect(said()[0]).toBe('HermesDefault · This device')
    expect(said().slice(1).sort()).toEqual(['AtlasStudio · Offline', 'AtlasThis device'])

    fireEvent.click(rows().find(row => row.textContent?.includes('Studio'))!)
    await arrived()
    expect(avatar()?.getAttribute('aria-label')).toBe('New chat in: Atlas · Studio')
    expect(isWith()).toMatchObject({ connectionId: 'studio', profile: 'atlas' })
  })

  it('is looked for by eye among a few', async () => {
    listAgents([HERMES, ATLAS, STUDIO_ATLAS, ...more('Bo', 'Cy', 'Di', 'Ed')])
    await show()
    openMenu()

    expect(rows()).toHaveLength(7)
    expect(screen.queryByRole('textbox', { name: /Search agents/ })).toBeNull()
  })

  it('is found by name or machine among many', async () => {
    listAgents([HERMES, ATLAS, STUDIO_ATLAS, ...more('Bo', 'Cy', 'Di', 'Ed', 'Flo')])
    await show()
    openMenu()

    const search = screen.getByRole('textbox', { name: /Search agents/ })
    const look = (value: string) => fireEvent.change(search, { target: { value } })

    look('atl')
    expect(said().sort()).toEqual(['AtlasStudio', 'AtlasThis device'])
    expect(groupChat()).toBeTruthy()

    look('nobody')
    expect(rows()).toEqual([])
    expect(within(screen.getByRole('menu')).getByRole('status').textContent).toBe('No matching results found.')

    look('studio')
    fireEvent.keyDown(search, { key: 'Enter' })
    await arrived()
    expect(isWith()).toMatchObject({ connectionId: 'studio', profile: 'atlas' })
  })

  it('goes as soon as the first message is on its way, and the header has the name', async () => {
    await show()
    openMenu()
    fireEvent.click(rows()[1])
    await arrived()
    expect(header()).toBeNull()

    act(() => $messages.set([{ id: 'first', parts: [{ text: 'Map a two-day hike.', type: 'text' }], role: 'user' }]))
    expect(avatar()).toBeNull()
    expect(header()?.textContent).toBe('Atlas')

    // While the sidebar is by agent, it is there once the chat has an id, as before.
    act(() => setInboxSidebar(false))
    expect(header()).toBeNull()
  })
})

describe('no agent is offered', () => {
  it.each([
    ['while the sidebar is by agent', () => setInboxSidebar(false)],
    ['in the classic app', () => $shellChoice.set(false)],
    ['with one agent', () => listAgents([HERMES])],
    ['in a chat there is already', () => setSelectedStoredSessionId('with-hermes')],
    [
      'in a window that is only the one chat',
      () => {
        wire.poppedOut = true
        cleanup()
        render(chat())
      }
    ],
    ['to a visitor who is to sign up first', () => ($signUpRequired as WritableAtom<boolean>).set(true)]
  ])('%s', async (_where, there) => {
    render(chat())
    expect(avatar()).toBeTruthy()

    act(() => void there())
    expect(box()).toBeTruthy()
    expect(avatar()).toBeNull()
  })

  it('has no group chats where those are not loaded', async () => {
    $pluginRecords.set({})
    await show()
    openMenu()

    expect(rows()).toHaveLength(2)
    expect(groupChat()).toBeNull()
  })
})

describe('New group chat', () => {
  const FILE: ComposerAttachment = { id: 'file:/route.gpx', kind: 'file', label: 'route.gpx', path: '/route.gpx' }
  const LINK: ComposerAttachment = { id: 'url:peak', kind: 'url', label: 'peak', refText: '@url:peak' }
  const LOST: ComposerAttachment = { id: 'file:/gone.txt', kind: 'file', label: 'gone.txt', path: '/gone.txt' }

  async function startGroup() {
    await show()
    openMenu()
    fireEvent.click(groupChat()!)

    return within(await screen.findByRole('dialog'))
  }

  it('sends nothing from the box it was opened from', async () => {
    const name = (await startGroup()).getByRole('textbox', { name: 'Group name' })

    fireEvent.keyDown(name, { key: 'Enter' })
    fireEvent.submit(name.closest('form')!)

    expect(onSubmit).not.toHaveBeenCalled()
    expect(box().textContent).toBe('Map a two-day hike.')
  })

  it('leaves everything as it was when it is given up, and the caret in the box', async () => {
    await startGroup()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await focusIsOn(box)
    expect(avatar()?.getAttribute('aria-label')).toBe('New chat in: Hermes')
    expect(box().textContent).toBe('Map a two-day hike.')
    expect(openGroupChat).not.toHaveBeenCalled()
    // The menu and the dialog each keep the pointer off the page while they are open.
    expect(window.document.body.style.pointerEvents).toBe('')
  })

  it('takes along what its box has a place for, and leaves the rest', async () => {
    stashSessionDraft(freshDraftScope(), 'Map a two-day hike.', [FILE, LINK, LOST])
    window.hermesDesktop.readFileDataUrlForAttach = async path => {
      if (path === LOST.path) {
        throw new Error('no such file')
      }

      return 'data:text/plain;base64,aGk='
    }
    fireEvent.click((await startGroup()).getByRole('button', { name: 'Create' }))
    expect(openGroupChat).toHaveBeenCalledWith('canonical:hikers', 'key')

    // The group's box is not there yet: nothing has left this one.
    expect(box().textContent).toBe('Map a two-day hike.')
    expect(takeSessionDraft(freshDraftScope()).attachments).toHaveLength(3)

    const place = vi.fn()
    const upload = vi.fn(async (files: File[]) => files)

    act(() => takeWrittenForGroup('group-room:canonical:hikers', place, upload))
    expect(place).toHaveBeenCalledExactlyOnceWith('Map a two-day hike.')
    await waitFor(() => expect(upload).toHaveBeenCalled())
    expect(upload.mock.calls[0][0].map(file => [file.name, file.type])).toEqual([['route.gpx', 'text/plain']])

    await waitFor(() =>
      expect(takeSessionDraft(freshDraftScope()).attachments.map(({ id }) => id)).toEqual([LINK.id, LOST.id])
    )
    expect(box().textContent).toBe('')
  })
})
