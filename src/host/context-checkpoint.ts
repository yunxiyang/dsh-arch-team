import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId, UserMessage } from '@deepseek-ai/dsh-session'
import type { StateStore } from '../state/store.ts'
import type { CheckpointState } from '../state/schema.ts'
import type {} from '@deepseek-ai/dsh-token-meter'
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { roleForPreset } from '../roles.ts'
import { replayContextTokensThrough } from './replay-context.ts'

export const CONTEXT_GROWTH_LIMIT = 24_000
export const COMMANDER_CONTEXT_GROWTH_LIMIT = 12_000

export interface InterruptedToolCall {
  readonly name: string
  readonly arguments: unknown
}

/** One replayed call's settled outcome, safe to render in the notify tool result. */
export interface ReplayOutcome {
  readonly name: string
  readonly arguments: string
  readonly isError: boolean
  readonly content: { readonly type: 'text'; readonly text: string }[]
  readonly error?: string
}

export interface ReplayResult {
  readonly outcomes: readonly ReplayOutcome[]
  readonly concluded: boolean
  readonly additionalContexts: readonly UserMessage[]
}


/** Phase-notification tool that opens a fresh context summary for each guarded role. */
function notifyToolFor(role: string | undefined): string | undefined {
  if (role === 'commander') return 'notify_architect'
  if (role === 'explorer' || role === 'searcher' || role === 'executor' || role === 'reviewer' || role === 'operator') {
    return 'notify_commander'
  }
  return undefined
}

export class ContextCheckpoint {
  private readonly states = new Map<SessionId, CheckpointState>()
  private readonly writeChains = new Map<SessionId, Promise<void>>()
  /** callIds minted in this instance for currently replaying tool calls; they bypass this checkpoint only. */
  private readonly replayCallIds = new Set<string>()
  /** Serializes replay per session so duplicate/concurrent notify cannot execute the same calls twice. */
  private readonly replayChains = new Map<SessionId, Promise<unknown>>()

  constructor(
    private readonly ctx: Pick<Context, 'agentPresets' | 'tokenMeter' | 'tools'>,
    private readonly store?: Pick<StateStore, 'readCheckpoint' | 'writeCheckpoint'>,
    private readonly replayTokens: (session: Agent['session']) => number = () => 0,
  ) {}

  private stateOf(key: SessionId): CheckpointState | undefined {
    const current = this.states.get(key)
    if (current !== undefined) return current
    const persisted = this.store?.readCheckpoint(key)
    if (persisted === undefined || persisted === null) return undefined
    this.states.set(key, persisted)
    return persisted
  }

  private save(key: SessionId, state: CheckpointState): void {
    this.states.set(key, state)
    if (this.store === undefined) return
    const previous = this.writeChains.get(key) ?? Promise.resolve()
    const next = previous.then(() => this.store?.writeCheckpoint(key, state)).then(() => undefined)
    this.writeChains.set(key, next)
    void next.finally(() => {
      if (this.writeChains.get(key) === next) this.writeChains.delete(key)
    })
  }

  installGuard(): () => void {
    return this.ctx.tools.guard(execution => this.guard(execution))
  }

