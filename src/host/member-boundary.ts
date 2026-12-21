import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { assembleContextFor, type Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-compaction'
import { createAssistantMessage, createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import type { ContextCheckpoint } from './context-checkpoint.ts'
import { roleForPreset, type Role } from '../roles.ts'

const BOUNDARY_ARGS = JSON.stringify({
  goal: '上下文边界',
  status: '从这里之后开始下一次总结',
})

const BOUNDARY_RESULT: Readonly<Record<'notify_commander' | 'notify_architect', string>> = {
  notify_commander: '上下文边界。从这里开始留出下一次 notify_commander 的总结范围。',
  notify_architect: '上下文边界。从这里开始留出下一次 notify_architect 的总结范围。',
}

function boundaryToolFor(role: Role | undefined): 'notify_commander' | 'notify_architect' | undefined {
  if (role === 'commander') return 'notify_architect'
  if (role === 'explorer' || role === 'searcher' || role === 'executor' || role === 'reviewer' || role === 'operator') {
    return 'notify_commander'
  }
  return undefined
}

/** Injects a fake phase-notification call pair for a fresh session and after each successful compaction. */
export class MemberBoundary {
  private readonly pending = new WeakSet<Agent>()

  constructor(
    private readonly ctx: Pick<Context, 'logger' | 'agentPresets'>,
    private readonly checkpoint: ContextCheckpoint,
  ) {}

  install(agent: Agent, options: { readonly freshSession?: boolean } = {}): () => void {
    if (options.freshSession === true) this.pending.add(agent)
    const stopCompaction = agent.ctx.on('session/event', (session, event) => {
      if (session !== agent.session
        || event.type !== 'compaction/end'
        || event.data.error !== undefined) return
      this.pending.add(agent)
    })
    const stopRequest = agent.ctx.on('agent/request', async (payload, next) => {
      const config = await next()
      if (payload.agent === agent) {
        await this.inject(
          agent,
          payload.turn,
          payload.step,
          config.provider,
          config.model,
          payload.signal,
        )
      }
      return config
    }, { prepend: true })
    return () => {
      stopRequest()
      stopCompaction()
      this.pending.delete(agent)
    }
  }

  private async inject(
    agent: Agent,
    turn: number,
    step: number,
    provider: string,
    model: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.pending.has(agent)) return
    const composed = this.ctx.agentPresets.composedPreset(agent.ctx)
    const toolName = boundaryToolFor(roleForPreset(composed ?? undefined))
    if (toolName === undefined) {
      this.pending.delete(agent)
      return
    }
    if (provider === '' || model === '') {
      throw new Error(`Session ${agent.id}: cannot inject ${toolName} boundary without a model route`)
    }
    await this.commitSystemHead(agent, turn, step, signal)

    const callId = ToolCallId(`arch-team-boundary-${randomUUID()}`)
    const assistant = createAssistantMessage({
      content: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: BOUNDARY_ARGS,
      }],
      source: { provider, model },
    })
    const result = createToolResultMessage({
      callId,
      content: [{ type: 'text', text: BOUNDARY_RESULT[toolName] }],
      isError: false,
    })

    agent.session.append('assistant/message', {
      turn,
      step,
      message: assistant,
      stream: [],
    }, { surfaceOp: 'append' })
    const call = agent.session.append('tool/call', {
      turn,
      step,
      callId,
      name: toolName,
      arguments: BOUNDARY_ARGS,
    })
    agent.session.append('tool/result', {
      turn,
      step,
      message: result,
    }, {
      surfaceOp: 'append',
      sourceEventSeqs: [call.seq],
    })

    this.pending.delete(agent)
    this.checkpoint.resetAnchor(agent)
    this.ctx.logger.info(`arch-team injected ${toolName} boundary: session=${agent.id} turn=${turn} step=${step}`)
  }

  private async commitSystemHead(
    agent: Agent,
    turn: number,
    step: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (agent.session.surface.systemNodes.length > 0) return
    if (agent.session.surface.nodes.length > 0) {
      throw new Error(`Session ${agent.id}: cannot commit a protected system head after surface content already exists`)
    }
    const selection = agent.model.current()
    if (selection === undefined) {
      throw new Error(`Session ${agent.id}: cannot commit system prompt without a model selection`)
    }
    const assembly = await agent.ctx.systemPrompt.assemble({
      ...assembleContextFor(agent, signal),
      modelSelection: selection,
      toolStep: ToolStep.capture(agent.ctx.tools, agent),
    })
    for (const update of assembly.systemUpdates(false)) {
      agent.session.append('system/message', {
        turn,
        step,
        message: update.message,
      }, update.intent)
    }
    if (agent.session.surface.systemNodes.length === 0) {
      throw new Error(`Session ${agent.id}: system prompt did not commit a protected surface head`)
    }
  }
}
