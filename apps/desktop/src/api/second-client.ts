/** What a second client leaves to Hermes Agent, whose gateway this is: the voice listener, first-run setup, usage counts, and
 *  the mail between machines. A roster sent from here drops the agents that a Hermes Agent out of touch had listed. */
const LEFT_TO_HERMES_AGENT =
  /^(?:bot_relay\.\w+(?:\.\w+)*|wake\.(?:start|stop)|onboarding\.(?:start|skip|set_run)|shared_metrics\.(?:startup_latency|desktop_onboarding|update_run|set))$/

export function refuseLeftToHermesAgent(method: string): void {
  if (LEFT_TO_HERMES_AGENT.test(method)) {
    throw new Error('Hermes Inbox leaves this to Hermes Agent.')
  }
}
