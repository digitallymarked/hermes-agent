/**
 * The chats picked in the Inbox to settle or reopen together. It is this window's own, in memory: a pick
 * is a step towards one action, not something to come back to.
 */
import { atom } from 'nanostores'

import type { SessionDotState } from '@/store/session-dot-state'
import type { SessionInfo } from '@/types/hermes'

/** Whether a chat can be settled or reopened at all, be it by its own row, by the shortcut or picked with others.
 *  `ambiguous`: two owners list one under its id, so no action can name it. `settles`: its gateway can. `state`: by its
 *  dot, a draft was never sent, and no gateway has it yet, whatever row it has here. */
export const canSettle = (
  row: Pick<SessionInfo, 'archived' | 'provisional'>,
  { ambiguous, settles, state }: { ambiguous: boolean; settles: boolean; state?: SessionDotState }
): boolean => settles && !ambiguous && state !== 'draft' && !row.archived && !row.provisional

/** What a chat is picked for: an open one to settle, a settled one to reopen. */
export type PickKind = 'open' | 'settled'

interface PickableChat {
  /** `canSettle` */
  able: boolean
  /** It runs or waits on the user, or may. */
  live: boolean
  pinned: boolean
  settled: boolean
}

/** Null for a chat that the action would leave where it is, so that the count is always what it does. A pin
 *  means keep in view: only the chat's own row settles it. */
export function pickKind({ able, live, pinned, settled }: PickableChat): null | PickKind {
  if (!able) {
    return null
  }

  if (settled) {
    return 'settled'
  }

  return pinned || live ? null : 'open'
}

/** A chat as the list shows it, by `sessionRowKey`. */
export interface ListedChat {
  key: string
  kind: null | PickKind
}

export interface InboxSelection {
  /** The chat a Shift-click's range starts from: the last one picked or let go. */
  anchor: null | string
  /** Another one each time picking starts over, for an action on one selection to leave the next alone. */
  id: number
  /** By `sessionRowKey`. */
  keys: ReadonlySet<string>
  /** What the picked chats are, which decides the one action there is for them. Never both. */
  kind: null | PickKind
  /** Started from a row's menu: a plain click then picks instead of opening, for touch and the keyboard. */
  picking: boolean
}

const NONE: InboxSelection = { anchor: null, id: 0, keys: new Set(), kind: null, picking: false }

export const $inboxSelection = atom<InboxSelection>(NONE)

let starts = 0

// The rows on screen in their order, which a range is taken from. The Inbox keeps it current.
let listed: readonly ListedChat[] = []

export function clearInboxSelection(): void {
  $inboxSelection.set(NONE)
}

/** Keep the picked chats to these, in place of the ones picked before. */
export function setInboxSelected(keys: Iterable<string>): void {
  const next = new Set(keys)
  const selection = $inboxSelection.get()
  const { anchor } = selection
  const kept = anchor !== null && next.has(anchor) ? anchor : null

  $inboxSelection.set(next.size ? { ...selection, anchor: kept, keys: next } : NONE)
}

const rowsOnScreen = () => [...document.querySelectorAll<HTMLElement>('.portal-inbox [data-session-key]')]

/** The button of a listed chat, in whichever section its row is now. */
export const rowButton = (key: string): HTMLElement | null | undefined =>
  rowsOnScreen()
    .find(row => row.dataset.sessionKey === key)
    ?.querySelector<HTMLElement>('.portal-session-open')

/** The chats that have a row, as the screen has them. */
export const keysOnScreen = (): string[] => rowsOnScreen().flatMap(row => row.dataset.sessionKey ?? [])

/** Takes the focus on from the place that a chat had in `order`: to the next one that is still there, else to the one
 *  before it, else to the list. The chats in `gone` were settled or reopened, and it does not go after them. */
export function focusNear(order: readonly string[], from: string, gone: ReadonlySet<string> = new Set()): void {
  const at = Math.max(0, order.indexOf(from))
  const near = [...order.slice(at), ...order.slice(0, at).reverse()]
  const next = near.find(key => !gone.has(key) && rowButton(key))
  const list = document.querySelector<HTMLElement>('.portal-inbox-scroll')

  ;((next && rowButton(next)) || list)?.focus()
}

