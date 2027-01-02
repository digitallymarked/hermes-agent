import type { RosterFinished, RosterProcess } from '@hermes/shared'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { $gateway } from '@/store/gateway'
import { $notifications, clearNotifications } from '@/store/notifications'
import { $chatProcesses, clearProcessReads, setProcessRead } from '@/store/running-processes'
import {
  $lastReadAtBySessionId,
  $selectedStoredSessionId,
  $sessions,
  $unreadFinishedSessionIds,
  setSelectedStoredSessionId
} from '@/store/session'
import { SETTLED_STORAGE_KEY, settleSessions, UNPINNED_STORAGE_KEY } from '@/store/session-settled'
import { stubResizeObserver } from '@/test/jsdom'
import { makeSessionInfo } from '@/test/session-info'

import { arrangeInbox } from './inbox-model'
import { processLines, ProcessMark, spokenProcesses } from './process-mark'
import { inboxRunningCopy } from './running-copy'
import { $serversSaid, settleServers } from './settle-servers'

const request = vi.fn()
const source = { connectionId: null, owner: undefined, profile: 'default' }
const copy = inboxRunningCopy('en')

const process = (process_id: string, extra: Partial<RosterProcess> = {}): RosterProcess => ({
  address: null,
  command: `run ${process_id}`,
  from_subagent: false,
  keep_running: false,
  kind: 'service',
  memory_bytes: 50 * 1024 * 1024,
  process_id,
  project_id: null,
  project_name: '',
  session_id: 'menu',
  session_title: 'Menu',
  started_at: Date.now() / 1000 - 120,
  ...extra
})

const ended = (event_id: string, extra: Partial<RosterFinished> = {}): RosterFinished => ({
  announce: true,
  command: 'build',
  ended_at: 500,
  event_id,
  exit_code: 0,
  failed: false,
  kind: 'job',
  process_id: event_id,
  reason: 'exited',
  session_id: 'menu',
  ...extra
})

const chat = (id: string, extra = {}) =>
  makeSessionInfo({ id, last_active: 100, message_count: 2, profile: 'default', title: id, ...extra })

const read = (processes: RosterProcess[], finished: RosterFinished[] = []) =>
  act(() => setProcessRead('here', source, { finished, processes }))

const mark = (row: ReturnType<typeof chat>) => ({ ...row, settle_revision: 0, settled_at: null })

const lines = (row = chat('menu')) => processLines($chatProcesses.get()(row).running, Boolean(row.settled_at), copy)
const trouble = () => $notifications.get().map(({ action, message }) => [message, action?.label])

beforeEach(() => {
  stubResizeObserver()
  $gateway.set({ request } as never)
  $sessions.set([chat('menu'), chat('photos')])
})

afterEach(() => {
  cleanup()
  request.mockReset()
  act(() => {
    clearProcessReads()
    $serversSaid.set('')
    clearNotifications()
    $selectedStoredSessionId.set(null)
    $lastReadAtBySessionId.set({})
    $unreadFinishedSessionIds.set([])
    $sessions.set([])
    $gateway.set(null)
  })
  localStorage.removeItem(SETTLED_STORAGE_KEY)
  localStorage.removeItem(UNPINNED_STORAGE_KEY)
  window.dispatchEvent(new StorageEvent('storage', { key: SETTLED_STORAGE_KEY }))
})

it('shows nothing of a gateway that does not tell of processes, and asks nothing of it on a settle', async () => {
  act(() => setProcessRead('here', source, {}))
  expect(lines()).toEqual([])

  await settleSessions([mark(chat('menu'))], true)
  await act(() => settleServers([chat('menu')], copy))
  expect(request).not.toHaveBeenCalled()
  expect($serversSaid.get()).toBe('')
})

it('counts every background process of a chat once, whatever its kind, and no other chat\u2019s', () => {
  const mine = [
    process('a', { address: 'http://localhost:4000/', keep_running: true, label: 'Shop preview' }),
    process('b', { address: 'https://tunnel.example', helper: 'coach' }),
    process('c', { command: 'cd "/Users/me/My site" && npm run dev', from_subagent: true, kind: 'unknown' }),
    process('d', { command: '/opt/bin/node /srv/app.js', kind: 'job' })
  ]

  read([...mine, process('f', { session_id: 'photos' })])
  // Another read of the same gateway names one of them too.
  act(() => setProcessRead('again', source, { finished: [], processes: [mine[0]] }))

  expect(new Set(lines())).toEqual(
    new Set([
      'Shop preview · localhost:4000 · Server',
      'tunnel.example · Server · by coach',
      'npm run dev · Unknown kind',
      'node /srv/app.js · Job'
    ])
  )
  expect(lines()).toHaveLength(4)
  expect(lines(chat('photos'))).toEqual(['run f · Server'])
  expect(lines(chat('other'))).toEqual([])
})

it('shows the count, also of one, says what it counts, and is not there at none', () => {
  const { rerender } = render(<ProcessMark copy={copy} lines={['run a · Server']} />)
  const mark = screen.getByRole('img', { name: '1 background process: run a · Server' })
  expect(mark.textContent).toBe('1')

  rerender(<ProcessMark copy={copy} lines={['run a · Server', 'run b · Job']} />)
  expect(screen.getByRole('img', { name: '2 background processes: run a · Server; run b · Job' }).textContent).toBe('2')

  rerender(<ProcessMark copy={copy} lines={[]} />)
  expect(screen.queryByRole('img')).toBeNull()
  expect(spokenProcesses([], copy)).toEqual([])
})

