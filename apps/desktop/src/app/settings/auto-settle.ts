import { useCallback, useEffect, useState } from 'react'

import { getHermesConfigRecord, peekConfigReadOrigin, retainConfigReadOrigin, saveHermesConfig } from '@/hermes'
import { notifyError } from '@/store/notifications'
import type { HermesConfigRecord } from '@/types/hermes'

/** The periods the select offers; a configured value outside them is offered as well. */
export const AUTO_SETTLE_PERIODS = [3, 7, 14, 30] as const

export interface AutoSettleConfig {
  /** 0 is Never. */
  days: number
  /** Optimistically applies and saves the key; a failed save surfaces `failedMessage`. */
  save: (days: number) => void
}

// Opt-in: chats idle for N days move to Settled. The policy (what counts as idle, what is exempt,
// that nothing older than the switch-on is touched) lives in the backend
// (sessions.auto_settle_days in config.yaml + session_retention.run_auto_settle); this only edits
// the key. Null until the config is read, and for a backend whose config has no such key: it would
// store the number and never act on it.
export function useAutoSettleConfig(failedMessage: string): AutoSettleConfig | null {
  const [config, setConfig] = useState<HermesConfigRecord | null>(null)
  const [days, setDays] = useState(0)

  useEffect(() => {
    // Config REST is only reachable through the Electron bridge.
    if (!window.hermesDesktop) {
      return
    }

    let alive = true

    void getHermesConfigRecord()
      .then(record => {
        const configured = ((record.sessions ?? {}) as Record<string, unknown>).auto_settle_days

        if (!alive || configured === undefined) {
          return
        }

        const parsed = Number(configured)
        setConfig(record)
        setDays(Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 0)
      })
      .catch(() => {
        // Leave the control unmounted if config can't be read.
      })

    return () => {
      alive = false
    }
  }, [])

  const save = useCallback(
    (next: number) => {
      if (!config) {
        return
      }

      setDays(next)

      // The route the record was read from, kept on the snapshot for the next save.
      const writeScope = peekConfigReadOrigin(config)
      const sessions = { ...((config.sessions ?? {}) as Record<string, unknown>), auto_settle_days: next }

      setConfig(retainConfigReadOrigin({ ...config, sessions }, config))

      // Sparse patch: PUT /api/config deep-merges, so other keys keep what other surfaces wrote.
      saveHermesConfig({ sessions: { auto_settle_days: next } }, writeScope).catch(err =>
        notifyError(err, failedMessage)
      )
    },
    [config, failedMessage]
  )

  return config ? { days, save } : null
}
