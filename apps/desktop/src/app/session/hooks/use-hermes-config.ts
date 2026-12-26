import { type MutableRefObject, useCallback, useRef, useState } from 'react'

import { resolveOwnerNow } from '@/api/client'
import { setTerminalFontFamilyFromConfig } from '@/app/right-sidebar/terminal/terminal-font'
import { getHermesConfig, getHermesConfigDefaults } from '@/hermes'
import { BUILTIN_PERSONALITIES, normalizePersonalityValue, personalityNamesFromConfig } from '@/lib/chat-runtime'
import { composerServiceTier } from '@/lib/model-status-label'
import { normalize } from '@/lib/text'
import { noteLiveGrantConfig } from '@/lib/voice-live-grant'
import { agentSidebarKey } from '@/store/agent-sidebar-preferences'
import { $busyInputConfig, busyInputOwnerKey, normalizeBusyInputMode } from '@/store/busy-input-mode'
import { setInboxSidebarFromConfig } from '@/store/chat-inbox'
import { setDisplayTimestampsFromConfig } from '@/store/display-timestamps'
import { $activeGatewayProfile } from '@/store/profile'
import { localShowReasoning, setShowReasoningFromConfig } from '@/store/reasoning-disclosure'
import { $connection } from '@/store/session'
import {
  getComposerSelectionGeneration,
  getCurrentModelSource,
  setAvailablePersonalities,
  setCurrentFastMode,
  setCurrentPersonality,
  setCurrentReasoningEffort,
  setCurrentServiceTier,
  setDefaultReasoningEffort,
  setIntroPersonality
} from '@/store/session'
import { setShowToolActivityFromConfig } from '@/store/tool-activity'
import { refreshVoiceLiveStatuses } from '@/store/voice-live'
import {
  applyAutoSpeakFromConfig,
  applyBargeInEnabledFromConfig,
  applyBargeInThresholdFromConfig,
  applyThinkingSoundFromConfig,
  applyVoiceEndpointFromConfig,
  applyVoiceSilenceMsFromConfig,
  applyVoiceStopPhraseFromConfig,
  rememberVoiceMaxRecordingSeconds
} from '@/store/voice-prefs'
import { isMainWindow } from '@/store/windows'
import { setChatFontFamilyFromConfig } from '@/themes/chat-font'

/** config.yaml hands back whatever the user wrote — `reasoning_effort: false`
 *  (or `off`/`no`, which YAML also parses to boolean false) means thinking
 *  disabled, and a bare boolean must not throw on `.trim()`. */
function normalizeConfigEffort(value: unknown): string {
  if (value === false) {
    return 'none'
  }

  if (typeof value !== 'string') {
    return ''
  }

  const effort = normalize(value)

  return effort === 'false' || effort === 'disabled' ? 'none' : effort
}

/** The agent this window started on, and which of the reads of its config was the last to answer. */
interface StartedOn {
  agent: string
  answered: number
  asked: number
}

/** `desktop.inbox_sidebar` is that of the agent this window started on: the first one whose config it asks for, whatever
 *  comes of that read. The sidebar lists every agent's chats, so opening one with another agent, which reads that
 *  agent's config too, must not swap it. Nor does a window beside the main one decide what the next start opens with.
 *  Called as a config is asked for; returns what takes the value from the answer, whichever agent is shown by then. */
function inboxSidebarDefaultFor(
  startedOnRef: MutableRefObject<null | StartedOn>,
  { connectionId = null, profile }: { connectionId?: null | string; profile: string }
): (value: unknown) => void {
  const agent = agentSidebarKey({ connectionId, profile })
  const startedOn = (startedOnRef.current ??= { agent, answered: 0, asked: 0 })
  const read = ++startedOn.asked

  return value => {
    if (agent === startedOn.agent && read > startedOn.answered && isMainWindow()) {
      startedOn.answered = read
      setInboxSidebarFromConfig(value)
    }
  }
}

interface HermesConfigOptions {
  activeSessionIdRef: MutableRefObject<string | null>
}