/** Tell the selection which chats the list shows. One that left the list, or can no longer be picked for
 *  what the others are, is let go. */
export function setInboxSelectable(rows: readonly ListedChat[]): void {
  listed = rows
  const { keys, kind } = $inboxSelection.get()
  const stay = new Set(rows.flatMap(row => (row.kind === kind && keys.has(row.key) ? [row.key] : [])))

  if (stay.size < keys.size) {
    setInboxSelected(stay)
  }
}

/** What a pick of this kind adds to: on the other side the picks before it go, and it starts over there. */
function picksOf(kind: PickKind): InboxSelection {
  const selection = $inboxSelection.get()

  return selection.kind === kind ? selection : { ...NONE, id: ++starts, kind, picking: selection.picking }
}

function toggle({ key, kind }: ListedChat): void {
  if (!kind) {
    return
  }

  const selection = picksOf(kind)
  const keys = new Set(selection.keys)

  if (!keys.delete(key)) {
    keys.add(key)
  }

  $inboxSelection.set(keys.size ? { ...selection, anchor: key, keys } : NONE)
}

/** The range may end on a chat that cannot be picked; it takes the ones of the selection's own kind. */
function extendTo({ key, kind }: ListedChat): void {
  const selection = kind ? picksOf(kind) : $inboxSelection.get()

  if (!selection.kind) {
    return
  }

  const anchor = selection.anchor ?? key
  const from = listed.findIndex(row => row.key === anchor)
  const to = listed.findIndex(row => row.key === key)
  const range = from < 0 || to < 0 ? [{ key, kind }] : listed.slice(Math.min(from, to), Math.max(from, to) + 1)
  const added = range.filter(row => row.kind === selection.kind).map(row => row.key)

  $inboxSelection.set({ ...selection, anchor, keys: new Set([...selection.keys, ...added]) })
}

/** The row menu's Select: pick this chat, and let plain clicks pick more. */
export function startInboxPicking({ key, kind }: { key: string; kind: PickKind }): void {
  const selection = picksOf(kind)

  $inboxSelection.set({ ...selection, anchor: key, keys: new Set([...selection.keys, key]), picking: true })
}

/**
 * Whether a click on a chat was a pick, and so not the row's to act on. Cmd/Ctrl alone picks or lets go,
 * Shift alone takes the range from the anchor, and so they do nothing on a chat that cannot be picked now.
 * Every other combination keeps the meaning it has on a row (new window, archive), as all of them do where
 * no chat could ever be picked (`picks`). A plain click opens the chat and lets the selection go.
 */
export function pickByClick(
  event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
  { picks, ...chat }: ListedChat & { picks: boolean }
): boolean {
  const primary = event.metaKey || event.ctrlKey
  const plain = !primary && !event.shiftKey && !event.altKey

  if (plain && !(picks && $inboxSelection.get().picking)) {
    clearInboxSelection()

    return false
  }

  if (!picks || event.altKey || (primary && event.shiftKey)) {
    return false
  }

  if (event.shiftKey) {
    extendTo(chat)
  } else {
    toggle(chat)
  }

  return true
}

/** `settle` settles or reopens the picked chats, else the focused row's; `undoSettle` takes the last settle back. */
export type InboxShortcut = 'settle' | 'undoSettle'

/** Answers whether it had something to act on. */
type ShortcutRunner = (shortcut: InboxShortcut) => boolean

let runner: null | ShortcutRunner = null

/** The mounted Inbox takes its shortcuts while it is on screen; returns the release. */
export function claimInboxShortcuts(next: ShortcutRunner): () => void {
  runner = next

  return () => {
    if (runner === next) {
      runner = null
    }
  }
}

/** False with no Inbox on screen or nothing for it to act on, so the chord is left to whatever else has it. */
export function runInboxShortcut(shortcut: InboxShortcut): boolean {
  return runner?.(shortcut) ?? false
}
