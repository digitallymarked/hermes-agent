/**
 * The background processes of every chat, as `subagent.roster` tells them: what the Inbox lists under Running, the
 * servers it counts on a chat's row, and the jobs that ended without a turn to speak of them.
 *
 * A gateway that predates process kinds sends none of this. It then has no entry here, no control for it is shown, and
 * settling asks nothing of it.
 */
import type {
  ProcessEndResult,
  ProcessUpdateResult,
  RosterFinished,
  RosterProcess
} from '@hermes/shared'
import { atom, computed } from 'nanostores'

import { sessionOwnerKey } from '@/app/chat/sidebar/simplified-session-identity'
import { persistentAtom } from '@/lib/persisted'
import type { SessionInfo } from '@/types/hermes'

import { $gateway } from './gateway'
import { askForRosterRead } from './live-work-roster'
import { $lastReadAtBySessionId, $selectedStoredSessionId, lineageAliases, ownerLookupSessionRows } from './session'
import { ambientRequestFor } from './session-gone-latch'
import { isSessionOwnerRoute, requestForSessionProfile, type SessionOwnerScope } from './session-request-router'
import { markSessionUnreadFinished } from './session-unread'

const CALL_MS = 30_000
const NOTICE_MS = 10_000
const TOLD_CAP = 300

/** Whose gateway and profile a read answered for. */
export interface ProcessSource {
  connectionId: null | string
  owner: SessionOwnerScope
  profile: string
}

export interface RunningProcess extends RosterProcess {
  source: ProcessSource
}

export interface EndedProcess extends RosterFinished {
  source: ProcessSource
}

interface SourceRead {
  finished: EndedProcess[]
  processes: RunningProcess[]
  source: ProcessSource
}

const $reads = atom<Readonly<Record<string, SourceRead>>>({})

/** What became of a job, for its chat's row, until the user has opened the chat. */
interface JobNews {
  at: number
  failed: boolean
  /** `chatKey` of its chat, null once the user has seen it. */
  key: null | string
}

/** Events already acted on, so that a restart or another read does not raise them again. */
const $told = persistentAtom<Readonly<Record<string, JobNews>>>('hermes.inbox.jobNews.v1', {}, {
  decode: text => {
    const value = JSON.parse(text) as unknown

    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, JobNews>) : {}
  },
  encode: value => JSON.stringify(value)
})

export const connectionOf = (id: null | string | undefined): null | string => (id && id !== 'local' ? id : null)

const chatKey = (source: Pick<ProcessSource, 'connectionId' | 'profile'>, sessionId: string): string =>
  JSON.stringify([connectionOf(source.connectionId), source.profile || 'default', sessionId])

const rowKeys = (row: SessionInfo): string[] => {
  const [machine, profile] = JSON.parse(sessionOwnerKey(row)) as [string, string]

  return [...new Set([row.id, row._lineage_root_id, ...(row._lineage_ids ?? [])])].flatMap(id =>
    id ? [chatKey({ connectionId: machine, profile }, id)] : []
  )
}

// ── what a read brings ────────────────────────────────────────────────────────

/** Whether the user is looking at the chat now, or has since the job ended. */
function seen(sessionId: string, endedAt: number): boolean {
  const open = $selectedStoredSessionId.get()
  const looking = document.visibilityState === 'visible' && document.hasFocus()
  const aliases = lineageAliases(sessionId, ownerLookupSessionRows())

  return (
    (looking && open !== null && aliases.includes(open)) ||
    aliases.some(id => ($lastReadAtBySessionId.get()[id] ?? 0) >= endedAt * 1000)
  )
}

function takeNews(finished: readonly EndedProcess[]): void {
  const told = $told.get()
  const fresh = finished.filter(({ event_id, kind }) => kind === 'job' && !Object.hasOwn(told, event_id))

  if (fresh.length === 0) {
    return
  }

  const next: Record<string, JobNews> = { ...told }

  for (const { announce, ended_at, event_id, failed, session_id, source } of fresh) {
    const read = seen(session_id, ended_at)
    next[event_id] = { at: ended_at, failed, key: read ? null : chatKey(source, session_id) }

    if (announce && !read) {
      const route = isSessionOwnerRoute(source.owner) ? source.owner : null
      markSessionUnreadFinished(session_id, source.profile, route?.connectionId)
    }
  }

  const reported = new Set(Object.values($reads.get()).flatMap(read => read.finished.map(({ event_id }) => event_id)))
  const old = Object.keys(next).filter(id => !reported.has(id)).sort((a, b) => next[a].at - next[b].at)
  old.slice(0, Math.max(0, Object.keys(next).length - TOLD_CAP)).forEach(id => delete next[id])

  $told.set(next)
}

/** Take up one source's read; null when it could not be read, or has nothing to say of processes. */
export function setProcessRead(
  key: string,
  source: ProcessSource,
  result: { finished?: RosterFinished[]; processes?: RosterProcess[] } | null
): void {
  const { [key]: last, ...rest } = $reads.get()

  if (!result?.processes) {
    if (last) {
      $reads.set(rest)
    }

    return
  }

  const read = {
    finished: (result.finished ?? []).map(row => ({ ...row, source })),
    processes: result.processes.map(row => ({ ...row, source })),
    source
  }

  if (!last || JSON.stringify(last) !== JSON.stringify(read)) {
    $reads.set({ ...rest, [key]: read })
  }

  takeNews(read.finished)
}