export function useHermesConfig({ activeSessionIdRef }: HermesConfigOptions) {
  const [sttEnabled, setSttEnabled] = useState(true)
  const profileRefreshEpochRef = useRef(0)
  const startedOnRef = useRef<null | StartedOn>(null)

  const refreshHermesConfig = useCallback(
    async (force = false, shouldPublish: () => boolean = () => true) => {
      if (force) {
        profileRefreshEpochRef.current += 1
      }

      const profileRefreshEpoch = profileRefreshEpochRef.current
      const selectionGeneration = getComposerSelectionGeneration()
      const connection = $connection.get()
      const profile = $activeGatewayProfile.get()

      // The ambient owner the unscoped config read below goes to.
      const owner = resolveOwnerNow()
      const takeInboxSidebarDefault = inboxSidebarDefaultFor(startedOnRef, {
        connectionId: connection?.connectionId,
        profile
      })

      try {
        const [config, defaults] = await Promise.all([getHermesConfig(), getHermesConfigDefaults().catch(() => ({}))])
        takeInboxSidebarDefault(config.desktop?.inbox_sidebar)

        const canPublish = () => profileRefreshEpochRef.current === profileRefreshEpoch && shouldPublish()

        if (!canPublish()) {
          return
        }

        // A take from this owner starts on the cap even if its own config read fails. Only
        // the publishing attempt writes it: a superseded one holds an older config.
        rememberVoiceMaxRecordingSeconds(owner, config)

        const personality = normalizePersonalityValue(
          typeof config.display?.personality === 'string' ? config.display.personality : ''
        )

        if (!canPublish()) {
          return
        }

        setIntroPersonality(personality)
        // Active sessions keep their per-session value; standalone falls back to config.
        setCurrentPersonality(prev => (activeSessionIdRef.current ? prev || personality : personality))
        setAvailablePersonalities([
          ...new Set([
            'none',
            ...BUILTIN_PERSONALITIES,
            ...personalityNamesFromConfig(defaults),
            ...personalityNamesFromConfig(config)
          ])
        ])

        const reasoning = normalizeConfigEffort(config.agent?.reasoning_effort)
        const tier = composerServiceTier(config.agent?.service_tier)

        // Publish the profile default regardless of whether the composer is
        // reseeded below: picker rows and preset application resolve "the
        // default" from here, so a manual model pick must not leave them
        // rendering/applying Hermes' built-in medium over the user's config.
        if (!canPublish()) {
          return
        }

        setDefaultReasoningEffort(reasoning)

        const shouldSeedComposer =
          !activeSessionIdRef.current &&
          getComposerSelectionGeneration() === selectionGeneration &&
          (force || getCurrentModelSource() !== 'manual')

        if (shouldSeedComposer) {
          if (!canPublish()) {
            return
          }

          setCurrentReasoningEffort(reasoning)
          setCurrentFastMode(tier === 'priority' || tier === 'ultrafast')
          setCurrentServiceTier(tier)
        }

        if (!canPublish()) {
          return
        }

        if (!canPublish()) {
          return
        }

        setSttEnabled(config.stt?.enabled !== false)

        if (!canPublish()) {
          return
        }

        if ($connection.get() === connection && $activeGatewayProfile.get() === profile) {
          $busyInputConfig.set({
            owner: busyInputOwnerKey(connection?.connectionId, profile),
            connection,
            mode: normalizeBusyInputMode(config.display?.busy_input_mode)
          })
        }

        setDisplayTimestampsFromConfig(config.display?.timestamps)
        setShowReasoningFromConfig(localShowReasoning(config.display))
        setShowToolActivityFromConfig(config.display?.tool_progress)
        setTerminalFontFamilyFromConfig(config.terminal?.font_family)
        setChatFontFamilyFromConfig(config.desktop?.font_family)

        if (!canPublish()) {
          return
        }

        applyAutoSpeakFromConfig(config)
        applyVoiceStopPhraseFromConfig(config, defaults)
        applyBargeInEnabledFromConfig(config)
        applyBargeInThresholdFromConfig(config)
        applyThinkingSoundFromConfig(config)
        applyVoiceSilenceMsFromConfig(config, defaults)
        applyVoiceEndpointFromConfig(config)
        noteLiveGrantConfig(JSON.stringify(config.voice ?? {}))
        // Resolved server-side (mode + whether a key resolves); non-critical.
        void refreshVoiceLiveStatuses().catch(() => undefined)
      } catch {
        // Config is nice-to-have; chat still works without it.
      }
    },
    [activeSessionIdRef]
  )

  return { refreshHermesConfig, sttEnabled }
}
