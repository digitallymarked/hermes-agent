import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import {
  applyClientEnvironment,
  assertClientRequest,
  clientFolders,
  confirmFirstConnection,
  guardElectron,
  mayOpenExternally
} from './attach-only'

const root = mkdtempSync(path.join(os.tmpdir(), 'attach-only-'))
const gatewayHome = path.join(root, 'gateway')
mkdirSync(path.join(gatewayHome, 'profiles', 'atlas'), { recursive: true })
const folders = clientFolders({ HERMES_INBOX_GATEWAY_HOME: gatewayHome, HERMES_INBOX_ROOT: path.join(root, 'client') })

describe('the client folders', () => {
  it('are never the gateway\'s, nor missing', () => {
    expect(() => clientFolders({})).toThrow('its own app')
    expect(() => clientFolders({ HERMES_INBOX_GATEWAY_HOME: gatewayHome, HERMES_INBOX_ROOT: gatewayHome })).toThrow('apart')
    expect(() => clientFolders({ HERMES_INBOX_GATEWAY_HOME: gatewayHome, HERMES_INBOX_ROOT: `${gatewayHome}/x` })).toThrow('apart')
  })

  it('replace the Hermes home and drop every other route', () => {
    const env: NodeJS.ProcessEnv = {
      HERMES_DESKTOP_HERMES: '/x/hermes',
      HERMES_DESKTOP_REMOTE_TOKEN: 'x',
      HERMES_DESKTOP_REMOTE_URL: 'http://x',
      HERMES_HOME: gatewayHome,
      HERMES_INBOX_GATEWAY_HOME: gatewayHome,
      HERMES_INBOX_ROOT: path.join(root, 'client')
    }
    applyClientEnvironment(env)
    expect(env.HERMES_HOME).toBe(path.join(root, 'client', 'home'))
    expect(env.HERMES_DESKTOP_SKIP_PROTOCOL_REGISTRATION).toBe('1')
    expect(Object.keys(env).filter(name => /REMOTE|DESKTOP_HERMES$/.test(name))).toEqual([])
  })
})

describe('refusing the rest', () => {
  it.each([
    'gateway/restart', 'gateway/start', 'gateway/stop', 'gateway/drain', 'gateway//restart', 'gateway/%72estart', 'gateway/migrate',
    'hermes/update', 'hermes/update/channel', 'ops/config-migrate', 'webapp-access/restart', 'gateway-connections',
    'dashboard/agent-plugins/update-all', 'dashboard/plugins/auto-update'
  ])('sends no POST to /api/%s', route => {
    expect(() => assertClientRequest(`http://127.0.0.1:1/api/${route}?profile=default`, 'post')).toThrow('does not start, stop')
  })

  it('sends reads and chat edits', () => {
    expect(() => assertClientRequest('http://127.0.0.1:1/api/gateway-connections')).not.toThrow()
    expect(() => assertClientRequest('http://127.0.0.1:1/api/sessions/abc', 'PATCH')).not.toThrow()
  })

  it('refuses the channels that manage an install, and takes no shared Mac setting', async () => {
    const handlers = new Map<string, () => unknown>()
    const register = vi.fn()
    const open = vi.fn(async () => {})
    const app = { removeAsDefaultProtocolClient: register, setAsDefaultProtocolClient: register, setLoginItemSettings: register }
    const ipcMain = { handle: (channel: string, listener: () => unknown) => void handlers.set(channel, listener) }
    const shell = { openExternal: open }
    guardElectron({ app, ipcMain, shell })
    const ran = vi.fn(() => 'ran')

    const refused = [
      'updates:apply', 'updates:channel:set', 'backend:recycle', 'bootstrap:repair', 'gateway-service:set', 'uninstall:run',
      'connections:save', 'connection-config:apply', 'terminal:start', 'profile-backend:set'
    ]

    for (const channel of [...refused, 'updates:check', 'api', 'bootstrap:reset']) {
      ipcMain.handle(`hermes:${channel}`, ran)
    }

    for (const channel of refused) {
      await expect(handlers.get(`hermes:${channel}`)!()).rejects.toThrow('does not start, stop')
    }

    expect(handlers.get('hermes:updates:check')!()).toMatchObject({ supported: false })
    expect(ran).not.toHaveBeenCalled()
    expect([handlers.get('hermes:api')!(), handlers.get('hermes:bootstrap:reset')!()]).toEqual(['ran', 'ran'])

    app.setAsDefaultProtocolClient('hermes')
    app.setLoginItemSettings({})
    expect(register).not.toHaveBeenCalled()

    await expect((shell.openExternal as (url: string) => Promise<void>)('hermes://chat')).rejects.toThrow()
    expect(open).not.toHaveBeenCalled()
    expect(mayOpenExternally('https://example.com')).toBe(true)
  })
})

it('asks once before the first connection, and No is the default', async () => {
  const ask = vi.fn(async () => ({ response: 1 }))
  expect(await confirmFirstConnection(ask, folders)).toBe(false)
  ask.mockResolvedValueOnce({ response: 0 })
  expect(await confirmFirstConnection(ask, folders)).toBe(true)
  expect(await confirmFirstConnection(ask, folders)).toBe(true)
  expect(ask).toHaveBeenCalledTimes(2)
  expect(readFileSync(path.join(folders.home, 'connected-to'), 'utf8').trim()).toBe(folders.gatewayHome)
  await expect(confirmFirstConnection(ask, { ...folders, gatewayHome: root })).rejects.toThrow('another Hermes')
})
