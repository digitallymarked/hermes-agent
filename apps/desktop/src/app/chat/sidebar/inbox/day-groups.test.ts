import { afterEach, beforeEach, expect, it } from 'vitest'

import { dayGroup, dayHeadings } from './day-groups'

const zone = process.env.TZ

// A zone with daylight saving, so a day is not always 24 hours long.
beforeEach(() => {
  process.env.TZ = 'America/New_York'
})

afterEach(() => {
  if (zone === undefined) {
    delete process.env.TZ
  } else {
    process.env.TZ = zone
  }
})

const at = (year: number, month: number, day: number, hour = 0, minute = 0) =>
  new Date(year, month - 1, day, hour, minute).getTime()

it('names a time by the local calendar day it falls on, not by how many hours ago it was', () => {
  const now = at(2026, 6, 10, 0, 5)

  expect(dayGroup(at(2026, 6, 10, 0, 1), now)).toBe('today')
  // Ten minutes ago, yet on the other side of midnight.
  expect(dayGroup(at(2026, 6, 9, 23, 55), now)).toBe('yesterday')
  expect(dayGroup(at(2026, 6, 9, 0, 0), now)).toBe('yesterday')
  expect(dayGroup(at(2026, 6, 8, 23, 59), now)).toBe('previous7Days')
  expect(dayGroup(at(2026, 6, 3, 0, 0), now)).toBe('previous7Days')
  expect(dayGroup(at(2026, 6, 2, 23, 59), now)).toBe('older')
})

it('keeps the day boundary at local midnight across a daylight saving change', () => {
  // Clocks go back on 1 November 2026: that day is 25 hours long.
  expect(at(2026, 11, 2) - at(2026, 11, 1)).toBe(25 * 3_600_000)
  expect(dayGroup(at(2026, 11, 1, 0, 10), at(2026, 11, 1, 23, 50))).toBe('today')
  // Clocks go forward on 8 March 2026: 00:30 that day is under 24 hours before the next midnight.
  expect(dayGroup(at(2026, 3, 8, 0, 30), at(2026, 3, 9, 0, 10))).toBe('yesterday')
})

it('files a time ahead of this clock under today', () => {
  expect(dayGroup(at(2026, 6, 11, 9), at(2026, 6, 10, 9))).toBe('today')
})

it('heads each day once, where it begins, and never an empty one', () => {
  const now = at(2026, 6, 10, 12)
  const times = [at(2026, 6, 10, 9), at(2026, 6, 10, 8), at(2026, 6, 1), at(2026, 5, 1)]

  expect(dayHeadings(times, now)).toEqual(['today', undefined, 'older', undefined])
  expect(dayHeadings([], now)).toEqual([])
})

it('does not head a day twice when a row sits out of order', () => {
  const now = at(2026, 6, 10, 12)

  expect(dayHeadings([at(2026, 6, 9, 9), at(2026, 6, 10, 9), at(2026, 6, 9, 8)], now)).toEqual([
    'yesterday',
    undefined,
    undefined
  ])
})
