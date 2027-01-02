/** Finds the gateway that is already running, for a client that never starts one. */
import { AttachOnlyError, EXPECTED_COMMIT } from './attach-only'
import { attachRunningLocalGateway, installedCommit } from './local-gateway-attach'

const INSTALLED_ROOT = '/Applications/Hermes Agent.app/Contents/Resources/agent-payload/hermes-agent'
const PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/
const ATTEMPTS = 3

/** The connection to the gateway that already serves `profile`, or a refusal. It is asked over its own control socket (the
 *  public `resolve-profile` verb, which Hermes Agent also asks first): no process is started, no lock taken, no file
 *  written. Where Hermes Agent would go on to `hermes gateway ensure`, this ends. */
export async function findRunningGateway(
  profile: string,
  gatewayHome: string,
  attach: typeof attachRunningLocalGateway = attachRunningLocalGateway,
  installRoot = INSTALLED_ROOT
) {
  if (!PROFILE_NAME.test(profile)) {
    throw new AttachOnlyError('Unknown agent.')
  }

  const git = () => null

  if ((await installedCommit(installRoot, git)) !== EXPECTED_COMMIT) {
    throw new AttachOnlyError('This Hermes Inbox was not built for the installed version of Hermes. It needs a new build.')
  }

  let why = ''

  // Only a gateway too busy to answer is asked again.
  for (let attempt = 1; attempt === 1 || (attempt <= ATTEMPTS && /abort|timeout/i.test(why)); attempt += 1) {
    const connection = await attach({ git, hermesHome: gatewayHome, installRoot, profile }, message => {
      why = message.replace(/^\[gateway\] not attaching directly: /, '').slice(0, 160)
    })

    if (connection) {
      return connection
    }
  }

  throw new AttachOnlyError(
    `No running Hermes to attach to for "${profile}"${why ? ` (${why})` : ''}. ` +
      'Hermes Inbox never starts or restarts one: open Hermes Agent, then try again.'
  )
}
