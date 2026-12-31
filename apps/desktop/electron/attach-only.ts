/**
 * Hermes Inbox is a client of a Hermes that is already running, and nothing more. This module is its boundary: it finds
 * the gateway that is already running, and it refuses everything that could start, stop, replace, update
 * or reconfigure one. There is no switch: every build of this checkout is attach-only.
 *
 * Imported first by main.ts, so that the environment below stands before any other module reads it.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** The release this client is built from. A gateway of any other is refused, never restarted into this one. */
export const EXPECTED_COMMIT = 'd8778557d325ba4ad5c7da02ec9717c7e7b72e66'
export const APP_DISPLAY_NAME = 'Hermes Inbox'

export class AttachOnlyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AttachOnlyError'
  }
}

export interface ClientFolders {
  /** The home of the gateway to attach to. Only ever read. */
  gatewayHome: string
  /** This client's own home: preferences, logs, saved connections. */
  home: string
  userData: string
}

const real = (dir: string) => (existsSync(dir) ? realpathSync.native(dir) : path.resolve(dir))
const within = (dir: string, parent: string) => dir === parent || dir.startsWith(parent + path.sep)

/** The folders the bundle's launcher names. Without them, or with the client's inside the gateway's, nothing starts. */
export function clientFolders(env: NodeJS.ProcessEnv): ClientFolders {
  const { HERMES_INBOX_GATEWAY_HOME: gateway, HERMES_INBOX_ROOT: root } = env

  if (!gateway || !root || !path.isAbsolute(gateway) || !path.isAbsolute(root)) {
    throw new AttachOnlyError('Hermes Inbox must be opened from its own app or launcher.')
  }

  const gatewayHome = real(gateway)
  const client = real(root)

  if (within(client, gatewayHome) || within(gatewayHome, client)) {
    throw new AttachOnlyError('Hermes Inbox must keep its data apart from the Hermes it attaches to.')
  }

  return { gatewayHome, home: path.join(client, 'home'), userData: path.join(client, 'user-data') }
}

/** Point every module of the app at the client's own folders, and drop what could route it elsewhere. */
export function applyClientEnvironment(env: NodeJS.ProcessEnv): ClientFolders {
  const folders = clientFolders(env)

  for (const name of Object.keys(env)) {
    if (/^(HERMES_DESKTOP_(REMOTE_|HERMES|PYTHON|DEV_SERVER|ISOLATED|IGNORE_EXISTING|CWD)|HERMES_PROFILE|PYTHON)/.test(name)) {
      delete env[name]
    }
  }

  return Object.assign(folders, void Object.assign(env, {
    HERMES_DESKTOP_APP_NAME: APP_DISPLAY_NAME,
    HERMES_DESKTOP_CDP_PORT: 'off',
    HERMES_DESKTOP_SKIP_PROTOCOL_REGISTRATION: '1',
    HERMES_DESKTOP_USER_DATA_DIR: folders.userData,
    HERMES_HOME: folders.home
  }))
}

// ── refusing the rest ─────────────────────────────────────────────────────────

const REFUSED = 'Hermes Inbox does not start, stop, update or repair Hermes. Use Hermes Agent for that.'

export function refuseLocalRuntime(): never {
  throw new AttachOnlyError(REFUSED)
}

/** Requests that would run, stop, update, migrate or re-register the gateway itself, or edit its saved connections. */
const LIFECYCLE_ROUTE = /^\/api\/(?:gateway(?:-connections)?|hermes|ops|webapp-access|onboarding|sessions\/owner-backfill)(?:\/|$)|\/(?:self-)?update(?:-all)?$|\/auto-update$/

export function assertClientRequest(url: string, method = 'GET'): void {
  const verb = method.toUpperCase()

  if (verb !== 'GET' && verb !== 'HEAD' && LIFECYCLE_ROUTE.test(decodeURIComponent(new URL(url, 'http://gateway').pathname).replace(/\/{2,}/g, '/'))) {
    refuseLocalRuntime()
  }
}

