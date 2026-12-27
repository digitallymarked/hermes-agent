import { type InboxOutcomeKind, noteTurnEnded, noteTurnRunning } from '@/store/inbox-outcomes'

import type { GatewayEventContext } from './types'

function turnOf({ deps, event }: GatewayEventContext, runtimeId: string) {
  const state = deps.sessionStateByRuntimeIdRef.current.get(runtimeId)

  return {
    stopped: state?.interrupted === true,
    turn: {
      runtimeId,
      storedSessionId: state?.storedSessionId || runtimeId,
      turn: typeof event.execution_generation === 'number' ? event.execution_generation : undefined
    }
  }
}

export function noteTurnStart(ctx: GatewayEventContext, runtimeId: string): void {
  noteTurnRunning(turnOf(ctx, runtimeId).turn)
}

/** A turn the user stopped has no outcome to tell, however its end was reported; nor has one that ended `interrupted`. */
export function noteTurnEnd(
  ctx: GatewayEventContext,
  runtimeId: string,
  kind: InboxOutcomeKind | null,
  interrupted = false
): void {
  const { stopped, turn } = turnOf(ctx, runtimeId)
  const saved = ctx.payload?.persisted_turn?.row_ids

  noteTurnEnded({
    ...turn,
    kind: stopped || interrupted ? null : kind,
    message: saved?.length ? Math.max(...saved) : undefined
  })
}
