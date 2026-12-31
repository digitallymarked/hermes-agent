import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { expect, it, vi } from 'vitest'

import { EXPECTED_COMMIT } from './attach-only'
import { findRunningGateway } from './running-gateway'

const install = mkdtempSync(path.join(os.tmpdir(), 'running-gateway-'))
const home = path.join(install, 'home')
mkdirSync(home)

const installed = (commit: string) =>
  writeFileSync(path.join(install, 'install-stamp.json'), JSON.stringify({ commit, source: 'ci' }))

const find = (attach: unknown, profile = 'default') => findRunningGateway(profile, home, attach as never, install)

const refusing = (why: string) =>
  vi.fn(async (_query: object, log: (message: string) => void) => {
    log(`[gateway] not attaching directly: ${why}`)

    return null
  })

it('takes the connection of the running one, for the agent asked for', async () => {
  installed(EXPECTED_COMMIT)
  const attach = vi.fn(async (_query: object) => ({ baseUrl: 'http://127.0.0.1:1' }))
  expect(await find(attach, 'atlas')).toEqual({ baseUrl: 'http://127.0.0.1:1' })
  expect(attach.mock.calls[0][0]).toMatchObject({ hermesHome: home, installRoot: install, profile: 'atlas' })
})

it('refuses when there is none, and asks again only one that was too busy to answer', async () => {
  installed(EXPECTED_COMMIT)
  const absent = refusing('no gateway control socket')
  await expect(find(absent)).rejects.toThrow('(no gateway control socket). Hermes Inbox never starts or restarts one')
  expect(absent).toHaveBeenCalledOnce()

  const busy = refusing('The operation was aborted due to timeout')
  await expect(find(busy)).rejects.toThrow('never starts or restarts one')
  expect(busy).toHaveBeenCalledTimes(3)
})

it('asks nothing when another version is installed, or for a name that is none', async () => {
  const attach = vi.fn()
  installed('a'.repeat(40))
  await expect(find(attach)).rejects.toThrow('was not built for')
  installed(EXPECTED_COMMIT)
  await expect(find(attach, '../x')).rejects.toThrow('Unknown agent')
  expect(attach).not.toHaveBeenCalled()
})