it('leaves a click on the count to the card under it', () => {
  const open = vi.fn()
  render(
    <div className="portal-session-item">
      <button className="portal-session-open" onClick={event => open(event.metaKey)} />
      <ProcessMark copy={copy} lines={['run a · Server']} />
    </div>
  )
  fireEvent.click(screen.getByRole('img'), { metaKey: true })
  expect(open).toHaveBeenCalledWith(true)
})

it('says of a settled chat\u2019s server that its project shares it', () => {
  read([process('site', { project_id: 'p', project_name: 'Bakery' })])
  expect(lines(chat('menu', { settled_at: 5 }))).toEqual(['run site · Shared in Bakery'])
  expect(lines()).toEqual(['run site · Server'])
})

it('says so when a server could not be stopped, with a way to try again', async () => {
  read([process('site')])
  await settleSessions([mark(chat('menu'))], true)
  request.mockResolvedValue({ failed: [{ error: '', kind: 'service', process_id: 'site', session_id: 'menu' }], kept: [], stopped: [] })
  await settleServers([chat('menu')], copy)
  expect(trouble()).toEqual([['1 could not be stopped and may still be running.', 'Retry']])

  request.mockResolvedValue({ failed: [], kept: [], stopped: [{ kind: 'service', process_id: 'site', session_id: 'menu' }] })
  $notifications.get()[0].action?.onClick()
  await waitFor(() => expect(trouble()).toEqual([]))
  expect(lines()).toEqual([])
})

it('tells the gateway every settle on record, and says what stopped', async () => {
  read([process('site')])
  await settleSessions([mark(chat('photos', { last_active: 90 })), mark(chat('menu'))], true)
  request.mockResolvedValue({
    failed: [],
    kept: [{ kind: 'service', open_chats: 2, process_id: 'b', project_name: 'Bakery', reason: 'project', session_id: 'menu' }],
    stopped: [{ kind: 'service', process_id: 'site', session_id: 'menu' }]
  })
  await act(() => settleServers([chat('menu')], copy))

  const [method, params] = request.mock.calls[0]
  expect(method).toBe('process.settle')
  expect(params.session_ids).toEqual(['menu'])
  expect(params.settled).toHaveLength(2)
  expect(params.settled).toContainEqual({ last_active: 90, message_count: 2, profile: 'default', session_ids: ['photos'] })
  expect($serversSaid.get()).toBe('Stopped 1 server. Server kept: 2 other chats in Bakery are open.')
  expect(trouble()).toEqual([])
  expect(lines()).toEqual([])
})

it('says of a settled chat that its pin, which the gateway still holds, counts no more', async () => {
  read([process('site')])
  await settleSessions([mark(chat('menu', { pinned: true })), mark(chat('photos'))], true)
  request.mockResolvedValue({ failed: [], kept: [], stopped: [] })
  await settleServers([chat('menu')], copy)

  const { settled } = request.mock.calls[0][1]
  expect(settled.map((chat: { session_ids: string[]; unpinned?: boolean }) => [chat.session_ids[0], chat.unpinned])).toEqual([
    ['menu', true],
    ['photos', undefined]
  ])
})

it('asks nothing for a chat that was reopened before it could', async () => {
  read([process('site')])
  await settleSessions([mark(chat('menu'))], true)
  await settleSessions([mark(chat('menu'))], false)
  await settleServers([chat('menu')], copy)
  expect(request).not.toHaveBeenCalled()
})

it('leaves the settle standing and says that servers may still run when the gateway does not answer', async () => {
  read([process('site')])
  await settleSessions([mark(chat('menu'))], true)
  request.mockRejectedValue(new Error('offline'))
  await act(() => settleServers([chat('menu')], copy))
  expect(trouble()).toEqual([['The gateway did not answer. Servers may still be running.', 'Retry']])
  expect(localStorage.getItem(SETTLED_STORAGE_KEY)).toContain('menu')
})

it('marks the chat of a job that ended in silence finished once, and its failure until it is opened', () => {
  const failed = ended('failed-1', { exit_code: 3, failed: true })
  read([], [failed])
  expect($unreadFinishedSessionIds.get()).toEqual(['menu'])
  expect($chatProcesses.get()(chat('menu')).news).toEqual({ at: 500, failed: true })

  act(() => setSelectedStoredSessionId('menu'))
  expect($chatProcesses.get()(chat('menu')).news).toBeNull()
  act(() => $selectedStoredSessionId.set(null))

  // The same event from the next gateway, or after a reconnect.
  act(clearProcessReads)
  read([], [failed])
  expect($unreadFinishedSessionIds.get()).toEqual([])
  expect($chatProcesses.get()(chat('menu')).news).toBeNull()
})

it('leaves it to the turn to mark the chat, where one speaks of the job', () => {
  read([], [ended('spoken-1', { announce: false, failed: true })])
  expect($unreadFinishedSessionIds.get()).toEqual([])
  expect($chatProcesses.get()(chat('menu')).news?.failed).toBe(true)
})

it('files a chat among the others by when its job ended', () => {
  const rows = [chat('new', { last_active: 900 }), chat('mid', { last_active: 500 }), chat('job', { last_active: 100 })]
  const { chats } = arrangeInbox(rows, () => 'unread', row => (row.id === 'job' ? 700 : 0))
  expect(chats.map(({ id }) => id)).toEqual(['new', 'job', 'mid'])
})
