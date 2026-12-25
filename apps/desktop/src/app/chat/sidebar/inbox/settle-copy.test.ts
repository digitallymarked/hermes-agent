import { expect, it } from 'vitest'

import { BUNDLED_LOCALES } from '@/i18n'

import { resolveInboxCopy } from './inbox-copy'
import { resolveSettleCopy } from './settle-copy'

/** How many characters in a row the two have in common, at most. */
function shared(a: string, b: string): number {
  const starts = [...a].flatMap((_, at) => [...a.slice(at)].map((_letter, length) => a.slice(at, at + length + 1)))

  return Math.max(0, ...starts.filter(part => b.includes(part)).map(part => part.length))
}

// Both stand in one list: the agent has ended its turn, or the user is done with the chat.
it.each(BUNDLED_LOCALES)('%s: the headings Finished and Settled are not forms of one word', locale => {
  const [finished, settled] = [resolveInboxCopy(locale).finished, resolveSettleCopy(locale).settled].map(heading =>
    heading.toLocaleLowerCase(locale)
  )

  expect(shared(finished, settled)).toBeLessThan(Math.min(finished.length, settled.length) / 2)
})
