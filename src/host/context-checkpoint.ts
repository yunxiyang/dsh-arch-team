import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-token-meter'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { roleForPreset } from '../roles.ts'

export const CONTEXT_GROWTH_LIMIT = 24_000

export interface InterruptedToolCall {
  readonly name: string
  readonly arguments: unknown
}

interface CheckpointState {
  readonly turn: number
  anchorTokens: number
  pending: boolean
  reanchor: boolean
  interrupted: InterruptedToolCall[]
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
  private readonly states = new WeakMap<Agent, CheckpointState>()

  constructor(private readonly ctx: Pick<Context, 'agentPresets' | 'tokenMeter' | 'tools'>) {}

  installGuard(): () => void {
    return this.ctx.tools.guard(execution => this.guard(execution))
  }

  observe(agent: Agent, turn: number, step: number): void {
    const totalTokens = this.ctx.tokenMeter.measure(agent.session).totalTokens
    const previous = this.states.get(agent)
    if (previous === undefined || previous.turn !== turn) {
      this.states.set(agent, {
        turn,
        anchorTokens: totalTokens,
        pending: false,
        reanchor: false,
        interrupted: [],
      })
      return
    }

    if (previous.reanchor) {
      previous.anchorTokens = totalTokens
      previous.reanchor = false
      return
    }
    if (previous.pending || step <= 1) return
    if (totalTokens - previous.anchorTokens < CONTEXT_GROWTH_LIMIT) return
    previous.pending = true
  }

  pendingOf(agent: Agent | undefined): boolean {
    return agent !== undefined && this.states.get(agent)?.pending === true
  }

  resetAnchor(agent: Agent | undefined): void {
    if (agent === undefined) return
    const state = this.states.get(agent)
    if (state === undefined) return
    state.anchorTokens = this.ctx.tokenMeter.measure(agent.session).totalTokens
    state.reanchor = false
  }

  consume(agent: Agent | undefined): void {
    if (agent === undefined) return
    const state = this.states.get(agent)
    if (state === undefined) return
    state.pending = false
    state.reanchor = true
    state.interrupted.length = 0
  }

  interruptedOf(agent: Agent | undefined): readonly InterruptedToolCall[] {
    return agent === undefined ? [] : [...(this.states.get(agent)?.interrupted ?? [])]
  }

  guard(execution: Readonly<ToolExecution>): string | undefined {
    const agent = execution.agent
    if (agent === undefined) return undefined
    const role = roleForPreset(this.ctx.agentPresets.composedPreset(agent.ctx))
    const notifyTool = notifyToolFor(role)
    if (notifyTool === undefined || execution.name === notifyTool) return undefined
    const state = this.states.get(agent)
    if (state?.pending !== true) return undefined
    state.interrupted.push({
      name: execution.name,
      arguments: execution.arguments,
    })
    const target = role === 'commander' ? 'notify_architect' : 'notify_commander'
    return `上下文增长已达到检查点。先调用 ${target}，总结最近一次 ${target} 工具结果之后的执行情况。goal 写这段原本要完成什么，status 写实际完成了什么、还剩什么和有哪些限制；本次被拦截的工具调用会在汇报后继续。`
  }
}
