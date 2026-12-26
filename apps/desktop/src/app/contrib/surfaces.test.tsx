import { act, cleanup, render, screen } from '@testing-library/react'
import { atom } from 'nanostores'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HermesGateway } from '@/hermes'
import { $inboxSidebarChoice, setInboxSidebar, setInboxSidebarFromConfig } from '@/store/chat-inbox'
import { $gateway } from '@/store/gateway'
import { $activeGatewayProfile } from '@/store/profile'
import { $shellChoice } from '@/store/shell-variant'

import { ChatRoutesSurface, SidebarSurface } from './surfaces'
import type { SidebarActions, WiringActions } from './types'

vi.mock('@/contrib/react/use-contributions', () => ({ useContributions: vi.fn() }))
vi.mock('@/store/connections', () => ({ $activeConnectionId: atom('local') }))
vi.mock('@/store/gateway', () => ({ $gateway: atom<unknown>(null) }))
vi.mock('@/store/profile', () => ({ $activeGatewayProfile: atom('default') }))
// The sidebar surface reads whether a chat tile has focus (store/session-focus derives it from the
// session store mocked below).
vi.mock('@/store/session-focus', () => ({
  $focusedSessionIsTile: atom(false),
  $focusedStoredSessionId: atom(null)
}))
vi.mock('@/store/session', () => ({
  $freshDraftReady: atom(false),
  $gatewayState: atom('open')
}))
vi.mock('../chat', () => ({
  ChatView: ({ gateway }: { gateway: { id?: string } | null }) => <div data-testid="gateway">{gateway?.id}</div>
}))
vi.mock('../chat/sidebar', () => ({ ChatSidebar: () => null }))
// The splash reads the live session store this file mocks; with no splash the pane is its routes.
vi.mock('../discovery/splash-layer', async () => ({
  SplashCoveredRoutes: (await import('./route-cover')).KeptChatRoutes
}))
vi.mock('../chat/sidebar/inbox/inbox-sidebar', () => ({ InboxSidebar: () => <div data-testid="one-list" /> }))
vi.mock('../chat/sidebar/portal/portal-sidebar', () => ({ PortalSidebar: () => <div data-testid="by-agent" /> }))
vi.mock('../right-sidebar/terminal/chrome', () => ({ TerminalPaneChrome: () => null }))
vi.mock('../shell/hooks/use-status-snapshot', () => ({ useStatusSnapshot: () => ({}) }))
vi.mock('../shell/hooks/use-statusbar-items', () => ({
  useStatusbarItems: () => ({ leftStatusbarItems: [], statusbarItems: [] })
}))
vi.mock('../shell/statusbar-controls', () => ({ StatusbarControls: () => null }))
vi.mock('../shell/approval-owner', () => ({
  useApprovalOwnerSync: () => {},
  useFocusedApprovalOwner: () => ({ connectionId: 'local', profile: 'default' })
}))
vi.mock('../routes', () => ({
  contributedRoutes: () => [],
  isOverlayView: () => false,
  NEW_CHAT_ROUTE: '/new',
  ROUTES_AREA: 'routes',
  sessionRoute: (id: string) => `/${id}`
}))
vi.mock('./latest-actions', () => ({ latestChatActions: () => ({}), latestSidebarActions: () => ({}) }))
vi.mock('./panes', () => ({ setStatusbarItemGroup: vi.fn(), useStatusbarContributions: () => [] }))
vi.mock('../shell/model-menu-panel', () => ({ ModelMenuPanel: () => null }))
vi.mock('../shell/reasoning-menu-panel', () => ({ ReasoningMenuPanel: () => null }))

// These routes are the classic shell's; the redesign has its own surface tests.
beforeEach(() => $shellChoice.set(false))
afterEach(() => $shellChoice.set(null))

afterEach(() => {
  cleanup()
  $gateway.set(null)
  $activeGatewayProfile.set('default')
})

describe('ChatRoutesSurface', () => {
  it('passes the live gateway after an open-to-open profile switch', () => {
    const gatewayA = { id: 'a' } as unknown as HermesGateway
    const gatewayB = { id: 'b' } as unknown as HermesGateway

    $gateway.set(gatewayA)
    const actions = { getGateway: () => $gateway.get() } as unknown as WiringActions

    render(
      <MemoryRouter>
        <ChatRoutesSurface actions={actions} />
      </MemoryRouter>
    )

    expect(screen.getByTestId('gateway').textContent).toBe('a')

    act(() => {
      $gateway.set(gatewayB)
      $activeGatewayProfile.set('other')
    })

    expect(screen.getByTestId('gateway').textContent).toBe('b')
  })
})

describe('SidebarSurface in the redesign', () => {
  beforeEach(() => $shellChoice.set(true))

  afterEach(() => {
    $inboxSidebarChoice.set(null)
    setInboxSidebarFromConfig(true)
  })

  const shown = () => ['by-agent', 'one-list'].filter(id => screen.queryByTestId(id))

  it('draws the one list from the first paint, the sidebar by agent where it is turned off, and swaps at once', () => {
    render(
      <MemoryRouter>
        <SidebarSurface actions={{} as SidebarActions} currentView="chat" />
      </MemoryRouter>
    )

    expect(shown()).toEqual(['one-list'])

    act(() => setInboxSidebarFromConfig(false))
    expect(shown()).toEqual(['by-agent'])

    act(() => setInboxSidebar(true))
    expect(shown()).toEqual(['one-list'])

    act(() => setInboxSidebar(false))
    expect(shown()).toEqual(['by-agent'])
  })

  it('draws the one list where nobody has chosen, and once it is switched off the sidebar by agent, after a reload too', async () => {
    /** What a reload keeps is what this browser has stored. */
    const reload = async () => {
      cleanup()
      vi.resetModules()
      const [surfaces, inbox] = await Promise.all([import('./surfaces'), import('@/store/chat-inbox')])
      render(
        <MemoryRouter>
          <surfaces.SidebarSurface actions={{} as SidebarActions} currentView="chat" />
        </MemoryRouter>
      )

      return inbox
    }

    const { setInboxSidebar: choose } = await reload()
    expect(shown()).toEqual(['one-list'])

    act(() => choose(false))
    expect(shown()).toEqual(['by-agent'])
    await reload()
    expect(shown()).toEqual(['by-agent'])
  })

  it('leaves a return to the classic shell its own sidebar', () => {
    $shellChoice.set(false)
    render(
      <MemoryRouter>
        <SidebarSurface actions={{} as SidebarActions} currentView="chat" />
      </MemoryRouter>
    )

    expect(shown()).toEqual([])
  })
})
