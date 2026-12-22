import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { StateStore } from '../state/store.ts'
import type { CheckpointState } from '../state/schema.ts'
import type {} from '@deepseek-ai/dsh-token-meter'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { roleForPreset } from '../roles.ts'
import { replayContextTokensThrough } from './replay-context.ts'

export const CONTEXT_GROWTH_LIMIT = 24_000
export const COMMANDER_CONTEXT_GROWTH_LIMIT = 12_000

export interface InterruptedToolCall {
  readonly name: string
  readonly arguments: unknown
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

  interruptedOf(agent: Agent | undefined): readonly InterruptedToolCall[] {
    return agent === undefined ? [] : [...(this.stateOf(agent.session.id)?.interrupted ?? [])]
  }



  guard(execution: Readonly<ToolExecution>): string | undefined {
    const agent = execution.agent
    if (agent === undefined) return undefined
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
