// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const KEY = 'hermes.desktop.inboxSidebar.v1'

/** The store as a new window reads it, from what is saved. */
async function openWindow() {
  vi.resetModules()

  return import('./inbox-view')
}

describe('the choice between one list of chats and the sidebar by agent', () => {
  beforeEach(() => window.localStorage.clear())
  afterEach(() => window.localStorage.clear())

  it('is the one list for someone who never chose, and saves no choice for them', async () => {
    const { $inboxSidebar } = await openWindow()

    expect($inboxSidebar.get()).toBe(true)
    expect(window.localStorage.getItem(KEY)).toBeNull()
  })

  it('stays off in the next window once it was turned off', async () => {
    const { $inboxSidebar } = await openWindow()
    $inboxSidebar.set(false)

    expect((await openWindow()).$inboxSidebar.get()).toBe(false)
  })

  it('follows a saved off from before', async () => {
    window.localStorage.setItem(KEY, 'false')

    expect((await openWindow()).$inboxSidebar.get()).toBe(false)
  })
})
