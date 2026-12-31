// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import {
  $freshDraftKey,
  $heldDrafts,
  clearSessionDraft,
  rotateFreshDraftKey,
  stashSessionDraft,
  takeSessionDraft
} from './composer'
import { $draftChoices, discardDraft, keepDraftChoices, prepareDraft } from './inbox-drafts'
import {
  $pendingPortalProjectForNewChat,
  armPortalProjectNewChat,
  clearPendingPortalProjectNewChat
} from './portal-projects'
import {
  $freshSessionRequest,
  $newChatProfile,
  $newChatRoute,
  markFreshSessionServed,
  newSessionInAgent
} from './profile'
import {
  $activeSessionId,
  $currentModel,
  $newChatWorkspaceTarget,
  $selectedStoredSessionId,
  getCurrentModelSource,
  markComposerSelectionManual,
  setCurrentModel,
  setCurrentModelSource,
  setCurrentProvider,
  setFreshDraftReady
} from './session'

vi.mock('./gateway', async original => ({
  ...(await original<object>()),
  ensureGatewayForAgent: vi.fn(async () => null)
}))

let stop = () => {}
const settle = () => new Promise(resolve => setTimeout(resolve, 5))

beforeEach(async () => {
  rotateFreshDraftKey('__new__:one')
  $selectedStoredSessionId.set(null)
  $activeSessionId.set(null)
  setFreshDraftReady(true)
  $newChatRoute.set(null)
  $newChatProfile.set(null)
  $newChatWorkspaceTarget.set('/work/site')
  setCurrentModel('')
  setCurrentModelSource('')
  markFreshSessionServed($freshSessionRequest.get())
  stop = keepDraftChoices()
  await settle()
})

afterEach(() => {
  stop()
  clearPendingPortalProjectNewChat()
  Object.keys($heldDrafts.get()).forEach(clearSessionDraft)
})

it('keeps the folder, project and hand-picked model of a new chat once it holds something', async () => {
  setCurrentModel('opus')
  setCurrentProvider('anthropic')
  markComposerSelectionManual()
  armPortalProjectNewChat({ connectionId: null, profile: 'default' }, 'site', [])
  await settle()
  expect($draftChoices.get()).toEqual({})

  stashSessionDraft(null, 'Fix the header', [])
  await settle()
  expect($draftChoices.get()['__new__:one']).toMatchObject({
    cwd: '/work/site',
    model: { model: 'opus', provider: 'anthropic' },
    profile: 'default',
    project: { id: 'site' }
  })
})

it('does not take the next chat’s agent and folder for the last draft’s', async () => {
  stashSessionDraft(null, 'Fix the header', [])
  await settle()
  const before = $draftChoices.get()['__new__:one']

  newSessionInAgent({ connectionId: 'studio', profile: 'atlas' })
  $newChatWorkspaceTarget.set('/elsewhere')
  await settle()
  expect($draftChoices.get()['__new__:one']).toEqual(before)

  rotateFreshDraftKey('__new__:two')
  markFreshSessionServed($freshSessionRequest.get())
  await settle()
  expect($draftChoices.get()['__new__:one']).toEqual(before)
  expect(takeSessionDraft('__new__:one').text).toBe('Fix the header')
})

it('puts a draft’s project and model back as it is opened again', async () => {
  setCurrentModel('opus')
  markComposerSelectionManual()
  armPortalProjectNewChat({ connectionId: null, profile: 'default' }, 'site', [])
  stashSessionDraft(null, 'Fix the header', [])
  await settle()

  clearPendingPortalProjectNewChat()
  rotateFreshDraftKey('__new__:two')
  setCurrentModel('haiku')
  await settle()

  prepareDraft('__new__:one')
  rotateFreshDraftKey('__new__:one')
  await settle()
  expect([$currentModel.get(), getCurrentModelSource()]).toEqual(['opus', 'manual'])
  expect($pendingPortalProjectForNewChat.get()?.projectId).toBe('site')
})

it('forgets the choices with the draft, and gives both back', async () => {
  stashSessionDraft(null, 'Fix the header', [])
  await settle()
  const choices = $draftChoices.get()['__new__:one']
  rotateFreshDraftKey('__new__:two')
  const restore = discardDraft('__new__:one')
  await settle()
  expect([$heldDrafts.get(), $draftChoices.get()]).toEqual([{}, {}])

  restore()
  await settle()
  expect(takeSessionDraft('__new__:one').text).toBe('Fix the header')
  expect($draftChoices.get()['__new__:one']).toEqual(choices)
  expect($freshDraftKey.get()).toBe('__new__:two')
})
