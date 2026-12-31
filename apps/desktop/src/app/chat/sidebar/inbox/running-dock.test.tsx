import type { RosterFinished, RosterProcess } from '@hermes/shared'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { RootTooltipProvider } from '@/components/ui/tooltip'
import { $gateway } from '@/store/gateway'
import { $runningShelfOpen } from '@/store/inbox-view'
import { $chatProcesses, clearProcessReads, sayRunning, setProcessRead } from '@/store/running-processes'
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

import { arrangeInbox } from './inbox-model'
import { inboxRunningCopy } from './running-copy'
import { RunningDock } from './running-dock'
import { settleServers } from './settle-servers'

const request = vi.fn()
const openChat = vi.fn()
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

const mount = (rows = $sessions.get()) =>
  render(
    <RootTooltipProvider>
      <RunningDock onOpenChat={openChat} rows={rows} />
    </RootTooltipProvider>
  )

beforeEach(() => {
  stubMenuDomApis()
  stubResizeObserver()
  $gateway.set({ request } as never)
  $sessions.set([chat('menu'), chat('photos')])
  $runningShelfOpen.set(false)
})

afterEach(() => {
  cleanup()
  request.mockReset()
  openChat.mockReset()
  act(() => {
    clearProcessReads()
    sayRunning(null)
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
  mount()
  expect(screen.queryByRole('region')).toBeNull()

  await settleSessions([mark(chat('menu'))], true)
  await act(() => settleServers([chat('menu')], copy))
  expect(request).not.toHaveBeenCalled()
  expect(screen.queryByRole('status')).toBeNull()
})

it('is folded to a count, and lists each process with its chat, kind, age, memory and address', () => {
  read([
    process('site', { address: 'http://localhost:4000/', keep_running: true }),
    process('old', { kind: 'unknown', session_id: null, session_title: '' })
  ])
  mount()
  const header = screen.getByRole('button', { name: 'Running 2' })
  expect(header.getAttribute('aria-expanded')).toBe('false')
  expect(header.textContent).toContain('2')
  expect(screen.queryByText('run site')).toBeNull()

  fireEvent.click(header)
  expect(screen.getByText('localhost:4000')).toBeTruthy()
  expect(screen.getByText('Kept running · 2m · 50 MB')).toBeTruthy()
  expect(screen.getByText('Unknown kind · 2m · 50 MB')).toBeTruthy()
  expect(screen.getByText('Chat deleted')).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: 'menu' }))
  expect(openChat).toHaveBeenCalledWith('menu', expect.objectContaining({ id: 'menu' }))
})

it('names a process by its command, without the folders before it', () => {
  $runningShelfOpen.set(true)
  read([process('a', { command: 'cd "/Users/me/My site" && npm run dev' }), process('b', { command: '/opt/bin/node /srv/app.js' })])
  mount()
  expect(screen.getByText('npm run dev')).toBeTruthy()
  expect(screen.getByText('node /srv/app.js')).toBeTruthy()
})

it('titles a process by its label, else its address, else its command, and links a web address alone', () => {
  $runningShelfOpen.set(true)
  read([
    process('a', { address: 'http://localhost:4000/', label: 'Shop preview' }),
    process('b', { address: 'https://tunnel.example' }),
    process('c', { address: 'localhost:5432', label: 'Database' }),
    process('d')
  ])
  const { container } = mount()
  const titles = [...container.querySelectorAll('.portal-running-name')].map(node => node.textContent)
  expect(new Set(titles)).toEqual(new Set(['Shop preview', 'tunnel.example', 'Database', 'run d']))
  expect(screen.getByRole('button', { name: 'localhost:4000' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'tunnel.example' })).toBeTruthy()
  expect(screen.getByText('localhost:5432').tagName).toBe('SPAN')
  expect(screen.getByRole('button', { name: 'Stop: Shop preview' })).toBeTruthy()
})

