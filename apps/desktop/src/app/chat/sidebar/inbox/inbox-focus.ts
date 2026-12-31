const CARD = '.portal-inbox .portal-session-item'
/** A closing menu and a list that is read again can each take the focus once more. */
const TRIES_MS = [0, 80, 300]

let presses = 0
let byKeyboard = false

if (typeof window !== 'undefined') {
  window.addEventListener(
    'pointerdown',
    () => {
      presses += 1
      byKeyboard = false
    },
    true
  )
  window.addEventListener(
    'keydown',
    () => {
      presses += 1
      byKeyboard = true
    },
    true
  )
}

const cards = () => [...document.querySelectorAll<HTMLElement>(CARD)]
const keyOf = (card: HTMLElement) => card.dataset.sessionKey
const sectionOf = (card: HTMLElement) => card.closest('.portal-inbox-dock, .portal-inbox-scroll')

function focus(element: HTMLElement | null | undefined): void {
  element?.focus({ focusVisible: byKeyboard, preventScroll: true } as FocusOptions)
}

/** Put the focus somewhere once it has been left with nowhere to be, unless the user has pressed something or
 *  another card has left since. */
function whenLost(find: () => HTMLElement | null | undefined): void {
  presses += 1
  const press = presses

  for (const wait of TRIES_MS) {
    window.setTimeout(() => {
      const active = document.activeElement

      if (press === presses && (!active || active === document.body)) {
        const found = find()
        focus(found)
        found?.scrollIntoView?.({ block: 'nearest' })
      }
    }, wait)
  }
}

const cardOf = (key: string | undefined) =>
  cards()
    .find(card => keyOf(card) === key)
    ?.querySelector<HTMLElement>('.portal-session-open')

const newChat = () => document.querySelector<HTMLElement>('.portal-inbox .portal-new-session-main')

/** Before these cards leave their places: the focus will go to the next card of the same section, else the one before
 *  it, else the nearest of another one, else New chat. */
export function focusPast(leaving: readonly string[]): void {
  const all = cards()
  const at = all.findIndex(card => leaving.includes(keyOf(card) ?? ''))

  if (at < 0) {
    return
  }

  const section = sectionOf(all[at])
  const stays = (card: HTMLElement) => !leaving.includes(keyOf(card) ?? '')
  const below = all.slice(at + 1).filter(stays)
  const above = all.slice(0, at).filter(stays).reverse()
  const here = (card: HTMLElement) => sectionOf(card) === section
  const next = below.find(here) ?? above.find(here) ?? below[0] ?? above[0]
  const key = next && keyOf(next)

  whenLost(() => cardOf(key) ?? newChat())
}

export const focusCard = (key: string): void => whenLost(() => cardOf(key))
