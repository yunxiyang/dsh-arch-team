const deferredSources = new Set([
  'agent-message',
  'arch-team-notify',
  'subagent-settled',
  'arch-team-supervisor',
])

interface SourcedMessage {
  readonly source: {
    readonly kind: string
    readonly senderSessionId?: string | undefined
  }
}

/** Whether the current architect turn was started by user input or team traffic. */
export function architectTurnSource(messages: readonly SourcedMessage[]): 'user' | 'notification' | 'other' {
  if (messages.some(message => message.source.kind === 'user')) return 'user'
  return messages.some(message => message.source.kind === 'arch-team-notify') ? 'notification' : 'other'
}

export interface WaitingInput<T extends SourcedMessage> {
  readonly user: readonly T[]
  readonly deferred: readonly T[]
  readonly ignored: readonly T[]
  readonly immediate: readonly T[]
}

/** Whether Supervisor may start a normal architect turn for this team snapshot. */
export function architectWakeAllowed(state: {
  readonly activeTask?: boolean | undefined
  readonly waitingUser?: boolean | undefined
}): boolean {
  return state.activeTask === true && state.waitingUser !== true
}

/** Separate a waking batch into real user input, held team traffic, and ordinary runtime context. */
export function partitionWaitingInput<T extends SourcedMessage>(
  messages: readonly T[],
  ignoredSettlementSenders: ReadonlySet<string> = new Set(),
): WaitingInput<T> {
  const user: T[] = []
  const deferred: T[] = []
  const ignored: T[] = []
  const immediate: T[] = []
  for (const message of messages) {
    if (message.source.kind === 'user') user.push(message)
    else if (message.source.kind === 'subagent-settled'
      && message.source.senderSessionId !== undefined
      && ignoredSettlementSenders.has(message.source.senderSessionId)) ignored.push(message)
    else if (deferredSources.has(message.source.kind)) deferred.push(message)
    else immediate.push(message)
  }
  return { user, deferred, ignored, immediate }
}

/** Drop fixed-team lifecycle settlements from the final model-visible step batch. */
export function filterIgnoredSettlements<T extends SourcedMessage>(
  messages: readonly T[],
  ignored: readonly T[],
): T[] {
  const held = new Set(ignored)
  return messages.filter(message => !held.has(message))
}

/** Runtime snapshots alone do not justify spending a model step. */
export function hasBusinessInput(messages: readonly SourcedMessage[]): boolean {
  return messages.some(message =>
    message.source.kind !== 'runtime-context' && message.source.kind !== 'working-directory')
}
