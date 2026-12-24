export type DayGroup = 'today' | 'yesterday' | 'previous7Days' | 'older'

const GROUPS: readonly DayGroup[] = ['today', 'yesterday', 'previous7Days', 'older']
/** How many local midnights back each group reaches. */
const REACH = [0, 1, 7]

/** The group a time (epoch ms) falls in, by local calendar days: a day ends at local midnight however
 *  many hours it had. */
export function dayGroup(at: number, now: number): DayGroup {
  const today = new Date(now)
  // The Date constructor resolves a day offset in local time, so a daylight saving change moves no boundary.
  const reached = REACH.findIndex(
    days => at >= new Date(today.getFullYear(), today.getMonth(), today.getDate() - days).getTime()
  )

  return GROUPS[reached < 0 ? GROUPS.length - 1 : reached]
}

/** The heading each row carries, for rows ordered newest first: a group is named once, on its first row.
 *  A row out of order stays under the heading it sits below. */
export function dayHeadings(times: readonly number[], now: number): (DayGroup | undefined)[] {
  let reached = -1

  return times.map(at => {
    const group = GROUPS.indexOf(dayGroup(at, now))

    if (group <= reached) {
      return undefined
    }

    reached = group

    return GROUPS[group]
  })
}
