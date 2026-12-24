import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { assembleContextFor, type Agent, type ModelSelection, type PreStepDecision } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-token-meter'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import type {} from '@deepseek-ai/dsh-user-questions'
import { appendUserDisplay } from '../architect-terminal.ts'
import {
  CACHE_GUARD_LABEL_COMPACT,
  CACHE_GUARD_LABEL_STOP,
  CACHE_GUARD_QUESTION_ID,
  formatCacheGuardDetail,
} from '../cache-guard-contract.ts'
import type { ArchitectCompactionPreview } from '../compaction/engine.ts'
import type { Role } from '../roles.ts'

interface Fingerprint {
  readonly hash: string
  readonly config: string
  readonly system: string
  readonly tools: string
  readonly toolHistory: string
}

interface PreviewableCompaction {
  previewCompactNow?(agent: Agent): ArchitectCompactionPreview | null
}

interface GuardInput {
  readonly agent: Agent
  readonly role: Role | undefined
  readonly step: number
  readonly messages: readonly UserMessage[]
  readonly selection: Readonly<ModelSelection>
  readonly decision: PreStepDecision
  readonly signal: AbortSignal
}

interface CommandExecution {
  readonly result: {
    readonly kind: 'success' | 'error'
    readonly text?: string
    readonly cancelled?: boolean
  }
}

const CACHE_COMPACT_MAX_ATTEMPTS = 5
const OFFICIAL_COMPACT_CANCELLED_TEXT = 'Compaction cancelled.'

function compactionWasCancelled(execution: CommandExecution): boolean {
  return execution.result.cancelled === true
    || execution.result.text === OFFICIAL_COMPACT_CANCELLED_TEXT
}

interface CommandExecutor {
  execute(
    agent: Agent,
    line: string,
    attachments: readonly unknown[],
    signal: AbortSignal,
  ): Promise<CommandExecution | undefined>
}

function stableJson(value: unknown): string {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) throw new Error('cache fingerprint value is not JSON-serializable')
  return serialized
}

function hashOf(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex')
}

function orderedTools<T extends { readonly name: string }>(tools: readonly T[]): T[] {
  return [...tools].sort((left, right) => left.name.localeCompare(right.name))
}

function textOfSystemEvent(event: ReturnType<Agent['session']['eventAt']>): string | undefined {
  if (event?.type !== 'system/message') return undefined
  return event.data.message.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
}

function latestSystemText(agent: Agent): string {
  const events = agent.session.surface.nodes.toReversed()
  for (const seq of events) {
    const text = textOfSystemEvent(agent.session.eventAt(seq))
    if (text !== undefined) return text
  }
  return ''
}

function fingerprintOf(input: {
  readonly config: unknown
  readonly system: string
  readonly tools: unknown
  readonly toolHistory: unknown
}): Fingerprint {
  const config = stableJson(input.config)
  const tools = stableJson(input.tools)
  const toolHistory = stableJson(input.toolHistory)
  return {
    hash: hashOf({ config, system: input.system, tools, toolHistory }),
    config,
    system: input.system,
    tools,
    toolHistory,
  }
}

function sessionFingerprint(agent: Agent): Fingerprint | undefined {
  const header = agent.session.requestHeader()
  if (header === undefined) return undefined
  return fingerprintOf({
    config: {
      provider: header.config.provider,
      model: header.config.model,
      reasoningEffort: header.config.reasoningEffort,
      maxTokens: header.config.maxTokens,
    },
    system: latestSystemText(agent),
    tools: orderedTools(header.tools ?? []),
    toolHistory: agent.session.toolHistory(),
  })
}

function changeReasons(previous: Fingerprint, current: Fingerprint): string[] {
  const reasons: string[] = []
  if (previous.config !== current.config) reasons.push('模型或推理配置')
  if (previous.system !== current.system) reasons.push('架构师提示词')
  if (previous.tools !== current.tools) reasons.push('工具定义')
  if (previous.toolHistory !== current.toolHistory) reasons.push('工具历史')
  return reasons
}

function restoreTextOf(messages: readonly UserMessage[]): string {
  return messages
    .filter(message => message.source.kind === 'user')
    .map(message => message.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join(''))
    .filter(text => text !== '')
    .join('\n\n')
}

function formatTokenCount(value: number): string {
  if (value < 1_000) return String(value)
  if (value < 1_000_000) return `${Math.round(value / 100) / 10}K`
  return `${Math.round(value / 100_000) / 10}M`
}

export class CacheGuard {
  private readonly baselines = new WeakMap<Agent, Fingerprint>()

  constructor(
    private readonly ctx: Context,
    private readonly replayTokens: (session: Agent['session']) => number,
    private readonly silentMode: (sessionId: string) => boolean,
  ) {}

