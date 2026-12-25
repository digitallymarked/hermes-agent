// A chat popped out in its own window. The window's kind is read once per page load, so it has a file of its own.
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { expect, it, vi } from 'vitest'

vi.hoisted(() => window.history.replaceState(null, '', '/?win=secondary#/s1'))

import { group } from '@/components/pane-shell/tree/model'
import { TreeGroup } from '@/components/pane-shell/tree/renderer/tree-group'
import { provideZoneHeader } from '@/components/pane-shell/tree/renderer/zone-header-provider'
import { registry } from '@/contrib/registry'
import { $inboxShowing } from '@/store/chat-inbox'
import { stubMenuDomApis, stubResizeObserver } from '@/test/jsdom'

import { usePortalZoneHeader } from './portal-conversation-header'

it('keeps the bar that names the chat: no list stands beside it, whatever the main window shows', () => {
  provideZoneHeader(usePortalZoneHeader)
  stubMenuDomApis()
  stubResizeObserver()
  registry.register({
    area: 'panes',
    data: { placement: 'main' },
    id: 'workspace',
    render: () => null,
    title: 'Deploy watch'
  })
  expect($inboxShowing.get()).toBe(true)

  const { container } = render(
    <MemoryRouter>
      <TreeGroup node={group(['workspace'], { id: 'main' })} parentAxis="column" topEdge />
    </MemoryRouter>
  )

  expect(screen.getByRole('tab', { name: /Deploy watch/ })).toBeTruthy()
  expect(container.querySelector('[data-slot="portal-chat-bar-tools"]')).not.toBeNull()
  cleanup()
})
