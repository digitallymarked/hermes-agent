import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { stubMenuDomApis, stubResizeObserver } from '@/test/jsdom'

import { focusComposerInput } from './focus'
import { RICH_INPUT_SLOT } from './rich-editor'
import { usePaneGatedMenu } from './use-pane-gated-menu'

/** An editor and a menu that closes once the focus leaves it, as the redesign's model menu does. */
function Row() {
  const menu = usePaneGatedMenu()

  return (
    <>
      <div data-slot={RICH_INPUT_SLOT} data-testid="editor" tabIndex={0} />
      <DropdownMenu modal={false} onOpenChange={menu.setOpen} open={menu.open}>
        <DropdownMenuTrigger>Model</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>A model</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
}

const editor = () => screen.getByTestId('editor')

beforeEach(() => {
  stubMenuDomApis()
  stubResizeObserver()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it('stays open when the editor’s own focus retries, queued before it was opened, come due', () => {
  render(<Row />)
  act(() => focusComposerInput(editor()))
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Model' }), { button: 0, ctrlKey: false })
  act(() => void vi.runAllTimers())
  expect(screen.queryByRole('menu')).toBeTruthy()

  // A later request is the person's latest word again.
  act(() => focusComposerInput(editor()))
  act(() => void vi.runAllTimers())
  expect(screen.queryByRole('menu')).toBeNull()
  expect(window.document.activeElement).toBe(editor())
})
