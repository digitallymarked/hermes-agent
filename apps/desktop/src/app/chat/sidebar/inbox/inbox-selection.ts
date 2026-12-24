/**
 * The chats picked in the Inbox to settle or reopen together. It is this window's own, in memory: a pick
 * is a step towards one action, not something to come back to.
 */
import { atom } from 'nanostores'

export interface InboxSelection {
  /** The chat a Shift-click's range starts from: the last one picked or let go. */
  anchor: null | string
  /** By `sessionRowKey`. */
  keys: ReadonlySet<string>
  /** Started from a row's menu: a plain click then picks instead of opening, for touch and the keyboard. */
  picking: boolean
}

const NONE: InboxSelection = { anchor: null, keys: new Set(), picking: false }

export const $inboxSelection = atom<InboxSelection>(NONE)

// The rows on screen in their order, which a range is taken from. The Inbox keeps it current.
let visible: readonly string[] = []

export function clearInboxSelection(): void {
  $inboxSelection.set(NONE)
}

/** Keep the picked chats to these, in place of the ones picked before. */
export function setInboxSelected(keys: Iterable<string>): void {
  const next = new Set(keys)
  const { anchor, picking } = $inboxSelection.get()
  const kept = anchor !== null && next.has(anchor) ? anchor : null

  $inboxSelection.set(next.size ? { anchor: kept, keys: next, picking } : NONE)
}

/** Tell the selection which chats the list shows. One that left the list is let go. */
export function setInboxSelectable(order: readonly string[]): void {
  visible = order
  const { keys } = $inboxSelection.get()
  const shown = new Set(order)

  if ([...keys].some(key => !shown.has(key))) {
    setInboxSelected([...keys].filter(key => shown.has(key)))
  }
}

function toggle(key: string, picking: boolean): void {
  const keys = new Set($inboxSelection.get().keys)

  if (!keys.delete(key)) {
    keys.add(key)
  }

  $inboxSelection.set(keys.size ? { anchor: key, keys, picking } : NONE)
}

function extendTo(key: string): void {
  const { anchor, keys, picking } = $inboxSelection.get()
  const from = visible.indexOf(anchor ?? key)
  const to = visible.indexOf(key)
  const range = from < 0 || to < 0 ? [key] : visible.slice(Math.min(from, to), Math.max(from, to) + 1)

  $inboxSelection.set({ anchor: anchor ?? key, keys: new Set([...keys, ...range]), picking })
}

/** The row menu's Select: pick this chat, and let plain clicks pick more. */
export function startInboxPicking(key: string): void {
  const { keys } = $inboxSelection.get()

  $inboxSelection.set({ anchor: key, keys: new Set([...keys, key]), picking: true })
}

/**
 * Whether a click on a chat was a pick, and so not the row's to act on. Cmd/Ctrl alone picks or lets go,
 * Shift alone takes the range from the anchor. Every other combination keeps the meaning it has on a
 * row (new window, archive), and a plain click opens the chat and lets the selection go.
 */
export function pickByClick(
  event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
  key: string
): boolean {
  const primary = event.metaKey || event.ctrlKey
  const plain = !primary && !event.shiftKey && !event.altKey
  const { picking } = $inboxSelection.get()

  if (event.shiftKey && !primary && !event.altKey) {
    extendTo(key)

    return true
  }

  if ((primary && !event.shiftKey && !event.altKey) || (plain && picking)) {
    toggle(key, picking)

    return true
  }

  if (plain) {
    clearInboxSelection()
  }

  return false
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
