/**
 * A gateway's own record of its chats, as far as settling goes: the rules of `Sidebar` in
 * persistence/authority/runtime.py, for tests of what a write really did.
 */
interface StoredChat {
  archived: boolean
  /** Counts its turns, and with them each time it was opened or set up anew. */
  generation: number
  pinned: boolean
  projectId: null | string
  revision: number
  /** Its newest message. */
  said: number
  settledAt: null | number
  /** Counts its settles and reopens; negative once it was used after the last of them. */
  settleRevision: number
}

interface SettleEdit {
  expected_generation?: number
  expected_revision?: number
  pinned?: boolean
  request_id?: string
  seen_message_id?: number
  seen_project?: { project_id?: string; state: string }
  settle_revision?: number
  settled?: boolean
}

export interface SettleWrite {
  connectionId?: null | string
  edit: SettleEdit
  id: string
}

const UNTOUCHED: StoredChat = {
  archived: false,
  generation: 0,
  pinned: false,
  projectId: null,
  revision: 0,
  said: 0,
  settledAt: null,
  settleRevision: 0
}

export function settleBackend(clock: () => number) {
  const chats = new Map<string, StoredChat>()
  const receipts = new Map<string | undefined, object>()
  const writes: SettleWrite[] = []

  const chat = (id: string): Readonly<StoredChat> => chats.get(id) ?? UNTOUCHED

  /** What another window, or a message (`said`), did to a chat since this window listed it. */
  const change = (id: string, to: Partial<StoredChat>) => {
    const before = chat(id)
    const count = Math.abs(before.settleRevision)
    const used = 'said' in to || (to.pinned === true && before.settledAt !== null)

    chats.set(id, {
      ...before,
      revision: before.revision + 1,
      settledAt: used ? null : before.settledAt,
      settleRevision: used ? -count : 'settledAt' in to ? count + 1 : before.settleRevision,
      ...to
    })
  }

  const conflict = (stored: StoredChat, edit: SettleEdit): string | undefined =>
    edit.expected_generation !== stored.generation
      ? 'stale_generation'
      : edit.expected_revision !== stored.revision
        ? 'revision_conflict'
        : undefined

  /** Whether the chat still is as the edit names it, where it names anything. A settle that names the last message does
   *  not mind the number's sign. */
  const stands = (stored: StoredChat, { seen_message_id: message, seen_project: place, ...edit }: SettleEdit) => {
    const { settle_revision: number = stored.settleRevision } = edit
    const names = [message, place, edit.settle_revision].some(named => named !== undefined)

    return (
      (number === stored.settleRevision || (message !== undefined && number === -stored.settleRevision)) &&
      (message ?? stored.said) >= stored.said &&
      (!place || stored.projectId === (place.state === 'auto' ? null : (place.project_id ?? ''))) &&
      !(names && stored.archived)
    )
  }

  return {
    change,
    chat,
    /** Every settle and reopen that arrived, in order. */
    writes,
    patch(id: string, edit: SettleEdit, connectionId?: null | string): object {
      const known = receipts.get(edit.request_id)

      // The same request again, its answer lost on the way: it is told what it did, and does nothing more.
      if (known) {
        return known
      }

      const stored = chat(id)
      const moves = edit.settled === (stored.settledAt === null) && stands(stored, edit)
      const pinned = edit.pinned ?? stored.pinned

      const refused =
        conflict(stored, edit) ??
        (moves && edit.settled
          ? (pinned && 'session_pinned') || (stored.archived && 'session_archived') || undefined
          : undefined)

      writes.push({ connectionId, edit, id })

      if (refused) {
        throw new Error(`409: {"detail":"${refused}"}`)
      }

      if (moves) {
        change(id, { settledAt: edit.settled ? clock() : null })
        // A pin that comes back with the reopen has no mark left to end.
        chats.set(id, { ...chat(id), pinned })
      }

      const receipt = {
        execution_generation: stored.generation,
        ok: true,
        settle_revision: chat(id).settleRevision,
        settled: chat(id).settledAt !== null,
        settled_at: chat(id).settledAt,
        settled_changed: moves,
        unpinned: moves && Boolean(edit.settled) && stored.pinned
      }
      receipts.set(edit.request_id, receipt)

      return receipt
    },
    snapshot: (id: string) => ({
      exists: true,
      project_id: chat(id).projectId,
      runtime_generation: chat(id).generation,
      runtime_revision: chat(id).revision,
      session_id: id
    })
  }
}
