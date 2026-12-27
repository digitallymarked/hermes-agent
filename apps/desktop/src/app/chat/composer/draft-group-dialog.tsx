import { useStore } from '@nanostores/react'
import { type SyntheticEvent, useRef } from 'react'

import { unattached } from '@/app/chat/draft-agent'
import { readFileDataUrlForAttach } from '@/app/session/hooks/use-prompt-actions/utils'
import { dataUrlToFile } from '@/lib/preview-annotate/pack'
import { CreateGroupChatDialog } from '@/plugins/hermes-bots/create-dialog'
import { $lastRoster } from '@/plugins/hermes-bots/data'
import { openGroupChat } from '@/plugins/hermes-bots/group-chat-view'
import { handOverToGroup, type WrittenForGroup } from '@/plugins/hermes-bots/group-panes'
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

/** What is in an unsent chat's box now, for that of a group. As the group's has it, it leaves this one, unless it was
 *  changed here meanwhile. */
function writtenIn(chat: null | string, target: string): WrittenForGroup {
  const scope = chat ?? freshDraftScope()

  const read = () => {
    requestComposerDraftSync('flush', target)

    return takeSessionDraft(scope)
  }

  const written = read()
  const files = new Map<File, ComposerAttachment>()

  const readFiles = async () => {
    for (const attachment of written.attachments) {
      const file = await asFile(attachment)

      if (file) {
        files.set(file, attachment)
      }
    }

    return [...files.keys()]
  }

  return {
    files: readFiles(),
    onTaken: taken => {
      const { attachments, text } = read()
      const was = typeof taken === 'string' ? undefined : files.get(taken)

      stashSessionDraft(
        scope,
        text === taken ? '' : text,
        attachments.filter(({ id, occurrenceId }) => id !== was?.id || occurrenceId !== was.occurrenceId)
      )
      requestComposerDraftSync('reload', target)
    },
    text: written.text
  }
}

const stop = (event: SyntheticEvent) => event.stopPropagation()

/** The app's own New group chat, from the message box of an unsent chat. Given up, it leaves that as it was. */
export function DraftGroupDialog({ chat, onClose }: { chat: null | string; onClose: () => void }) {
  const roster = useStore($lastRoster)
  const { target } = useComposerScope()
  const written = useRef<WrittenForGroup | null>(null)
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
        onCreate={() => {
          written.current = writtenIn(chat, target)
        }}
        onCreated={(group, origin) => {
          made.current = true

          if (written.current) {
            handOverToGroup(group, written.current)
          }

          openGroupChat(group, origin)
        }}
        open
        roster={roster}
      />
    </div>
  )
}
