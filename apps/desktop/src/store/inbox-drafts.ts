import { atom, onMount } from 'nanostores'

import { readKey, writeKey } from '@/lib/storage'

import {
  $composerAttachments,
  $freshDraftKey,
  $heldDrafts,
  clearSessionDraft,
  type HeldDrafts,
  isFreshDraftScope,
  requestComposerDraftSync,
  stashSessionDraft,
  takeSessionDraft
} from './composer'
import { $freshSessionServed } from './draft-url-sync'
import { resolveFreshDraftCwd } from './fresh-draft-cwd'
import { $newChatShown } from './launch-restore'
import { $pendingPortalProjectForNewChat, armPortalProjectNewChat } from './portal-projects'
import {
  $activeGatewayProfile,
  $freshSessionRequest,
  $newChatConnectionId,
  $newChatProfile,
  $newChatRoute,
  normalizeProfileKey,
  resolveNewChatOwnerRoute
} from './profile'
import {
  $activeSessionId,
  $currentCwd,
  $currentModel,
  $currentModelSource,
  $currentProvider,
  $newChatWorkspaceTarget,
  $selectedStoredSessionId,
  $sessions,
  getComposerModelSelection,
  getComposerSelectionScope,
  markComposerSelectionManual,
  setCurrentModel,
  setCurrentProvider
} from './session'

export const DRAFT_CHOICES_STORAGE_KEY = 'hermes.inbox.draft-choices.v1'

/** What the user had chosen for a new chat that is not sent yet: its text is the composer's to keep. */
export interface DraftChoices {
  /** When it was begun, by which drafts are listed. */
  at: number
  connectionId: null | string
  /** '' for a chat in no folder. */
  cwd: string
  /** A model picked by hand, with whose pick it was. */
  model?: { model: string; provider: string; scope: null | string }
  profile: string
  project?: { backend?: boolean; id: string }
  targetProfile?: string
}

type Choices = Readonly<Record<string, DraftChoices>>

function readChoices(): Choices {
  try {
    const stored: unknown = JSON.parse(readKey(DRAFT_CHOICES_STORAGE_KEY) ?? '{}')

    if (!stored || typeof stored !== 'object') {
      return {}
    }

    return Object.fromEntries(
      Object.entries(stored as Record<string, DraftChoices>).filter(
        ([key, value]) => isFreshDraftScope(key) && typeof value?.profile === 'string' && typeof value.cwd === 'string'
      )
    )
  } catch {
    return {}
  }
}

export const $draftChoices = atom<Choices>(readChoices())

onMount($draftChoices, () => {
  const read = () => $draftChoices.set(readChoices())

  const onStorage = (event: StorageEvent) => {
    if (event.key === DRAFT_CHOICES_STORAGE_KEY || event.key === null) {
      read()
    }
  }

  read()
  window.addEventListener('storage', onStorage)

  return () => window.removeEventListener('storage', onStorage)
})

function writeChoices(change: (choices: Record<string, DraftChoices>) => void): void {
  const before = JSON.stringify(readChoices())
  const next = { ...readChoices() }
  change(next)
  const text = JSON.stringify(next)

  if (text !== before) {
    writeKey(DRAFT_CHOICES_STORAGE_KEY, text)
    $draftChoices.set(next)
  }
}

/** Whether the main chat is a new one, with nothing sent. */
export const showsNewChat = (): boolean =>
  $newChatShown.get() && !$selectedStoredSessionId.get() && !$activeSessionId.get()

function choicesNow(at: number): DraftChoices {
  const route = resolveNewChatOwnerRoute()
  const pending = $pendingPortalProjectForNewChat.get()
  const picked = getComposerModelSelection()

  return {
    at,
    connectionId: route?.connectionId ?? $newChatConnectionId.get() ?? null,
    cwd: resolveFreshDraftCwd(),
    ...(picked.source === 'manual' && picked.model
      ? { model: { model: picked.model, provider: picked.provider, scope: getComposerSelectionScope() } }
      : {}),
    profile: normalizeProfileKey(route?.profile || $newChatProfile.get() || $activeGatewayProfile.get()),
    ...(pending
      ? {
          project: { id: pending.projectId, ...(pending.backend === undefined ? {} : { backend: pending.backend }) }
        }
      : {}),
    ...(route?.targetProfile ? { targetProfile: route.targetProfile } : {})
  }
}

