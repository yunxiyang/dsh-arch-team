import type { PreStepDecision } from '@deepseek-ai/dsh-agent'

type UserInputRole = 'architect' | 'commander' | 'explorer' | 'searcher' | 'executor' | 'reviewer' | 'operator'

export interface UserInputGateInput {
  readonly role: UserInputRole | undefined
  readonly userInputCount: number
  readonly modelSelection: unknown
  readonly requested: PreStepDecision
  readonly guard: (decision: PreStepDecision) => Promise<PreStepDecision>
  readonly recordAccepted: () => Promise<void>
}

/**
 * Admit a pre-step's real user inputs only after the host's ``next()`` and
 * CacheGuard have both allowed this batch to enter. A guard rejection (stop,
 * compaction, or deferred compaction) leaves the input in flight without
 * charging the user ledger; when the host later requeues and re-admits the same
 * message, the single `enter` admission records it exactly once.
 */
export async function gatePreStepUserInput(input: UserInputGateInput): Promise<PreStepDecision> {
  const guardDecision = input.modelSelection === undefined
    ? input.requested
    : await input.guard(input.requested)
  if (guardDecision.kind === 'enter' && input.role === 'architect' && input.userInputCount > 0) {
    await input.recordAccepted()
  }
  return guardDecision
}
