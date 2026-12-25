// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'

import { RootTooltipProvider } from '@/components/ui/tooltip'
import { BUNDLED_LOCALES, I18nProvider } from '@/i18n'
import { registerAppLocale, resetAppLocaleRegistry } from '@/i18n/registry'

import { resolveInboxCopy } from './inbox-copy'
import { InboxSelectionBar } from './inbox-selection-bar'

const noop = () => {}

/** The strip's count as it is drawn: the parts whose own end may be cut, in their order. */
function countParts(locale: string, count: number) {
  render(
    <I18nProvider configClient={null} initialLocale={locale}>
      <RootTooltipProvider>
        <InboxSelectionBar busy={false} count={count} kind="open" onAct={noop} onClear={noop} onFocusLost={noop} />
      </RootTooltipProvider>
    </I18nProvider>
  )

  return [...screen.getByRole('toolbar').querySelector('[aria-hidden]')!.children].map(part => part.textContent)
}

afterEach(() => {
  cleanup()
  resetAppLocaleRegistry()
})

it.each(BUNDLED_LOCALES.flatMap(locale => [3, 120].map(count => ({ count, locale }))))(
  '$locale: the strip says all of its $count, and what is cut in a narrow one is never the number',
  ({ count, locale }) => {
    const parts = countParts(locale, count)

    expect(parts.join('')).toBe(resolveInboxCopy(locale).selected(count))
    // The end is what gets cut, so the part with the number has it first.
    expect(parts.at(-1)).toMatch(new RegExp(`^${count}`))
  }
)

it('a language pack may word the count without its number', () => {
  registerAppLocale('ko', { translations: { 'redesign.chatInbox.selected': '선택함' } }, 'backend')

  expect(countParts('ko', 3)).toEqual(['선택함'])
})

it('counts in the singular as each language does: French for 0 and 1, Spanish for 1 alone', () => {
  const said = (locale: string) => [0, 1, 2].map(resolveInboxCopy(locale).selected)

  expect(said('fr')).toEqual(['0 sélectionné', '1 sélectionné', '2 sélectionnés'])
  expect(said('es')).toEqual(['0 seleccionados', '1 seleccionado', '2 seleccionados'])
})