/** The draft just opened again, until its model is back: its agent's own picks are read once that agent answers. */
let reopened: null | { key: string; model: NonNullable<DraftChoices['model']> } = null

function restoreModel(key: string): boolean {
  if (reopened?.key !== key) {
    reopened = null

    return true
  }

  const { model, provider, scope } = reopened.model

  if (scope !== getComposerSelectionScope()) {
    return false
  }

  reopened = null
  setCurrentModel(model)
  setCurrentProvider(provider)
  markComposerSelectionManual()

  return true
}

function note(held: HeldDrafts): void {
  const key = $freshDraftKey.get()
  // Between the click on New chat and the new chat, the choices are already the next one's.
  const settled = $freshSessionServed.get() >= $freshSessionRequest.get()
  const shown = settled && showsNewChat() && restoreModel(key)

  writeChoices(choices => {
    for (const known of Object.keys(choices)) {
      if (!held[known] && known !== key) {
        delete choices[known]
      }
    }

    if (shown && held[key]) {
      choices[key] = choicesNow(choices[key]?.at ?? Date.now())
    }
  })
}

/** Keep what is chosen for the new chat on screen, for when it is opened again. */
export function keepDraftChoices(): () => void {
  let timer: number | undefined

  // A new chat is set up over several stores in a row: it is read once they are all done.
  const later = () => {
    window.clearTimeout(timer)
    timer = window.setTimeout(() => note($heldDrafts.get()), 0)
  }

  const stops = [
    $activeGatewayProfile,
    $activeSessionId,
    $currentCwd,
    $currentModel,
    $currentModelSource,
    $currentProvider,
    $freshDraftKey,
    $freshSessionServed,
    $heldDrafts,
    $newChatProfile,
    $newChatRoute,
    $newChatShown,
    $newChatWorkspaceTarget,
    $pendingPortalProjectForNewChat,
    $selectedStoredSessionId
  ].map(store => store.listen(later))

  later()

  return () => {
    window.clearTimeout(timer)
    stops.forEach(stop => stop())
  }
}

/** Get ready to open a draft: its project takes the chat, and its model comes back with its agent. */
export function prepareDraft(key: string): void {
  const choices = $draftChoices.get()[key]
  reopened = choices?.model ? { key, model: choices.model } : null

  if (choices?.project) {
    armPortalProjectNewChat(
      { connectionId: choices.connectionId, profile: choices.targetProfile ?? choices.profile },
      choices.project.id,
      $sessions.get().map(({ id }) => id),
      $selectedStoredSessionId.get(),
      { backend: choices.project.backend }
    )
  }
}

/** Throw a draft away, also from the composer that shows it. Answers with the way to bring it back. */
export function discardDraft(key: string, target = 'main'): () => void {
  const isShown = () =>
    target !== 'main' || $selectedStoredSessionId.get() === key || ($freshDraftKey.get() === key && showsNewChat())

  const shown = isShown()

  const repaint = () => {
    if (isShown()) {
      requestComposerDraftSync('reload', target)
    }
  }

  if (shown) {
    requestComposerDraftSync('flush', target)
  }

  const { attachments, text } = takeSessionDraft(key)
  const files = shown && target === 'main' && attachments.length === 0 ? $composerAttachments.get() : attachments
  const choices = $draftChoices.get()[key]
  clearSessionDraft(key)
  repaint()

  return () => {
    const now = takeSessionDraft(key)

    // What was written there since is not to be lost for it.
    if (now.text.trim() || now.attachments.length > 0) {
      return
    }

    stashSessionDraft(key, text, files)

    if (choices) {
      writeChoices(all => {
        all[key] = choices
      })
    }

    repaint()
  }
}
