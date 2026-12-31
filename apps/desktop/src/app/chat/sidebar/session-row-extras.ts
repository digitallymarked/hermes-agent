import { createContext, type MouseEvent, type ReactNode, useContext, useLayoutEffect, useRef } from 'react'

import type { SessionInfo } from '@/hermes'

import type { SessionMenuLead } from './session-actions-menu'

/** What a surface adds to the stored chats' rows it lists. Without a provider a row is as it always was. */
export interface SessionRowExtras {
  /** Draws the row as a card: its own mark and line stand for the row's mark, meta and menu button. */
  card?: {
    line: ReactNode
    mark: ReactNode
    /** What the line says, for the row's spoken name. */
    spoken: readonly string[]
  }
  /** What leads the row's menu. */
  menu?: SessionMenuLead
  /** Answers whether the click was taken, and so is not the row's to act on. */
  onClick: (event: MouseEvent<HTMLElement>) => boolean
  /** Whether the row is picked, while rows can be. */
  picked?: boolean
}

export const SessionRowExtrasContext = createContext<((row: SessionInfo, now: number) => SessionRowExtras) | null>(null)

const NONE: SessionRowExtras = { onClick: () => false }

export function useSessionRowExtras(row: SessionInfo, now: number) {
  const extras = useContext(SessionRowExtrasContext)?.(row, now) ?? NONE

  return {
    ...extras,
    attrs: { 'data-card': extras.card ? '' : undefined, 'data-picked': extras.picked ? '' : undefined }
  }
}

type RowKeys = () => readonly string[]

const keysOfList = new WeakMap<Element, RowKeys>()

/** Lets the surface that provides the extras ask a list for its rows; the ref goes on the list's element. */
export function useListedKeys(keys: RowKeys) {
  const asked = useContext(SessionRowExtrasContext) !== null
  const list = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    if (asked && list.current) {
      keysOfList.set(list.current, keys)
    }
  })

  return list
}

/** The `sessionRowKey`s of the rows that the lists in `surface` show, from top to bottom: also of the ones too far from
 *  view to be mounted, but not of branches folded away. */
export const listedKeys = (surface: string): string[] =>
  [...document.querySelectorAll(`${surface} .portal-session-list`)].flatMap(list => keysOfList.get(list)?.() ?? [])
