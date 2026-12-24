import { useStore } from '@nanostores/react'

import { AgentOrb } from '@/components/ui/agent-orb'
import { RowButton } from '@/components/ui/row-button'
import { useI18n } from '@/i18n'
import { ChevronDown, ChevronRight, Users } from '@/lib/icons'
import { $inboxAgentsOpen, $inboxProjects } from '@/store/chat-inbox'

import { startSimplifiedAgentSession } from '../simplified-new-session-model'
import type { SimplifiedAgent } from '../use-simplified-agents'

/** The sidebar's last drawer: start a chat with one particular agent. */
export function InboxAgents({ agents }: { agents: readonly SimplifiedAgent[] }) {
  const { t } = useI18n()
  const open = useStore($inboxAgentsOpen)
  const machines = new Set(agents.map(agent => agent.gateway)).size

  if (agents.length === 0) {
    return null
  }

  return (
    <section aria-label={t.simplifiedAgents.agents} className="portal-settled-shelf" data-slot="inbox-agents">
      <RowButton
        aria-expanded={open}
        aria-label={t.simplifiedAgents.agents}
        className="portal-hidden-heading"
        onClick={() => $inboxAgentsOpen.set(!open)}
      >
        <Users aria-hidden />
        <span className="min-w-0 flex-1 truncate text-start">{t.simplifiedAgents.agents}</span>
        <span className="portal-hidden-count">{agents.length}</span>
        {open ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
      </RowButton>
      {open &&
        agents.map(agent => {
          const name = machines > 1 ? `${agent.label} · ${agent.gateway}` : agent.label

          return (
            <RowButton
              aria-label={`${t.sidebar.nav['new-session']}: ${name}`}
              className="portal-inbox-agent"
              key={agent.id}
              onClick={() => {
                $inboxProjects.set([])
                startSimplifiedAgentSession(agent)
              }}
            >
              <AgentOrb connectionId={agent.connectionId} profile={agent.profile} size={20} />
              <span className="min-w-0 flex-1 truncate text-start">{name}</span>
            </RowButton>
          )
        })}
    </section>
  )
}