  private initialAnchor(agent: Agent): number {
    const events = agent.session.snapshotEvents()
    const callNames = new Map<string, string>()
    for (const event of events) {
      if (event.type === 'tool/call') callNames.set(String(event.data.callId), event.data.name)
    }
    const usageAfter = (index: number): { tokens: number; index: number } => {
      for (let next = index + 1; next < events.length; next += 1) {
        const candidate = events[next]
        if (candidate?.type !== 'assistant/message' || candidate.data.usage === undefined) continue
        const usage = candidate.data.usage
        return {
          tokens: usage.inputTokens + usage.outputTokens
            + (usage.cacheReadTokens ?? 0)
            + (usage.cacheWriteTokens ?? 0),
          index: next,
        }
      }
      throw new Error(`Session ${agent.session.id}: checkpoint boundary has no subsequent assistant usage`)
    }
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type === 'tool/result') {
        const message = event.data.message
        const text = message.content
          .filter(block => block.type === 'text')
          .map(block => block.text)
          .join('')
        const callId = message.source.kind === 'tool' ? String(message.source.callId) : ''
        if (text === '压缩成功' || (text.startsWith('已通知。') && callNames.get(callId) === 'notify_architect')) {
          const anchor = usageAfter(index)
          return anchor.tokens + replayContextTokensThrough(events, anchor.index)
        }
      }
      if (event?.type === 'compaction/end') {
        const anchor = usageAfter(index)
        return anchor.tokens + replayContextTokensThrough(events, anchor.index)
      }
    }
    throw new Error(`Session ${agent.session.id}: no notify_architect result or compaction boundary for checkpoint initialization`)
  }

  private actualContextTokens(agent: Agent): number {
    return this.ctx.tokenMeter.measure(agent.session).totalTokens + this.replayTokens(agent.session)
  }

  private growthLimitFor(agent: Agent): number {
    return roleForPreset(this.ctx.agentPresets.composedPreset(agent.ctx)) === 'commander'
      ? COMMANDER_CONTEXT_GROWTH_LIMIT
      : CONTEXT_GROWTH_LIMIT
  }

  observe(agent: Agent, turn: number, step: number): void {
    const stateKey = agent.session.id
    const previous = this.stateOf(stateKey)
    const growthLimit = this.growthLimitFor(agent)
    if (previous === undefined) {
      const anchorTokens = this.initialAnchor(agent)
      const totalTokens = this.actualContextTokens(agent)
      this.save(stateKey, {
        schemaVersion: 1,
        anchorTokens,
        pending: totalTokens - anchorTokens >= growthLimit,
        reanchor: false,
        interrupted: [],
      })
      return
    }

    const totalTokens = this.actualContextTokens(agent)
    if (previous.reanchor) {
      this.save(stateKey, { ...previous, anchorTokens: totalTokens, reanchor: false })
      return
    }
    if (previous.pending) return
    if (totalTokens - previous.anchorTokens < growthLimit) return
    this.save(stateKey, { ...previous, pending: true })
  }

  pendingOf(agent: Agent | undefined): boolean {
    return agent !== undefined && this.stateOf(agent.session.id)?.pending === true
  }

  resetAnchor(agent: Agent | undefined): void {
    if (agent === undefined) return
    const state = this.stateOf(agent.session.id)
    if (state === undefined) return
    this.save(agent.session.id, { ...state, anchorTokens: this.actualContextTokens(agent), reanchor: false })
  }

  consume(agent: Agent | undefined): void {
    if (agent === undefined) return
    const state = this.stateOf(agent.session.id)
    if (state === undefined) return
    this.save(agent.session.id, { ...state, pending: false, reanchor: true, interrupted: [] })
  }

  /**
   * Consume the checkpoint and atomically take ownership of its pending calls.
   * Returns an empty list when another notify/replay already took them.
   */
  takeInterrupted(agent: Agent | undefined): readonly InterruptedToolCall[] {
    if (agent === undefined) return []
    const state = this.stateOf(agent.session.id)
    if (state === undefined) return []
    const calls = state.interrupted
    this.save(agent.session.id, { ...state, pending: false, reanchor: true, interrupted: [] })
    return calls
  }

  /**
   * Execute guarded calls after their notify succeeded. Uses the host's full
   * tool pipeline (policy, other guards, parameter validation, implementation,
   * result projection) without log so no synthetic assistant/tool pairing is
   * injected into model history. Results are returned for the notify result.
   */
  replay(agent: Agent, calls: readonly InterruptedToolCall[], signal: AbortSignal): Promise<ReplayResult> {
    const previous = this.replayChains.get(agent.session.id) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(() => this.runReplay(agent, calls, signal))
    this.replayChains.set(agent.session.id, next)
    void next.finally(() => {
      if (this.replayChains.get(agent.session.id) === next) this.replayChains.delete(agent.session.id)
    })
    return next
  }

  private async runReplay(agent: Agent, calls: readonly InterruptedToolCall[], signal: AbortSignal): Promise<ReplayResult> {
    const outcomes: ReplayOutcome[] = []
    const additionalContexts: UserMessage[] = []
    let concluded = false
    for (const call of calls) {
      if (signal.aborted) {
        outcomes.push(this.abortedOutcome(call))
        continue
      }
      const callId = ToolCallId(`arch-team-replay-${agent.session.id}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
      this.replayCallIds.add(callId)
      try {
        const batch = await this.ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: callId,
            name: call.name,
            arguments: JSON.stringify(call.arguments) ?? String(call.arguments),
          }],
          signal,
          agent,
        })
        const result = batch.results[0]
        if (result !== undefined) outcomes.push(this.outcomeOf(call, result.result))
        concluded ||= batch.concluded
        additionalContexts.push(...batch.additionalContexts)
      } catch (error) {
        outcomes.push({
          name: call.name,
          arguments: JSON.stringify(call.arguments) ?? String(call.arguments),
          isError: true,
          content: [{ type: 'text', text: `重放失败：${error instanceof Error ? error.message : String(error)}` }],
          error: error instanceof Error ? error.message : String(error),
        })
      } finally {
        this.replayCallIds.delete(String(callId))
      }
    }
    return { outcomes, concluded, additionalContexts }
  }

  private abortedOutcome(call: InterruptedToolCall): ReplayOutcome {
    const error = '重放前已取消，未执行'
    return {
      name: call.name,
      arguments: JSON.stringify(call.arguments) ?? String(call.arguments),
      isError: true,
      content: [{ type: 'text', text: `Error: ${error}` }],
      error,
    }
  }

  private outcomeOf(call: InterruptedToolCall, result: ToolExecutionResult): ReplayOutcome {
    const text = result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
    return {
      name: call.name,
      arguments: JSON.stringify(call.arguments) ?? String(call.arguments),
      isError: result.isError,
      content: [{ type: 'text', text }],
      ...result.isError ? { error: result.error.message } : {},
    }
  }

  interruptedOf(agent: Agent | undefined): readonly InterruptedToolCall[] {
    return agent === undefined ? [] : [...(this.stateOf(agent.session.id)?.interrupted ?? [])]
  }



  guard(execution: Readonly<ToolExecution>): string | undefined {
    const agent = execution.agent
    if (agent === undefined) return undefined
    if (this.replayCallIds.has(String(execution.callId))) return undefined
    const role = roleForPreset(this.ctx.agentPresets.composedPreset(agent.ctx))
    const notifyTool = notifyToolFor(role)
    if (notifyTool === undefined || execution.name === notifyTool) return undefined
    const state = this.stateOf(agent.session.id)
    if (state?.pending !== true) return undefined
    this.save(agent.session.id, {
      ...state,
      interrupted: [...state.interrupted, { name: execution.name, arguments: execution.arguments }],
    })
    const target = role === 'commander' ? 'notify_architect' : 'notify_commander'
    return `上下文增长已达到检查点。先调用 ${target}，总结最近一次 ${target} 工具结果之后的执行情况。goal 写这段原本要完成什么，status 写实际完成了什么、还剩什么和有哪些限制；本次被拦截的工具调用会在汇报后继续。`
  }
}
