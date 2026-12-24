// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { portalSettleCopy } from '@/app/chat/sidebar/portal/portal-settle-copy'
import { en } from '@/i18n/en'

import { SessionsSettings } from './sessions-settings'
import { settingsPagesCopy } from './settings-pages-copy'

const locale = vi.hoisted(() => ({ current: 'en' }))

vi.mock('@/i18n', () => ({
  isBundledLocale: () => true,
  useI18n: () => ({ locale: locale.current, t: en })
}))

const getHermesConfigRecord = vi.hoisted(() => vi.fn())
const saveHermesConfig = vi.hoisted(() => vi.fn())

vi.mock('@/hermes', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getHermesConfigRecord,
  saveHermesConfig
}))

const copy = portalSettleCopy('en')
const periods = settingsPagesCopy('en').archiveChats

const settleSelect = () => screen.findByRole('combobox', { name: copy.autoSettlePeriod })

const open = async () =>
  fireEvent.pointerDown(await settleSelect(), { button: 0, ctrlKey: false, pointerType: 'mouse' })

describe('the automatic settle period in Settings', () => {
  // Radix Select calls scrollIntoView / pointer-capture APIs jsdom lacks.
  beforeAll(() => {
    for (const [name, value] of [
      ['scrollIntoView', vi.fn()],
      ['hasPointerCapture', vi.fn(() => false)],
      ['releasePointerCapture', vi.fn()]
    ] as const) {
      Object.defineProperty(Element.prototype, name, { configurable: true, value })
    }
  })

  beforeEach(() => {
    locale.current = 'en'
    // The config REST is reached through the desktop bridge; its presence is all these rows check.
    Object.defineProperty(window, 'hermesDesktop', { configurable: true, value: {} })
    saveHermesConfig.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => {
    cleanup()
    Reflect.deleteProperty(window, 'hermesDesktop')
  })

  it('starts at Never and offers 3, 7, 14 and 30 days', async () => {
    getHermesConfigRecord.mockResolvedValue({ sessions: { auto_settle_days: 0 } })
    render(<SessionsSettings />)

    expect((await settleSelect()).textContent).toBe(periods.off)
    await open()

    expect((await screen.findAllByRole('option')).map(option => option.textContent)).toEqual([
      periods.off,
      ...[3, 7, 14, 30].map(periods.afterDays)
    ])
  })

  it('saves the chosen period alone, and 0 for Never', async () => {
    getHermesConfigRecord.mockResolvedValue({ sessions: { auto_archive: true, auto_settle_days: 0 } })
    render(<SessionsSettings />)

    await open()
    fireEvent.click(await screen.findByRole('option', { name: periods.afterDays(7) }))
    await waitFor(() =>
      expect(saveHermesConfig).toHaveBeenLastCalledWith({ sessions: { auto_settle_days: 7 } }, undefined)
    )
    expect((await settleSelect()).textContent).toBe(periods.afterDays(7))

    await open()
    fireEvent.click(await screen.findByRole('option', { name: periods.off }))
    await waitFor(() =>
      expect(saveHermesConfig).toHaveBeenLastCalledWith({ sessions: { auto_settle_days: 0 } }, undefined)
    )
  })

  it('keeps a period set by hand on offer', async () => {
    getHermesConfigRecord.mockResolvedValue({ sessions: { auto_settle_days: 10 } })
    render(<SessionsSettings />)

    expect((await settleSelect()).textContent).toBe(periods.afterDays(10))
  })

  it('is not offered when the backend does not serve the setting', async () => {
    getHermesConfigRecord.mockResolvedValue({ sessions: { auto_archive: false, auto_archive_days: 3 } })
    render(<SessionsSettings />)

    // The auto-archive select from the same config read has arrived, so the page is done loading.
    await screen.findByRole('combobox', { name: periods.period })
    expect(screen.queryByRole('combobox', { name: copy.autoSettlePeriod })).toBeNull()
    expect(screen.queryByText(copy.autoSettleTitle)).toBeNull()
  })

  it('reads in the language of the app', async () => {
    locale.current = 'de'
    getHermesConfigRecord.mockResolvedValue({ sessions: { auto_settle_days: 3 } })
    render(<SessionsSettings />)

    const select = await screen.findByRole('combobox', { name: portalSettleCopy('de').autoSettlePeriod })

    expect(select.textContent).toBe(settingsPagesCopy('de').archiveChats.afterDays(3))
    expect(screen.getByText(portalSettleCopy('de').autoSettleTitle)).toBeTruthy()
    expect(portalSettleCopy('de').autoSettleTitle).not.toBe(copy.autoSettleTitle)
  })
})