/** IPC of the full app that manages an install. Reads that the interface polls answer quietly; the rest refuse. */
const QUIET: Record<string, unknown> = {
  'hermes:gateway-service:get': null,
  'hermes:uninstall:summary': null,
  'hermes:updates:check': { fetchedAt: 0, reason: 'unsupported', supported: false }
}

const REFUSED_CHANNEL =
  /^hermes:(?:updates:|update-hold:|prestage|uninstall:|gateway-service:|backend:recycle|bootstrap:(?:repair|continue-local)|cloud:login|connections:(?:save|remove|update|set-primary|set-launch-mode)|connection-config:(?:save|apply|oauth)|profile-backend:|terminal:start|window:openInTerminal|local-backend:)/

interface Handles {
  handle(channel: string, listener: (...args: any[]) => unknown): void
}

/** Replace the handlers of those channels as they are registered. */
export function guardIpc(ipc: Handles): void {
  const { handle } = ipc

  ipc.handle = (channel, listener) => {
    if (channel in QUIET) {
      return handle.call(ipc, channel, () => QUIET[channel])
    }

    return handle.call(ipc, channel, REFUSED_CHANNEL.test(channel) ? async () => refuseLocalRuntime() : listener)
  }
}

export const CLIENT_FOLDERS: ClientFolders | null = process.versions.electron ? applyClientEnvironment(process.env) : null
export const GATEWAY_HOME: string = CLIENT_FOLDERS?.gatewayHome ?? ''

/** Links leave for the browser and the mail app alone: never for `hermes://`, which is Hermes Agent's. */
export const mayOpenExternally = (url: string): boolean => /^(?:https?|mailto|x-apple\.systempreferences):/i.test(url)

interface ElectronParts {
  app: object
  ipcMain: Handles
  shell: object
}

/** Keep the app off the Mac's shared settings: no URL scheme, no login item, no install channels. */
export function guardElectron({ app, ipcMain, shell }: ElectronParts): void {
  const replace = (target: object, name: string, value: (...args: any[]) => unknown) =>
    Object.defineProperty(target, name, { configurable: true, value, writable: true })

  const { openExternal: open } = shell as { openExternal: (url: string, options?: object) => Promise<void> }

  replace(app, 'setAsDefaultProtocolClient', () => false)
  replace(app, 'removeAsDefaultProtocolClient', () => false)
  replace(app, 'setLoginItemSettings', () => undefined)
  replace(shell, 'openExternal', async (url: string, options?: object) =>
    mayOpenExternally(url) ? open.call(shell, url, options) : refuseLocalRuntime()
  )
  guardIpc(ipcMain)
}

type Ask = (options: { buttons: string[]; cancelId: number; defaultId: number; detail: string; message: string; type: 'question' }) => Promise<{ response: number }>

/** Nothing is asked of a gateway until the user has once said yes to this very one. */
export async function confirmFirstConnection(ask: Ask, folders: ClientFolders | null = CLIENT_FOLDERS): Promise<boolean> {
  if (!folders) {
    return false
  }

  const file = path.join(folders.home, 'connected-to')

  if (existsSync(file)) {
    if (readFileSync(file, 'utf8').trim() === folders.gatewayHome) {
      return true
    }

    // Its settled chats and preferences belong to the other one.
    throw new AttachOnlyError('This client folder belongs to another Hermes.')
  }

  const { response } = await ask({
    buttons: ['Connect', 'Quit'],
    cancelId: 1,
    defaultId: 1,
    detail:
      'You will see your real chats and agents. A message you send runs the agent with its real tools. Settled chats are kept in Hermes Inbox only.',
    message: 'Connect Hermes Inbox to the Hermes running on this Mac?',
    type: 'question'
  })

  if (response !== 0) {
    return false
  }

  mkdirSync(folders.home, { mode: 0o700, recursive: true })
  writeFileSync(file, `${folders.gatewayHome}\n`, { mode: 0o600 })

  return true
}
