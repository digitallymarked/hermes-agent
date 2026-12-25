// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'

const KEY = 'hermes.desktop.inboxSidebar.v1'

/** One page load: the store reads what this browser kept. */
async function load(stored?: string) {
  if (stored !== undefined) {
    window.localStorage.setItem(KEY, stored)
  }

  vi.resetModules()

  return import('./chat-inbox')
}

afterEach(() => window.localStorage.clear())

it('keeps the stock sidebar on a profile with no choice and no config', async () => {
  const { $inboxSidebar, setInboxSidebarFromConfig } = await load()

  expect($inboxSidebar.get()).toBe(false)

  for (const value of [undefined, false, 'true', 1]) {
    setInboxSidebarFromConfig(value)
    expect($inboxSidebar.get()).toBe(false)
  }

  expect(window.localStorage.getItem(KEY)).toBeNull()
})

it('follows the config default, both ways, until a choice is made', async () => {
  const { $inboxSidebar, setInboxSidebarFromConfig } = await load()

  setInboxSidebarFromConfig(true)
  expect($inboxSidebar.get()).toBe(true)

  setInboxSidebarFromConfig(false)
  expect($inboxSidebar.get()).toBe(false)
  expect(window.localStorage.getItem(KEY)).toBeNull()
})

it('lets the choice made here beat the config default, both ways', async () => {
  const { $inboxSidebar, setInboxSidebar, setInboxSidebarFromConfig } = await load()

  setInboxSidebarFromConfig(true)
  setInboxSidebar(false)
  expect($inboxSidebar.get()).toBe(false)
  expect(window.localStorage.getItem(KEY)).toBe('false')

  setInboxSidebarFromConfig(false)
  setInboxSidebar(true)
  expect($inboxSidebar.get()).toBe(true)
  setInboxSidebarFromConfig(false)
  expect($inboxSidebar.get()).toBe(true)
  expect(window.localStorage.getItem(KEY)).toBe('true')
})

it('honours a choice kept by an earlier start over the config default', async () => {
  for (const [stored, config] of [
    ['true', false],
    ['false', true]
  ] as const) {
    const { $inboxSidebar, setInboxSidebarFromConfig } = await load(stored)

    setInboxSidebarFromConfig(config)
    expect($inboxSidebar.get()).toBe(stored === 'true')
  }
})

it('shows only in the redesigned sidebar, whatever the setting says', async () => {
  const { $inboxShowing, setInboxSidebar } = await load()
  const { setPortalPreferred } = await import('./shell-variant')
  expect($inboxShowing.get()).toBe(false)

  setInboxSidebar(true)
  expect($inboxShowing.get()).toBe(true)

  setPortalPreferred(false)
  expect($inboxShowing.get()).toBe(false)
})

it('opens the next start as configured, before its config has been read', async () => {
  const first = await load()
  first.setInboxSidebarFromConfig(true)

  expect((await load()).$inboxSidebar.get()).toBe(true)

  const third = await load()
  third.setInboxSidebarFromConfig(false)

  expect((await load()).$inboxSidebar.get()).toBe(false)
})
