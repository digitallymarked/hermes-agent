import { expect, test } from 'vitest'

import { normalizeRemoteBaseUrl, type ProfileRouteOptions } from './connection-config'
import type { ResolvedConnectionDescriptor } from './connection-registry'
import type { DesktopRemoteRoute } from './desktop-remote-route'
import { backupSource, checkTransferBackend, sendProfileApiRequest, staysLocal } from './profile-api-redial'
import { TransferDestinationMismatch } from './transfer-destination'

const remote = (url: string) => ({ authMode: 'token', kind: 'remote', source: 'profile', url }) as DesktopRemoteRoute

test('a backup inherited through the primary is pinned to the primary’s route, not the profile’s own', () => {
  const primary = { route: remote('https://one.example') }
  // `work` has no entry of its own: profile routing sends its backup through the remote primary.
  const resolve = (profile: null | string) => (profile ? null : primary.route)
  const inherited = (): ProfileRouteOptions => ({ ownEntry: false, primaryProfile: 'default', primaryRemoteActive: true })
  const confirmed = backupSource('work', inherited, resolve)

  expect(confirmed).not.toBe('local')
  primary.route = remote('https://two.example')
  expect(backupSource('work', inherited, resolve)).not.toBe(confirmed)
  // A stored local entry keeps `work` on this computer's own backend.
  expect(backupSource('work', () => ({ ...inherited(), ownEntry: true }), resolve)).toBe('local')
})

test('each fetch is checked against the backend descriptor it actually uses', () => {
  const pin = backupSource('work', () => ({ primaryProfile: 'default', primaryRemoteActive: true }), () => remote('https://one.example'))
  const at = (baseUrl: string) => ({ baseUrl: normalizeRemoteBaseUrl(baseUrl), mode: 'remote', remoteKind: 'url' }) as ResolvedConnectionDescriptor

  expect(() => checkTransferBackend(pin, at('https://one.example'))).not.toThrow()
  expect(() => checkTransferBackend(pin, at('https://two.example'))).toThrow(TransferDestinationMismatch)
  expect(() => checkTransferBackend(pin, { mode: 'local' } as ResolvedConnectionDescriptor)).toThrow(TransferDestinationMismatch)
  expect(() => checkTransferBackend(undefined, at('https://two.example'))).not.toThrow()
})

test('a request held to this computer is not sent on once the window is on another machine', async () => {
  const here = { mode: 'local' } as ResolvedConnectionDescriptor
  const there = { baseUrl: 'https://one.example', mode: 'remote', remoteKind: 'url' } as ResolvedConnectionDescriptor
  const sentTo: ResolvedConnectionDescriptor[] = []

  // As the main process sends it, with `remotes` the profiles that have a remote of their own.
  const send = async (profile: string, primary: ResolvedConnectionDescriptor, remotes: string[] = []) => {
    const request = { expectedTransferSource: 'local', profile }

    if (!staysLocal(request, 'default', name => remotes.includes(name))) {
      return 'own remote'
    }

    const { response } = await sendProfileApiRequest({
      ensure: async () => primary as ResolvedConnectionDescriptor & { gatewayEndpoint?: unknown },
      fetch: async current => {
        checkTransferBackend(request.expectedTransferSource, current)
        sentTo.push(current)

        return 'sent'
      },
      forget: () => undefined,
      requestPath: '/api/sessions/a',
      routeProfile: profile,
      timeoutMs: 1
    })

    return response
  }

  expect(await send('default', here)).toBe('sent')
  expect(await send('work', here)).toBe('sent')
  expect(await send('work', here, ['work'])).toBe('own remote')
  await expect(send('default', there)).rejects.toThrow(TransferDestinationMismatch)
  await expect(send('default', there, ['default'])).rejects.toThrow(TransferDestinationMismatch)
  await expect(send('work', there)).rejects.toThrow(TransferDestinationMismatch)
  expect(sentTo).toEqual([here, here])
})

test('only a request held to this computer passes by the remotes', () => {
  expect(staysLocal(undefined, 'default', () => false)).toBe(false)
  expect(staysLocal({ profile: 'default' }, 'default', () => false)).toBe(false)
  expect(staysLocal({ expectedTransferSource: 'https://one.example' }, 'default', () => false)).toBe(false)
})