/** The gateway stopped these: they leave the list now, not with the next read. */
export function dropProcesses(source: ProcessSource, ids: readonly string[]): void {
  const here = chatKey(source, '')

  if (ids.length > 0) {
    $reads.set(
      Object.fromEntries(
        Object.entries($reads.get()).map(([key, read]) => [
          key,
          chatKey(read.source, '') === here
            ? { ...read, processes: read.processes.filter(({ process_id }) => !ids.includes(process_id)) }
            : read
        ])
      )
    )
  }
}

/** The gateways and profiles that tell of processes, each once. */
export const processSources = (): ProcessSource[] => [
  ...new Map(Object.values($reads.get()).map(({ source }) => [chatKey(source, ''), source] as const)).values()
]

export const clearProcessReads = (): void => $reads.set({})

// The user opened a chat: what its jobs came to is no longer news.
$selectedStoredSessionId.listen(id => {
  const told = $told.get()

  if (!id || Object.values(told).every(({ key }) => key === null)) {
    return
  }

  const ids = new Set(lineageAliases(id, ownerLookupSessionRows()))

  const read = Object.entries(told).filter(
    ([, { key }]) => key !== null && ids.has((JSON.parse(key) as string[])[2])
  )

  if (read.length > 0) {
    $told.set({ ...told, ...Object.fromEntries(read.map(([event, news]) => [event, { ...news, key: null }])) })
  }
})

// ── what is shown ─────────────────────────────────────────────────────────────

const $dismissed = atom<ReadonlySet<string>>(new Set())

/** Everything running, the newest first; one that two reads name is listed once. */
export const $runningProcesses = computed($reads, reads => [
  ...new Map(
    Object.values(reads)
      .flatMap(({ processes }) => processes)
      .toSorted((a, b) => b.started_at - a.started_at)
      .map(process => [process.process_id, process] as const)
  ).values()
])

/** Servers that were to be kept and are gone, until the user takes the line away. */
export const $lostServers = computed([$reads, $told, $dismissed], (reads, told, dismissed) => [
  ...new Map(
    Object.values(reads)
      .flatMap(({ finished }) => finished)
      .filter(({ event_id, kind }) => kind === 'service' && !Object.hasOwn(told, event_id) && !dismissed.has(event_id))
      .map(row => [row.event_id, row] as const)
  ).values()
])

export function dismissLostServer({ ended_at, event_id }: EndedProcess): void {
  $dismissed.set(new Set([...$dismissed.get(), event_id]))
  $told.set({ ...$told.get(), [event_id]: { at: ended_at, failed: false, key: null } })
}

const $serverCounts = computed($runningProcesses, processes => {
  const counts = new Map<string, number>()

  for (const { kind, session_id, source } of processes) {
    if (kind === 'service' && session_id) {
      const key = chatKey(source, session_id)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }

  return counts
})

const $newsByChat = computed($told, told => {
  const news = new Map<string, { at: number; failed: boolean }>()

  for (const { at, failed, key } of Object.values(told)) {
    if (key !== null) {
      const known = news.get(key)
      news.set(key, { at: Math.max(at, known?.at ?? 0), failed: failed || Boolean(known?.failed) })
    }
  }

  return news
})

/** How many servers a chat has up, and what its ended jobs came to if the user has not seen it. */
export const $chatProcesses = computed([$serverCounts, $newsByChat], (servers, news) => (row: SessionInfo) => {
  const keys = servers.size + news.size > 0 ? rowKeys(row) : []

  return {
    news: keys.map(key => news.get(key)).find(Boolean) ?? null,
    servers: keys.reduce((sum, key) => sum + (servers.get(key) ?? 0), 0)
  }
})

export const processChatKey = (process: Pick<RunningProcess, 'session_id' | 'source'>): null | string =>
  process.session_id ? chatKey(process.source, process.session_id) : null

export const sessionChatKeys = rowKeys

// ── what is asked ─────────────────────────────────────────────────────────────

export async function askProcesses<T>({ owner }: ProcessSource, method: string, params: Record<string, unknown>): Promise<T> {
  const gateway = $gateway.get()

  if (!gateway) {
    throw new Error('offline')
  }

  return requestForSessionProfile<T>(owner, ambientRequestFor(gateway), method, params, CALL_MS)
}

/** Whether it was changed; the next read shows it. */
export async function updateProcess(
  { process_id, session_id, source }: RunningProcess,
  change: { keep_running?: boolean; kind?: 'job' | 'service' }
): Promise<boolean> {
  try {
    await askProcesses<ProcessUpdateResult>(source, 'process.update', { process_id, session_id, ...change })

    return true
  } catch {
    return false
  } finally {
    askForRosterRead()
  }
}

export async function endProcess({ process_id, session_id, source }: RunningProcess): Promise<boolean> {
  try {
    return (await askProcesses<ProcessEndResult>(source, 'process.end', { process_id, session_id })).stopped
  } catch {
    return false
  } finally {
    askForRosterRead()
  }
}

// ── what is said ──────────────────────────────────────────────────────────────

export interface RunningNotice {
  message: string
  trouble: boolean
}

/** The one line over the Running list: what the last settle or stop came to. Trouble stays until the next. */
export const $runningNotice = atom<null | RunningNotice>(null)

let noticeTimer: ReturnType<typeof setTimeout> | undefined

export function sayRunning(notice: null | RunningNotice): void {
  clearTimeout(noticeTimer)
  $runningNotice.set(notice)

  if (notice && !notice.trouble) {
    noticeTimer = setTimeout(() => $runningNotice.set(null), NOTICE_MS)
  }
}