it('names the helper of a launched run, and opens a run that is no chat where it belongs', () => {
  $runningShelfOpen.set(true)
  read([process('a', { helper: 'coach' })])
  act(() =>
    setProcessRead('there', { ...source, profile: 'coach' }, {
      finished: [],
      processes: [process('b', { session_id: 'run', session_title: 'Build the page' })]
    })
  )
  mount()
  expect(screen.getAllByText('Server · by coach · 2m · 50 MB')).toHaveLength(2)
  expect($chatProcesses.get()(chat('menu')).servers).toBe(1)
  fireEvent.click(screen.getByRole('button', { name: 'Build the page' }))
  expect(openChat).toHaveBeenCalledWith('run', expect.objectContaining({ connection_id: 'local', profile: 'coach' }))
})

it('labels a settled chat\u2019s server that its project shares', () => {
  $runningShelfOpen.set(true)
  read([process('site', { project_id: 'p', project_name: 'Bakery' })])
  mount([{ ...chat('menu'), settled_at: 5 }])
  expect(screen.getByText('Shared in Bakery · 2m · 50 MB')).toBeTruthy()
})

it('stops, keeps and reclassifies a process through its own chat', async () => {
  $runningShelfOpen.set(true)
  read([process('site'), process('old', { kind: 'unknown' })])
  mount()
  request.mockResolvedValue({ error: null, process_id: 'site', stopped: true })
  fireEvent.click(screen.getByRole('button', { name: 'Stop: run site' }))
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
  expect(request.mock.calls[0].slice(0, 2)).toEqual(['process.end', { process_id: 'site', session_id: 'menu' }])

  const menu = async (name: string, item: string) => {
    fireEvent.pointerDown(screen.getByRole('button', { name: `Process actions: ${name}` }), { button: 0, ctrlKey: false })
    fireEvent.click(await screen.findByRole('menuitem', { name: item }))
  }

  await menu('run site', 'Keep running')
  await menu('run old', 'This is a server')
  await waitFor(() => expect(request).toHaveBeenCalledTimes(3))
  expect(request.mock.calls.slice(1).map(call => call[1])).toEqual([
    { keep_running: true, process_id: 'site', session_id: 'menu' },
    { kind: 'service', process_id: 'old', session_id: 'menu' }
  ])
})

it('says so when a stop fails', async () => {
  $runningShelfOpen.set(true)
  read([process('site')])
  mount()
  request.mockRejectedValue(new Error('gone'))
  fireEvent.click(screen.getByRole('button', { name: 'Stop: run site' }))
  expect((await screen.findByRole('status')).textContent).toBe('1 could not be stopped and may still be running.')
})

it('tells the gateway every settle on record, and says what stopped', async () => {
  read([process('site')])
  mount()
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
  expect(screen.getByRole('status').textContent).toBe('Stopped 1 server. Server kept: 2 other chats in Bakery are open.')
  expect($chatProcesses.get()(chat('menu')).servers).toBe(0)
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
  mount()
  await settleSessions([mark(chat('menu'))], true)
  request.mockRejectedValue(new Error('offline'))
  await act(() => settleServers([chat('menu')], copy))
  expect(screen.getByRole('status').textContent).toBe('The gateway did not answer. Servers may still be running.')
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

it('counts servers alone on a chat\u2019s row', () => {
  read([process('a'), process('b'), process('c', { kind: 'job' }), process('d', { kind: 'unknown' })])
  expect($chatProcesses.get()(chat('menu')).servers).toBe(2)
  expect($chatProcesses.get()(chat('photos')).servers).toBe(0)
})

it('says that a kept server is gone, until that is dismissed', () => {
  $runningShelfOpen.set(true)
  read([], [ended('kept-1', { announce: false, command: 'npm run dev', kind: 'service', reason: 'gateway_stopped' })])
  mount()
  expect(screen.getByText('Ended when Hermes restarted')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss: npm run dev' }))
  expect(screen.queryByRole('region')).toBeNull()
})

it('files a chat among the others by when its job ended', () => {
  const rows = [chat('new', { last_active: 900 }), chat('mid', { last_active: 500 }), chat('job', { last_active: 100 })]
  const { chats } = arrangeInbox(rows, () => 'unread', row => (row.id === 'job' ? 700 : 0))
  expect(chats.map(({ id }) => id)).toEqual(['new', 'job', 'mid'])
})
