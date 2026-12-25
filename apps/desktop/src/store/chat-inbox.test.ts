// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'

const KEY = 'hermes.desktop.inboxSidebar.v2'

/** One page load: the store reads what this browser kept. */
async function load(stored?: string) {
  if (stored !== undefined) {
    window.localStorage.setItem(KEY, stored)
  }

  vi.resetModules()

  return import('./chat-inbox')
}

afterEach(() => window.localStorage.clear())

it('is on with no choice and no config, and only an explicit false in the config turns it off', async () => {
  const { $inboxSidebar, setInboxSidebarFromConfig } = await load()

  expect($inboxSidebar.get()).toBe(true)

  // A gateway that does not send the key (an older one) leaves it on.
  for (const value of [undefined, null, 'false', 0]) {
    setInboxSidebarFromConfig(value)
    expect($inboxSidebar.get()).toBe(true)
  }

  setInboxSidebarFromConfig(false)
  expect($inboxSidebar.get()).toBe(false)
  expect(window.localStorage.getItem(KEY)).toBeNull()
})

it('is on where an earlier build kept its own default of off', async () => {
  window.localStorage.setItem('hermes.desktop.inboxSidebarDefault.v1', 'false')

  expect((await load()).$inboxSidebar.get()).toBe(true)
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

it('honours a choice an earlier build kept in this browser alone, until the next one is made', async () => {
  window.localStorage.setItem('hermes.desktop.inboxSidebar.v1', 'false')
  const { $inboxSidebar, setInboxSidebar } = await load()
  expect($inboxSidebar.get()).toBe(false)

  setInboxSidebar(true)
  expect((await load()).$inboxSidebar.get()).toBe(true)
})

it('opens as the machine was told in another of its windows: off in the app is off in its Webapp', async () => {
  vi.resetModules()
  const { hydrateFromSnapshot } = await import('@/lib/ui-preferences/sync')

  // What a window does with the machine's preferences before it loads anything else (lib/ui-preferences/boot.ts).
  hydrateFromSnapshot({ exists: true, generation: 'g', revision: 1, values: { [KEY]: 'false' } })
  expect((await load()).$inboxSidebar.get()).toBe(false)
})

it('shows only in the redesigned sidebar, whatever the setting says', async () => {
  const { $inboxShowing, setInboxSidebar } = await load()
  const { setPortalPreferred } = await import('./shell-variant')
  expect($inboxShowing.get()).toBe(true)

  setPortalPreferred(false)
  expect($inboxShowing.get()).toBe(false)

  setInboxSidebar(true)
  expect($inboxShowing.get()).toBe(false)

  setPortalPreferred(true)
  setInboxSidebar(false)
  expect($inboxShowing.get()).toBe(false)
})

it('opens the next start as configured, before its config has been read', async () => {
  const first = await load()
  first.setInboxSidebarFromConfig(false)

  expect((await load()).$inboxSidebar.get()).toBe(false)

  const third = await load()
  third.setInboxSidebarFromConfig(true)

  expect((await load()).$inboxSidebar.get()).toBe(true)
})
