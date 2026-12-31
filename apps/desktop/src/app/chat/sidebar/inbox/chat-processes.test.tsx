import type { RosterFinished, RosterProcess } from '@hermes/shared'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { ActionsMenu } from '@/components/ui/actions-menu'
import { RootTooltipProvider } from '@/components/ui/tooltip'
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
import { stubMenuDomApis, stubResizeObserver } from '@/test/jsdom'
import { makeSessionInfo } from '@/test/session-info'

import { ProcessItems, serverLines, ServerMark } from './chat-processes'
import { arrangeInbox } from './inbox-model'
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

const lines = (row = chat('menu')) => serverLines($chatProcesses.get()(row), Boolean(row.settled_at), copy)

/** The chat's menu, open, and in it the submenu of one process. */
async function openMenu(name?: string, row = chat('menu')) {
  cleanup()
  render(
    <RootTooltipProvider>
      <ActionsMenu items={kit => <ProcessItems kit={kit} processes={$chatProcesses.get()(row)} row={row} />}>
        <button>Chat</button>
      </ActionsMenu>
    </RootTooltipProvider>
  )
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Chat' }), { button: 0, ctrlKey: false })

  if (name) {
    fireEvent.click(await screen.findByRole('menuitem', { name }))
  }
}

const choose = async (item: string, role = 'menuitem') => fireEvent.click(await screen.findByRole(role, { name: item }))
const trouble = () => $notifications.get().map(({ action, message }) => [message, action?.label])

beforeEach(() => {
  stubMenuDomApis()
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

it('says what a chat has up, a line each, and leaves its jobs to Working', () => {
  read([
    process('a', { address: 'http://localhost:4000/', keep_running: true, label: 'Shop preview' }),
    process('b', { address: 'https://tunnel.example', helper: 'coach' }),
    process('c', { command: 'cd "/Users/me/My site" && npm run dev', kind: 'unknown' }),
    process('d', { command: '/opt/bin/node /srv/app.js' }),
    process('e', { kind: 'job' }),
    process('f', { session_id: 'photos' })
  ])
  expect(new Set(lines())).toEqual(
    new Set([
      'Shop preview · localhost:4000 · Kept running',
      'tunnel.example · Server · by coach',
      'npm run dev · Unknown kind',
      'node /srv/app.js · Server'
    ])
  )
  expect(lines(chat('photos'))).toEqual(['run f · Server'])
  expect(lines(chat('other'))).toEqual([])
})

it('shows them behind one icon, with a name for a screen reader', () => {
  render(<ServerMark lines={['Shop preview · Server', 'run b · Server']} trouble={false} />)
  expect(screen.getByRole('img', { name: 'Shop preview · Server; run b · Server' })).toBeTruthy()
})

it('says of a settled chat\u2019s server that its project shares it', () => {
  read([process('site', { project_id: 'p', project_name: 'Bakery' })])
  expect(lines(chat('menu', { settled_at: 5 }))).toEqual(['run site · Shared in Bakery'])
  expect(lines()).toEqual(['run site · Server'])
})

it('keeps, stops and reclassifies each process from the chat\u2019s menu, through its own chat', async () => {
  read([process('site', { address: 'http://localhost:4000/', label: 'Shop' }), process('old', { kind: 'unknown' }), process('kept', { keep_running: true })])
  request.mockResolvedValue({ error: null, process_id: 'site', stopped: true })

  await openMenu('Shop')
  expect(await screen.findByText('Server · 2m · 50 MB')).toBeTruthy()
  expect(screen.getByRole('menuitem', { name: /Open address/ })).toBeTruthy()
  expect(screen.getByRole('menuitemcheckbox', { name: 'Keep running' }).getAttribute('aria-checked')).toBe('false')
  await choose('Keep running', 'menuitemcheckbox')
  await openMenu('Shop')
  await choose('Stop')
  await openMenu('run old')
  expect(screen.queryByRole('menuitemcheckbox')).toBeNull()
  await choose('This is a server')
  await openMenu('run kept')
  expect((await screen.findByRole('menuitemcheckbox')).getAttribute('aria-checked')).toBe('true')

  await waitFor(() => expect(request).toHaveBeenCalledTimes(3))
  expect(request.mock.calls.map(call => call.slice(0, 2))).toEqual([
    ['process.update', { keep_running: true, process_id: 'site', session_id: 'menu' }],
    ['process.end', { process_id: 'site', session_id: 'menu' }],
    ['process.update', { kind: 'service', process_id: 'old', session_id: 'menu' }]
  ])
})

it('settles a server anew when its settled chat no longer keeps it, and leaves an open chat\u2019s alone', async () => {
  read([process('site', { keep_running: true })])
  await settleSessions([mark(chat('menu'))], true)
  request.mockResolvedValue({ failed: [], kept: [], stopped: [{ kind: 'service', process_id: 'site', session_id: 'menu' }] })
  await openMenu('run site')
  await choose('Keep running', 'menuitemcheckbox')
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
  expect(request.mock.calls[0][0]).toBe('process.update')

  await openMenu('run site', chat('menu', { settled_at: 5 }))
  await choose('Keep running', 'menuitemcheckbox')
  await waitFor(() => expect(request.mock.calls.map(([method]) => method)).toEqual(['process.update', 'process.update', 'process.settle']))
  await waitFor(() => expect(lines()).toEqual([]))
})

it('says so when a stop fails, with a way to try again', async () => {
  read([process('site')])
  request.mockRejectedValue(new Error('gone'))
  await openMenu('run site')
  await choose('Stop')
  await waitFor(() => expect(trouble()).toEqual([['run site: 1 could not be stopped and may still be running.', 'Retry']]))
  $notifications.get()[0].action?.onClick()
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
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

it('says that a kept server is gone, until that is dismissed', async () => {
  read([], [ended('kept-1', { announce: false, command: 'npm run dev', kind: 'service', reason: 'gateway_stopped' })])
  expect(lines()).toEqual(['npm run dev · Ended when Hermes restarted'])
  await openMenu()
  fireEvent.click(await screen.findByRole('menuitem', { name: /Dismiss: npm run dev/ }))
  expect(lines()).toEqual([])
})

it('files a chat among the others by when its job ended', () => {
  const rows = [chat('new', { last_active: 900 }), chat('mid', { last_active: 500 }), chat('job', { last_active: 100 })]
  const { chats } = arrangeInbox(rows, () => 'unread', row => (row.id === 'job' ? 700 : 0))
  expect(chats.map(({ id }) => id)).toEqual(['new', 'job', 'mid'])
})
