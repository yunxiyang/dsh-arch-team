import type { Agent } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'

interface TeamRoute {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

function sameSelection(left: TeamRoute, right: TeamRoute): boolean {
  return left.provider === right.provider
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort
}

function applySelection(member: Agent, selection: TeamRoute): void {
  member.model.select({
    provider: selection.provider,
    model: selection.model,
    ...selection.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: ReasoningEffortId(selection.reasoningEffort) },
  })
}

/** Copy the current commander route for a professional member created under it. */
export function teamModelOf(commander: Agent): TeamRoute {
  const selected = commander.model.current()
  if (selected === undefined) throw new Error(`Session ${commander.id}: commander has no model selection`)
  return {
    provider: selected.provider,
    model: selected.model,
    ...selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort },
  }
}

/** Apply the commander route to an idle professional member. */
export function syncTeamMemberModel(member: Agent, commander: Agent): boolean {
  const selection = teamModelOf(commander)
  const current = member.model.current()
  if (current === undefined || sameSelection(current, selection)) return false
  if (member.status === 'idle') {
    applySelection(member, selection)
    return true
  }
  // A running turn keeps its current route; its next turn start re-reads commander.
  return false
}

/**
 * Apply the commander route at the new turn boundary, before DSH captures the
 * request model. DSH 0.3 dispatches this while the member is already running.
 */
export function syncTeamMemberModelAtTurnStart(member: Agent, commander: Agent): boolean {
  const selection = teamModelOf(commander)
  const current = member.model.current()
  if (current !== undefined && sameSelection(current, selection)) return false
  applySelection(member, selection)
  return true
}

/** Mark the professional member's next turn as the route-sync boundary. */
export function claimDeferredTeamModel(member: Agent, commander: Agent): boolean {
  if (member.status !== 'idle') return false
  const selection = teamModelOf(commander)
  const current = member.model.current()
  if (current === undefined || sameSelection(current, selection)) return false
  applySelection(member, selection)
  return true
}
