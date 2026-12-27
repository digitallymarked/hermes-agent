// What was written in a new chat's message box goes along to the group chat that is made from there: the room's own box
// takes it, and nothing is sent.
import { useStore } from '@nanostores/react'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { atom } from 'nanostores'
import type { ComponentProps } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const request = vi.hoisted(() => vi.fn())
vi.mock('@hermes/plugin-sdk', async () => {
  const { pluginSdkMock, createGroupGateway } = await import('./group-test-utils')
  const gateway = createGroupGateway()
  const { en } = await import('@/i18n/en')
  const { CANONICAL_GROUP_LOCALES } = await import('./canonical-group-locales')
  const { captureGroupRequests } = await import('./canonical-group-contract-test-utils')

  return { ...await pluginSdkMock(gateway.host), atom, useValue: useStore,
    useI18n: () => ({ t: en }),
    usePluginI18n: () => (key: string) => CANONICAL_GROUP_LOCALES.en[key.replace('canonical.', '') as keyof typeof CANONICAL_GROUP_LOCALES.en] ?? key,
    Button: (p: ComponentProps<'button'>) => <button {...p} />,
    host: { ...gateway.host, requestProfile: captureGroupRequests(request).request } }
})
import { canonicalGroupKey } from './canonical-group-registry'
import { CanonicalGroupWorkspace } from './canonical-group-workspace'
import { dropGroupMainTab, handOverToGroup } from './group-panes'

const originalDesktop = window.hermesDesktop
const HIKE = 'Map a two-day hike.'
const ROUTE = new File(['hi'], 'route.gpx', { type: 'text/plain' })
const PHOTO = new File(['me'], 'peak.png', { type: 'image/png' })
let rooms = 0

beforeEach(() => { Object.defineProperty(window, 'hermesDesktop', { configurable: true, writable: true, value: undefined }) })
afterEach(() => { cleanup(); request.mockReset(); localStorage.clear(); window.hermesDesktop = originalDesktop })

/** A group just made, with a hike and two files written for it. */
function made({ methods, refuses }: { methods?: string[]; refuses?: string } = {}) {
  const binding = { connectionId: 'remote', profile: 'team', roomId: `made-${++rooms}` }
  const key = canonicalGroupKey(binding, binding.roomId)
  const taken: string[] = []

  request.mockImplementation(async (_route, method, params) => {
    if (method === 'groups.state') {return { room: { name: 'Hikers' }, driver_status: {} }}

    if (method === 'groups.log') {return { events: [] }}

    if (method === 'groups.capabilities') {return methods ? { methods } : {}}

    if (method === 'groups.attachment.upload') {
      if (params.name === refuses) {throw new Error('too large')}

      return { attachment_id: params.name, kind: params.kind, name: params.name, mime: params.mime, size: 2 }
    }

    return {}
  })
  handOverToGroup(key, {
    files: Promise.resolve([ROUTE, PHOTO]),
    onTaken: one => taken.push(typeof one === 'string' ? one : one.name),
    text: HIKE
  })

  return { binding, key, taken }
}

/** Has the gateway answer that method only as it is told to. */
function holdUp(method: string) {
  const answer = request.getMockImplementation()!
  let go: () => void = () => undefined

  request.mockImplementation(async (...call) => {
    if (call[1] === method) {await new Promise<void>(resolve => { go = resolve })}

    return answer(...call)
  })

  return () => go()
}

const box = () => screen.getByRole('textbox') as HTMLTextAreaElement
const asked = (method: string) => request.mock.calls.filter(call => call[1] === method).length

it('has the words and the files in its message box, unsent', async () => {
  const { binding, taken } = made()

  render(<CanonicalGroupWorkspace binding={binding} />)

  await waitFor(() => expect(box().value).toBe(HIKE))
  expect(await screen.findByText('route.gpx')).toBeTruthy()
  expect(await screen.findByText('peak.png')).toBeTruthy()
  expect(taken).toEqual([HIKE, 'route.gpx', 'peak.png'])
  expect(asked('groups.send')).toBe(0)
})

it('has them all the same when its gateway is late to say that it takes files', async () => {
  const { binding, taken } = made()
  const say = holdUp('groups.capabilities')

  render(<CanonicalGroupWorkspace binding={binding} />)
  await screen.findByText('Hikers')
  await waitFor(() => expect(box().disabled).toBe(false))
  say()

  await waitFor(() => expect(taken).toEqual([HIKE, 'route.gpx', 'peak.png']))
  expect(box().value).toBe(HIKE)
})

it('leaves the files where they were when its gateway takes none', async () => {
  const { binding, taken } = made({ methods: ['groups.send', 'groups.log', 'groups.state'] })

  render(<CanonicalGroupWorkspace binding={binding} />)

  await waitFor(() => expect(box().value).toBe(HIKE))
  expect(asked('groups.attachment.upload')).toBe(0)
  expect(taken).toEqual([HIKE])
})

it('says which files it has when one is refused, so that the other is not lost', async () => {
  const { binding, taken } = made({ refuses: 'peak.png' })

  render(<CanonicalGroupWorkspace binding={binding} />)

  expect((await screen.findByRole('alert')).textContent).toContain('too large')
  expect(taken).toEqual([HIKE, 'route.gpx'])
})

it('has no file that arrives after it was closed', async () => {
  const { binding, taken } = made()
  const arrive = holdUp('groups.attachment.upload')
  const { unmount } = render(<CanonicalGroupWorkspace binding={binding} />)

  await waitFor(() => expect(asked('groups.attachment.upload')).toBe(1))
  unmount()
  arrive()
  await waitFor(() => expect(asked('groups.attachment.upload')).toBe(2))

  expect(taken).toEqual([HIKE])
})

it('takes nothing any more once it was closed', async () => {
  const { binding, key, taken } = made()

  dropGroupMainTab(key)
  render(<CanonicalGroupWorkspace binding={binding} />)

  await screen.findByText('Hikers')
  await waitFor(() => expect(box().disabled).toBe(false))
  await waitFor(() => expect(asked('groups.capabilities')).toBe(1))
  expect(box().value).toBe('')
  expect(taken).toEqual([])
})
