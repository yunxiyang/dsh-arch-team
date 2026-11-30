const deferredSources = new Set([
  'agent-message',
  'subagent-settled',
  'arch-team-supervisor',
])

interface SourcedMessage {
  readonly source: {
    readonly kind: string
  }
}

export interface WaitingInput<T extends SourcedMessage> {
  readonly user: readonly T[]
  readonly deferred: readonly T[]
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
export function partitionWaitingInput<T extends SourcedMessage>(messages: readonly T[]): WaitingInput<T> {
  const user: T[] = []
  const deferred: T[] = []
  const immediate: T[] = []
  for (const message of messages) {
    if (message.source.kind === 'user') user.push(message)
    else if (deferredSources.has(message.source.kind)) deferred.push(message)
    else immediate.push(message)
  }
  return { user, deferred, immediate }
}
