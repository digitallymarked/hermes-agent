/**
 * A gateway's own record of its chats, as far as settling goes: the rules of `Sidebar` in
 * persistence/authority/runtime.py, for tests of what a write really did.
 */
interface StoredChat {
  archived: boolean
  /** How many turns it has run. */
  generation: number
  pinned: boolean
  revision: number
  settledAt: null | number
  settledWith: null | string
}

interface SettleEdit {
  expected_generation?: number
  expected_revision?: number
  expected_settled_at?: number
  request_id?: string
  settled?: boolean
  settled_with?: string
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
  revision: 0,
  settledAt: null,
  settledWith: null
}

export function settleBackend(clock: () => number) {
  const chats = new Map<string, StoredChat>()
  const receipts = new Map<string | undefined, object>()
  const writes: SettleWrite[] = []

  const chat = (id: string): Readonly<StoredChat> => chats.get(id) ?? UNTOUCHED

  /** What another window, or a turn, did to a chat since this window listed it. */
  const change = (id: string, to: Partial<StoredChat>) =>
    void chats.set(id, { ...chat(id), revision: chat(id).revision + 1, ...to })

  const refusal = (stored: StoredChat, edit: SettleEdit): string | undefined => {
    if (edit.expected_generation !== stored.generation || edit.expected_revision !== stored.revision) {
      return edit.expected_generation === stored.generation ? 'revision_conflict' : 'stale_generation'
    }

    if (!edit.settled || stored.settledAt !== null) {
      return undefined
    }

    return stored.pinned ? 'session_pinned' : stored.archived ? 'session_archived' : undefined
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
      const refused = refusal(stored, edit)
      writes.push({ connectionId, edit, id })

      if (refused) {
        throw new Error(`409: {"detail":"${refused}"}`)
      }

      const reopens = !edit.settled && (edit.expected_settled_at ?? stored.settledAt) === stored.settledAt
      const changed = edit.settled ? stored.settledAt === null : reopens && stored.settledAt !== null

      if (changed) {
        change(id, {
          settledAt: edit.settled ? clock() : null,
          settledWith: (edit.settled && edit.settled_with) || null
        })
      }

      const receipt = {
        execution_generation: stored.generation,
        ok: true,
        settled: chat(id).settledAt !== null,
        settled_at: chat(id).settledAt,
        settled_changed: changed
      }
      receipts.set(edit.request_id, receipt)

      return receipt
    },
    snapshot: (id: string) => ({
      exists: true,
      runtime_generation: chat(id).generation,
      runtime_revision: chat(id).revision,
      session_id: id
    })
  }
}