  async guard(input: GuardInput): Promise<PreStepDecision> {
    if (input.role !== 'architect'
      || input.step !== 1
      || input.decision.kind !== 'enter') {
      return input.decision
    }

    const current = await this.currentFingerprint(input.agent, input.selection, input.signal)
    const previous = this.baselines.get(input.agent) ?? sessionFingerprint(input.agent)
    if (previous === undefined) {
      this.baselines.set(input.agent, current)
      return input.decision
    }
    if (previous.hash === current.hash) return input.decision

    const preview = this.previewCompaction(input.agent)
    if (preview === null || preview.shadowedTokenCount <= 0) {
      this.baselines.set(input.agent, current)
      return input.decision
    }
    if (this.silentMode(input.agent.id)) {
      this.baselines.set(input.agent, current)
      this.deferCompaction(input.agent, input.messages)
      return { kind: 'reject' }
    }
    const reasons = changeReasons(previous, current)
    const contextTokens = this.actualContextTokens(input.agent)
    const contextSummary = contextTokens === undefined
      ? ''
      : `当前上下文 ${formatTokenCount(contextTokens)}，`
        + `本次需压缩 ${formatTokenCount(preview.shadowedTokenCount)}。`
    const answer = await this.ctx.userQuestions.ask({
      agent: input.agent,
      signal: input.signal,
      questions: [{
        id: CACHE_GUARD_QUESTION_ID,
        header: '缓存可能失效',
        question: `架构师的请求前缀发生变化（${reasons.join('、')}），现有缓存可能无法复用。`
          + `${contextSummary}是否先压缩当前上下文？`,
        detail: formatCacheGuardDetail(restoreTextOf(input.messages)),
        options: [
          {
            label: CACHE_GUARD_LABEL_COMPACT,
            description: '先压缩架构师上下文，压缩成功后再开始本次 turn。',
          },
          {
            label: CACHE_GUARD_LABEL_STOP,
            description: '停止本次操作，并把输入还原到输入框。',
          },
        ],
      }],
    })
    const selected = answer.answers.find(item => item.id === CACHE_GUARD_QUESTION_ID)?.selected[0]
    if (selected === undefined) {
      this.baselines.set(input.agent, current)
      return input.decision
    }
    if (selected === CACHE_GUARD_LABEL_STOP) {
      return { kind: 'reject' }
    }
    if (selected !== CACHE_GUARD_LABEL_COMPACT) {
      throw new Error(`缓存前缀选择无效：${String(selected)}`)
    }

    this.baselines.set(input.agent, current)
    this.deferCompaction(input.agent, input.messages)
    return { kind: 'reject' }
  }

  private actualContextTokens(agent: Agent): number | undefined {
    const pressureTokens = this.ctx.tokenMeter.contextPressure(agent.session).pressureTokens
    if (pressureTokens === undefined) return undefined
    return pressureTokens + this.replayTokens(agent.session)
  }

  private previewCompaction(agent: Agent): ArchitectCompactionPreview | null {
    const compaction = this.ctx.agentPresets.serviceFor(agent, 'compaction') as unknown as
      | PreviewableCompaction
      | undefined
    if (compaction === undefined) {
      throw new Error('架构师当前没有可用于缓存预检的压缩服务')
    }
    if (typeof compaction.previewCompactNow !== 'function') {
      throw new Error('架构师当前压缩服务不支持缓存预检')
    }
    return compaction.previewCompactNow(agent)
  }

  private async currentFingerprint(
    agent: Agent,
    selection: Readonly<ModelSelection>,
    signal: AbortSignal,
  ): Promise<Fingerprint> {
    const toolStep = ToolStep.capture(agent.ctx.tools, agent)
    const assembly = await agent.ctx.systemPrompt.assemble({
      ...assembleContextFor(agent, signal),
      modelSelection: selection,
      toolStep,
    })
    return fingerprintOf({
      config: {
        provider: selection.provider,
        model: selection.model,
        reasoningEffort: selection.reasoningEffort,
        maxTokens: agent.session.requestHeader()?.config.maxTokens,
      },
      system: renderPrompt(assembly),
      tools: orderedTools(assembly.tools),
      toolHistory: agent.session.toolHistory(),
    })
  }

  private deferCompaction(agent: Agent, messages: readonly UserMessage[]): void {
    void (async () => {
      let commands: CommandExecutor | undefined
      try {
        await agent.whenIdle()
        commands = this.ctx.get('commands') as CommandExecutor | undefined
        if (commands === undefined) {
          throw new Error('架构师当前没有可用的命令服务')
        }
        let attempts = 0
        let lastError = ''
        let compacted = false
        while (attempts < CACHE_COMPACT_MAX_ATTEMPTS) {
          attempts += 1
          let execution: CommandExecution | undefined
          try {
            execution = await commands.execute(
              agent,
              '/compact',
              [],
              new AbortController().signal,
            )
          } catch (error) {
            lastError = error instanceof Error ? error.message : String(error)
            continue
          }
          if (execution === undefined) {
            throw new Error('架构师当前没有可执行的 /compact 命令')
          }
          if (execution.result.kind === 'error') {
            if (compactionWasCancelled(execution)) {
              throw new Error('缓存前缀压缩已取消')
            }
            lastError = execution.result.text ?? '/compact 失败'
            continue
          }
          compacted = true
          break
        }
        if (!compacted) throw new Error(`已尝试 ${CACHE_COMPACT_MAX_ATTEMPTS} 次；最后原因：${lastError}`)
        try {
          this.requeue(agent, messages)
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error)
          throw new Error(`压缩成功，但原输入重排失败：${text}`)
        }
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error)
        appendUserDisplay(
          agent,
          this.ctx.agents.turnBoundaryOf(agent.session).lastTurn,
          `缓存前缀压缩失败：${text}`,
        )
      }
    })()
  }

  private requeue(agent: Agent, messages: readonly UserMessage[]): void {
    const [first, ...rest] = messages
    if (first === undefined) return
    agent.send(first, 'next-turn', true)
    for (const message of rest) agent.send(message, 'next-turn', false)
  }
}
