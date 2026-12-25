import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { agentSidebarKey } from '@/store/agent-sidebar-preferences'
import { $inboxSidebarChoice, setInboxSidebar } from '@/store/chat-inbox'
import { $notifications, clearNotifications } from '@/store/notifications'
import { $portalAgentProjects, $portalProjectBackendSupport } from '@/store/portal-projects'
import { $sessions } from '@/store/session'
import { $shellChoice, setPortalPreferred } from '@/store/shell-variant'
import { makeSessionInfo } from '@/test/session-info'

import { filePromptedChat } from './file-prompted-chat'

const move = vi.hoisted(() => vi.fn(async () => true))
const restore = vi.hoisted(() => vi.fn(async () => true))

vi.mock('@/store/portal-projects-sync', async original => ({
  ...(await original<object>()),
  persistPortalSessionMembership: move,
  restorePortalSessionMembershipSynced: restore
}))

const owner = { connectionId: 'local', profile: 'default' }
const key = agentSidebarKey(owner)
const hitmark = { backend: true, createdAt: 1, id: 'hit', name: 'Hitmark', path: '/work/hitmark' }
const ask = 'This is for the Hitmark project. Fix the tooltip.'

const setProjects = (...projects: object[]) =>
  $portalAgentProjects.set({ [key]: { projects: projects as never, sessionProject: {} } })

beforeEach(() => {
  move.mockClear()
  restore.mockClear()
  clearNotifications()
  setInboxSidebar(true)
  $portalProjectBackendSupport.set({ [key]: true })
  $sessions.set([makeSessionInfo({ connection_id: 'local', id: 's1', profile: 'default', project_id: null })])
  setProjects(hitmark)
})

afterEach(() => {
  $inboxSidebarChoice.set(null)
  $shellChoice.set(null)
})

it('files the chat where the prompt asks, changing membership alone, and offers Undo', async () => {
  await filePromptedChat('s1', owner, ask)

  expect(move).toHaveBeenCalledExactlyOnceWith(owner, 's1', { project_id: 'hit', state: 'assigned' })
  const [toast] = $notifications.get()
  expect(toast.message).toBe('Moved to Hitmark.')
  toast.action?.onClick()
  expect(restore).toHaveBeenCalledWith(owner, 's1', expect.objectContaining({ storedProjectId: null }))
})

it('leaves the chat alone when it is there already, the prompt does not ask, or the Inbox does not show', async () => {
  await filePromptedChat('s1', owner, 'Compare with the Hitmark project')

  $sessions.set([makeSessionInfo({ connection_id: 'local', id: 's1', profile: 'default', project_id: 'hit' })])
  await filePromptedChat('s1', owner, ask)

  $sessions.set([makeSessionInfo({ connection_id: 'local', id: 's1', profile: 'default', project_id: null })])
  setInboxSidebar(false)
  await filePromptedChat('s1', owner, ask)

  // The setting stays on through a return to the classic sidebar.
  setInboxSidebar(true)
  setPortalPreferred(false)
  await filePromptedChat('s1', owner, ask)

  expect(move).not.toHaveBeenCalled()
  expect($notifications.get()).toEqual([])
})

it('never moves a chat where filing it would change its working folder', async () => {
  $portalProjectBackendSupport.set({ [key]: false })
  await filePromptedChat('s1', owner, ask)
  expect(move).not.toHaveBeenCalled()
})

it('ignores archived projects and says nothing when the move did not land', async () => {
  setProjects({ ...hitmark, archived: true })
  await filePromptedChat('s1', owner, ask)
  expect(move).not.toHaveBeenCalled()

  setProjects(hitmark)
  move.mockResolvedValueOnce(false)
  await filePromptedChat('s1', owner, ask)
  expect($notifications.get()).toEqual([])
})
