import { expect, it } from 'vitest'

import { refuseLeftToHermesAgent } from './second-client'

it('leaves the mail between machines to Hermes Agent, whose roster and outbox it is, but reads the deliveries', () => {
  for (const door of ['roster.sync', 'outbox.drain', 'deliver', 'reply']) {
    expect(() => refuseLeftToHermesAgent(`bot_relay.${door}`)).toThrow('leaves this to Hermes Agent')
  }

  expect(() => refuseLeftToHermesAgent('bot_delivery.list')).not.toThrow()
})

it('leaves the voice listener, setup and usage counts to Hermes Agent, and nothing of a chat', () => {
  for (const method of ['wake.start', 'wake.stop', 'onboarding.start', 'shared_metrics.startup_latency']) {
    expect(() => refuseLeftToHermesAgent(method)).toThrow('leaves this to Hermes Agent')
  }

  for (const method of ['wake.status', 'onboarding.state', 'prompt.submit', 'session.resume', 'session.interrupt']) {
    expect(() => refuseLeftToHermesAgent(method)).not.toThrow()
  }
})
