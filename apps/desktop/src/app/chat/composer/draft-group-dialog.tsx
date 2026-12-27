import { useStore } from '@nanostores/react'
import { type SyntheticEvent, useRef } from 'react'

import { unattached } from '@/app/chat/draft-agent'
import { readFileDataUrlForAttach } from '@/app/session/hooks/use-prompt-actions/utils'
import { dataUrlToFile } from '@/lib/preview-annotate/pack'
import { CreateGroupChatDialog } from '@/plugins/hermes-bots/create-dialog'
import { $lastRoster } from '@/plugins/hermes-bots/data'
import { openGroupChat } from '@/plugins/hermes-bots/group-chat-view'
import { handOverToGroup } from '@/plugins/hermes-bots/group-panes'
import {
  type ComposerAttachment,
  freshDraftScope,
  requestComposerDraftSync,
  stashSessionDraft,
  takeSessionDraft
} from '@/store/composer'

import { requestComposerFocus } from './focus'
import { useComposerScope } from './scope'

/** What a group's box has a place for. A folder, a link or a terminal's lines stay with the new chat. */
const AS_FILES = new Set<ComposerAttachment['kind']>(['audio', 'file', 'image', 'video'])

async function asFile(attachment: ComposerAttachment): Promise<File | null> {
  const { kind, label, path } = unattached(attachment)
  const data = path && AS_FILES.has(kind) ? await readFileDataUrlForAttach(path).catch(() => null) : null

  return data ? dataUrlToFile(data, label) : null
}

const isSame = (a: ComposerAttachment, b: ComposerAttachment) => a.id === b.id && a.occurrenceId === b.occurrenceId

/** What is written in an unsent chat's box goes to that of the group. It leaves here only once it is there. */
function handOver(group: string, chat: null | string, target: string): void {
  const scope = chat ?? freshDraftScope()

  const read = () => {
    requestComposerDraftSync('flush', target)

    return takeSessionDraft(scope)
  }

  const leave = (text: string, attachments: ComposerAttachment[]) => {
    stashSessionDraft(scope, text, attachments)
    requestComposerDraftSync('reload', target)
  }

  handOverToGroup(group, {
    giveFiles: async upload => {
      const files = new Map<File, ComposerAttachment>()

      for (const attachment of read().attachments) {
        const file = await asFile(attachment)

        if (file) {
          files.set(file, attachment)
        }
      }

      const taken = files.size > 0 ? ((await upload([...files.keys()])) ?? []) : []

      if (taken.length > 0) {
        const { attachments, text } = read()

        leave(
          text,
          attachments.filter(attachment => !taken.some(file => isSame(files.get(file)!, attachment)))
        )
      }
    },
    giveText: () => {
      const { attachments, text } = read()

      leave('', attachments)

      return text
    }
  })
}

const stop = (event: SyntheticEvent) => event.stopPropagation()

/** The app's own New group chat, from the message box of an unsent chat. Given up, it leaves that as it was. */
export function DraftGroupDialog({ chat, onClose }: { chat: null | string; onClose: () => void }) {
  const roster = useStore($lastRoster)
  const { target } = useComposerScope()
  const made = useRef(false)

  const close = () => {
    onClose()
    // It is gone by then, and has given the focus to nothing. A group that was made takes it.
    requestAnimationFrame(() => {
      if (!made.current) {
        requestComposerFocus(target)
      }
    })
  }

  return (
    // React has the dialog in this box, and what happens in it: Enter in its name field would send the message here.
    <div
      className="contents"
      onDragEnter={stop}
      onDragLeave={stop}
      onDragOver={stop}
      onDrop={stop}
      onKeyDown={stop}
      onPointerDown={stop}
      onSubmit={stop}
    >
      <CreateGroupChatDialog
        onClose={close}
        onCreated={(group, origin) => {
          made.current = true
          handOver(group, chat, target)
          openGroupChat(group, origin)
        }}
        open
        roster={roster}
      />
    </div>
  )
}
