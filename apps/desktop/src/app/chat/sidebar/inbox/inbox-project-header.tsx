import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { Tip } from '@/components/ui/tooltip'
import type { SessionInfo } from '@/hermes'

import { drawableProjectIcon } from '../projects/project-appearance'

import { useInboxCopy } from './inbox-copy'
import { type ProjectMenuOptions, useProjectMenu } from './inbox-project-menu'
import type { useShownProjects } from './use-inbox-projects'

interface InboxProjectHeaderProps extends Pick<ProjectMenuOptions, 'listRef' | 'sidebar'> {
  /** The project's chats on screen. */
  loaded: readonly SessionInfo[]
  onClear: () => void
  shown: NonNullable<ReturnType<typeof useShownProjects>>
  /** With no chat here, there may be some that could not be read: that is no 0. */
  unsure: boolean
  /** No chat of the project is here until its first page is in, and so no count of them either. */
  waiting: boolean
}

/** Says which project the list is narrowed to, and carries that project's own actions. */
export function InboxProjectHeader(props: InboxProjectHeaderProps) {
  const { listRef, loaded, onClear, shown, sidebar, unsure, waiting } = props
  const copy = useInboxCopy()
  const { dialogs, menu, nameField, stripRef } = useProjectMenu({ copies: shown.copies, listRef, sidebar })
  const [{ project }] = shown.copies
  const count = Math.max(shown.total, loaded.filter(row => !row.provisional).length)
  // It says how many there are, not how many of them are here.
  const counted = !waiting && !shown.partial && (count > 0 || !unsure)

  return (
    <section
      aria-label={project.name}
      className="portal-inbox-project-header"
      data-slot="inbox-project-header"
      ref={stripRef}
    >
      <Codicon
        aria-hidden
        className="portal-project-icon"
        name={drawableProjectIcon(project.icon) ?? 'folder'}
        size="0.875rem"
        style={project.color ? { color: project.color } : undefined}
      />
      {nameField || (
        <>
          <span className="portal-project-name">{project.name}</span>
          {counted && <span className="portal-project-count">{count}</span>}
          <div className="portal-inbox-project-actions">
            {menu}
            <Tip label={copy.allChats}>
              <Button
                aria-label={copy.allChats}
                className="portal-project-action-btn"
                onClick={onClear}
                size="icon-xs"
                variant="ghost"
              >
                <Codicon aria-hidden name="close" size="0.875rem" />
              </Button>
            </Tip>
          </div>
        </>
      )}
      {dialogs}
    </section>
  )
}
