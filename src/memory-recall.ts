import { performance } from 'node:perf_hooks'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  BlockAssembler,
  LlmError,
  ReasoningEffortId,
  createUserMessage,
  type ContentBlock,
  type GenerateOptions,
  type Message,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId, deriveEventMessage, type SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import { ArchitectMemoryStore, defaultDatabasePath, type ResolvedMemoryRef } from './compaction/store.ts'
import { memoryExtractionPrompt, parseMemoryExtraction, type MemoryExtractionSegment } from './compaction/prompts.ts'
import { projectedModelSelection } from './host/ledger-state.ts'
import { prepareSessionMemory } from './compaction/prepare.ts'
import {
  appendRecallLog,
  type RecallFailureCode,
  type RecallFailureStage,
  type RecallLogFailure,
  type RecallLogOptions,
  type RecallLogRecord,
  type RecallLogResult,
} from './recall-log.ts'

export const MEMORY_RECALL_MAX_TOKENS = 12 * 1024

interface RecallDiagnostics {
  stage: RecallFailureStage
  code?: RecallFailureCode | undefined
}

function beginStage(diagnostics: RecallDiagnostics | undefined, stage: RecallFailureStage): void {
  if (diagnostics === undefined) return
  diagnostics.stage = stage
  diagnostics.code = undefined
}

function markFailure(
  diagnostics: RecallDiagnostics | undefined,
  stage: RecallFailureStage,
  code: RecallFailureCode,
): void {
  if (diagnostics === undefined) return
  diagnostics.stage = stage
  diagnostics.code = code
}
export interface MemoryRecallInput { readonly question: string; readonly memories: readonly MemoryRecallItem[] }

export interface MemoryRecallItem { readonly ref: string; readonly content: string }

export interface TeamBinding { readonly state: string; readonly members: { readonly commander?: { readonly childId: string } } }

export interface MemoryRecallLlm {
  readonly provider: string
  readonly model: string
  readonly stream: (options: GenerateOptions) => AsyncIterable<StreamChunk>
}
export interface MemoryRecallSegment extends MemoryExtractionSegment { readonly sliceNumber: number; readonly text: string }
export interface MemoryRecallSlice {
  readonly sliceNumber: number
  readonly memoryRefs: readonly string[]
  readonly records: readonly string[]
}
export interface MemoryRecallResult {
  readonly text: string
  readonly tokenCount: number
  readonly truncated: boolean
  readonly stopReason: 'complete' | 'limit'
  readonly irrelevantRefs: readonly string[]
  readonly unprocessedRefs: readonly string[]
  readonly omittedAfter?: { readonly ref: string; readonly sliceNumber: number }
  readonly slices: readonly { readonly sliceNumber: number; readonly refs: readonly string[] }[]
}

function estimateTokens(text: string): number { return Math.ceil(text.length / 2) }
function assertFinish(assembler: BlockAssembler, diagnostics?: RecallDiagnostics): void {
  const finish = assembler.finish
  if (finish.kind === 'error' || finish.kind === 'aborted') {
    markFailure(diagnostics, 'extract', 'extraction_failed')
    throw LlmError.fromFailure(finish.failure)
  }
  if (finish.kind === 'max-tokens') {
    markFailure(diagnostics, 'extract', 'extraction_max_tokens')
    throw new Error('memory extraction output reached max tokens')
  }
}
async function callExtraction(llm: MemoryRecallLlm, agent: Agent, prompt: string, signal: AbortSignal, diagnostics?: RecallDiagnostics): Promise<string> {
  const assembler = new BlockAssembler()
  for await (const chunk of llm.stream({
    provider: llm.provider, model: llm.model,
    messages: [createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } })],
    maxTokens: MEMORY_RECALL_MAX_TOKENS, reasoningEffort: ReasoningEffortId('off'), sessionId: agent.session.id,
    purpose: 'compaction', signal,
  })) {
    signal.throwIfAborted()
    assembler.push(chunk)
  }
  signal.throwIfAborted()
  assertFinish(assembler, diagnostics)
  const raw = assembler.blocks().filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text).join('')
  if (raw.trim() === '') {
    markFailure(diagnostics, 'extract', 'extraction_empty_output')
    throw new Error('memory extraction model returned no text')
  }
  return raw
}
function groupedSlices(refs: readonly ResolvedMemoryRef[]): ResolvedMemoryRef[][] {
  const grouped = new Map<number, ResolvedMemoryRef[]>()
  for (const ref of refs) grouped.set(ref.sliceNumber, [...(grouped.get(ref.sliceNumber) ?? []), ref])
  return [...grouped.entries()].sort(([left], [right]) => left - right).map(([, group]) => group)
}
function formatSegments(segments: readonly MemoryRecallSegment[]): string {
  return segments.map(segment => {
    const range = segment.fromSeq === segment.throughSeq
      ? `seq ${segment.fromSeq}`
      : `seq ${segment.fromSeq}–${segment.throughSeq}`
    return [`[原文]`, range, segment.text, ...segment.refs.map(ref => `[对应记忆] ${ref}`)].join('\n')
  }).join('\n\n')
}
function sourceMetadata(source: Message['source']): Record<string, unknown> {
  const metadata = { ...(source as unknown as Record<string, unknown>) }
  delete metadata.replayState
  delete metadata.notifications
  return metadata
}

function sourceRecord(event: SessionEvent): Record<string, unknown> | null {
  if (event.type === 'tool/call') {
    return {
      seq: Number(event.seq),
      type: event.type,
      callId: event.data.callId,
      name: event.data.name,
      arguments: event.data.arguments,
    }
  }
  if (event.type !== 'user/message' && event.type !== 'assistant/message' && event.type !== 'tool/result') {
    return null
  }
  const message = deriveEventMessage(event)
  if (message === null) return null
  const content = message.content.filter(block => block.type !== 'reasoning' && block.type !== 'tool-call')
  if (content.length === 0) return null
  return {
    seq: Number(event.seq),
    type: event.type,
    role: message.role,
    source: sourceMetadata(message.source),
    content,
    ...(message.role === 'tool' ? { toolCallId: message.toolCallId, isError: message.isError } : {}),
  }
}

function sliceSourceText(events: readonly SessionEvent[], startSeq: number, endSeq: number): string {
  const records: string[] = []
  for (const event of events) {
    if (Number(event.seq) < startSeq || Number(event.seq) > endSeq) continue
    const record = sourceRecord(event)
    if (record !== null) records.push(JSON.stringify(record))
  }
  return records.join('\n')
}

function materialExcerpt(sourceMaterial: string, fromSeq: number, throughSeq: number): string {
  const records = sourceMaterial.split('\n').filter(line => line.trim() !== '').filter(line => {
    const record: unknown = JSON.parse(line)
    if (record === null || typeof record !== 'object' || Array.isArray(record)
      || typeof (record as { seq?: unknown }).seq !== 'number') {
      throw new Error('memory recall source record is malformed')
    }
    const seq = (record as { seq: number }).seq
    return seq >= fromSeq && seq <= throughSeq
  })
  if (records.length === 0) throw new Error(`memory recall range seq ${fromSeq}–${throughSeq} contains no source records`)
  return records.join('\n')
}
export class MemoryRecall {
  private readonly stores = new Map<string, ArchitectMemoryStore>()
  constructor(private readonly ctx: Context, private readonly databasePath: (sessionId: string) => string = defaultDatabasePath) {}

  async prepare(session: { readonly sessionId: string; readonly agent?: Agent | undefined }): Promise<void> {
    if (session.agent?.session !== undefined) {
      await prepareSessionMemory(session.agent.session, { databasePath: this.databasePath })
    }
  }
  async recall(session: { readonly sessionId: string; readonly agent: Agent }, input: MemoryRecallInput, llm: MemoryRecallLlm, signal: AbortSignal, diagnostics?: RecallDiagnostics): Promise<MemoryRecallResult> {
    beginStage(diagnostics, 'validate')
    if (input.question.trim() === '') {
      markFailure(diagnostics, 'validate', 'invalid_input')
      throw new Error('memory recall question is empty')
    }
    const memoryByRef = new Map<string, MemoryRecallItem>()
    for (const item of input.memories) {
      const ref = item.ref.trim()
      const content = item.content.trim()
      if (ref === '') {
        markFailure(diagnostics, 'validate', 'invalid_input')
        throw new Error('memory recall ref is empty')
      }
      if (content === '') {
        markFailure(diagnostics, 'validate', 'invalid_input')
        throw new Error(`memory recall content for ${ref} is empty`)
      }
      const previous = memoryByRef.get(ref)
      if (previous !== undefined && previous.content !== content) {
        markFailure(diagnostics, 'validate', 'invalid_input')
        throw new Error(`memory recall content for ${ref} is duplicated with different text`)
      }
      memoryByRef.set(ref, { ref, content })
    }
    const uniqueRefs = [...memoryByRef.keys()]
    if (uniqueRefs.length === 0) {
      markFailure(diagnostics, 'validate', 'invalid_input')
      throw new Error('memory recall is empty')
    }
    await this.prepare(session)
    beginStage(diagnostics, 'read')
    let store: ArchitectMemoryStore
    try {
      store = this.store(session.sessionId)
    } catch (error) {
      markFailure(diagnostics, 'read', 'memory_reference_unavailable')
      throw error
    }
    let resolved: ResolvedMemoryRef[]
    try {
      resolved = store.resolveMemoryRefs(uniqueRefs)
    } catch (error) {
      markFailure(diagnostics, 'read', 'memory_reference_unavailable')
      throw error
    }
    beginStage(diagnostics, 'validate')
    for (const item of resolved) {
      const suppliedText = memoryByRef.get(item.ref)?.content.trim()
      const expected = item.memory.statement.trim()
      const suppliedBody = suppliedText?.startsWith(`${item.ref} `)
        ? suppliedText.slice(item.ref.length + 1).trim()
        : suppliedText
      if (suppliedBody === expected) continue
      markFailure(diagnostics, 'validate', 'memory_content_mismatch')
      throw new Error(
        `召回工具实现有问题：记忆编号 ${item.ref} 对应的数据库记忆内容与传入内容不一致。请通知用户修改工具；继续重试会持续失败。`,
      )
    }
    const requestedRefs = resolved.map(ref => ref.ref)
    const groups = groupedSlices(resolved)
    const segments: MemoryRecallSegment[] = []
    const irrelevantRefs = new Set<string>()
    const processedSlices: Array<{ sliceNumber: number; refs: readonly string[] }> = []
    for (const group of groups) {
      signal.throwIfAborted()
      const sliceNumber = group[0]!.sliceNumber
      beginStage(diagnostics, 'read')
      let range: ReturnType<ArchitectMemoryStore['compactionSegmentForSlice']>
      try {
        range = store.compactionSegmentForSlice(sliceNumber)
      } catch (error) {
        markFailure(diagnostics, 'read', 'memory_slice_unavailable')
        throw error
      }
      let sourceText: string
      try {
        sourceText = await this.sliceSource(session.sessionId, range.startSeq, range.endSeq, signal)
      } catch (error) {
        markFailure(diagnostics, 'read', 'source_unavailable')
        throw error
      }
      const prompt = memoryExtractionPrompt({
        question: input.question,
        sliceNumber,
        selectedRefs: group.map(ref => ref.ref),
        memoryText: group.map(ref => `- ${ref.ref} ${memoryByRef.get(ref.ref)!.content}`).join('\n'),
        sourceText,
      })
      beginStage(diagnostics, 'extract')
      let raw: string
      try {
        raw = await callExtraction(llm, session.agent, prompt, signal, diagnostics)
      } catch (error) {
        if (diagnostics !== undefined && (diagnostics.stage !== 'extract' || diagnostics.code === undefined)) {
          markFailure(diagnostics, 'extract', 'extraction_failed')
        }
        throw error
      }
      beginStage(diagnostics, 'parse')
      let parsed: ReturnType<typeof parseMemoryExtraction>
      try {
        parsed = parseMemoryExtraction(raw, sliceNumber, group.map(ref => ref.ref))
      } catch (error) {
        markFailure(
          diagnostics,
          'parse',
          error instanceof Error && error.message.startsWith('memory extraction did not handle refs:')
            ? 'unhandled_references'
            : 'invalid_extraction_output',
        )
        throw error
      }
      for (const ref of parsed.irrelevantRefs) irrelevantRefs.add(ref)
      for (const candidate of parsed.segments) {
        beginStage(diagnostics, 'read')
        let excerpt: string
        try {
          excerpt = materialExcerpt(sourceText, candidate.fromSeq, candidate.throughSeq)
        } catch (error) {
          markFailure(diagnostics, 'read', 'source_unavailable')
          throw error
        }
        const segment = {
          ...candidate,
          sliceNumber,
          text: excerpt,
        }
        const text = formatSegments([...segments, segment])
        if (estimateTokens(text) > MEMORY_RECALL_MAX_TOKENS) {
          const clipped = { ...segment, text: segment.text.slice(0, MEMORY_RECALL_MAX_TOKENS * 2) }
          const included = [...segments, clipped]
          const finalText = formatSegments(included)
          const handledRefs = new Set([...included.flatMap(item => item.refs), ...irrelevantRefs])
          return { text: finalText, tokenCount: estimateTokens(finalText), truncated: true, stopReason: 'limit', irrelevantRefs: [...irrelevantRefs],
            unprocessedRefs: requestedRefs.filter(ref => !handledRefs.has(ref)),
            omittedAfter: { ref: segment.refs.at(-1) ?? `S${sliceNumber}M1`, sliceNumber }, slices: processedSlices }
        }
        segments.push(segment)
      }
      processedSlices.push({ sliceNumber, refs: group.map(ref => ref.ref) })
    }
    const text = formatSegments(segments)
    return { text, tokenCount: estimateTokens(text), truncated: false, stopReason: 'complete', irrelevantRefs: [...irrelevantRefs], unprocessedRefs: [], slices: processedSlices }
  }
  private store(sessionId: string): ArchitectMemoryStore {
    const existing = this.stores.get(sessionId)
    if (existing !== undefined) return existing
    const opened = new ArchitectMemoryStore(sessionId, this.databasePath(sessionId))
    this.stores.set(sessionId, opened)
    return opened
  }
  private async sliceSource(sessionId: string, startSeq: number, endSeq: number, signal: AbortSignal): Promise<string> {
    using observation = await this.ctx.sessionQuery.observeSession(SessionId(sessionId), { signal })
    return sliceSourceText(observation.events, startSeq, endSeq)
  }
}

function routedTarget(agent: Agent): { provider: string; model: string } {
  const selected = agent.model.current()
  const header = agent.session.requestHeader()
  const provider = selected?.provider ?? header?.config.provider ?? agent.options.provider
  const model = selected?.model ?? header?.config.model ?? agent.options.model
  if (!provider || !model || !agent.session.header.parentSession) throw new Error(`Session ${agent.id}: bound commander has no model route`)
  return { provider, model }
}
async function commanderTarget(ctx: Context, architect: Agent, team: TeamBinding): Promise<{ provider: string; model: string; id: SessionId }> {
  const commander = team.state === 'ready' ? team.members.commander : undefined
  if (commander === undefined) throw new Error(`Session ${architect.id}: architect has no bound commander`)
  const id = SessionId(commander.childId)
  const live = ctx.agents.get(id)
  if (live !== undefined) return { ...routedTarget(live), id }
  using observation = await ctx.sessionQuery.observeSession(id, { projectionMode: 'all' })
  const projected = projectedModelSelection(observation.projections?.values)
  if (projected === undefined) throw new Error(`Session ${commander.childId}: commander has no persisted model selection`)
  return { provider: projected.provider, model: projected.model, id }
}
export function recallToolDefinition() {
  return {
    name: 'recall_memory',
    description: [
      '主动回忆过去的交流、工作中与当前问题相关的历史原文。',
      '当你在理解用户意图、考虑方案、做出判断、安排工作或审视团队交回的结果时联想到相关记忆，且需要确认当时的具体要求、约束、决定、决策依据或执行细节，就根据自己想回忆的问题，从 <architect-memory> 中选择一条或多条相关记忆调用本工具；不要没有明确目的地大量召回。',
      'memories 的每一项对应 <architect-memory> 中的一条记忆：例如记忆行是 `- S1M2 用户与架构师讨论并确定了记忆压缩方案。`，ref 填 `S1M2`，content 填去掉列表符号和编号后的完整正文 `用户与架构师讨论并确定了记忆压缩方案。`，原样复制，不要改写、概括或省略。',
      '程序按记忆所属的片提取与问题直接相关的历史原文，而不是重写摘要；单次最多返回约 12K tokens。',
      '返回字段：text 是相关的结构化历史原文（含事件序号 seq、事件类型 type 等及对应的记忆编号）；irrelevantRefs 是在对应历史记录中未找到与本次问题直接相关依据的记忆编号；unprocessedRefs 是本次尚未处理的记忆编号；truncated 表示结果是否因达到上限被截断；stopReason 为 complete 表示所选记忆都已处理完成，为 limit 表示达到上限；tokenCount 是 text 的估算 token 数。',
      '如果 truncated 为 true 且还需要更多内容，可以只针对 unprocessedRefs 中的编号继续召回，或者缩小问题范围后再次召回。没有找到相关原文不代表事情一定没发生。',
    ].join(''),
    parameters: {
      question: {
        type: 'string' as const,
        description: '你希望通过本次回忆搞清楚的具体问题，根据当前工作的需要自行组织，明确希望找回哪些内容，不必照搬用户原话；可以包括判断或全局审查所需的历史依据，若要具体方法、规则、步骤、结构、数据或原文，请指明要这些细节，而不仅是讨论和结论。',
        required: true as const,
      },
      memories: {
        type: 'array' as const,
        description: '从 <architect-memory> 选取与本次目的相关的记忆，可一次多条。',
        required: true as const,
        items: {
          type: 'object' as const,
          additionalProperties: false as const,
          properties: {
            ref: {
              type: 'string' as const,
              description: '实际存在的记忆编号，如 S1M2。',
              required: true as const,
            },
            content: {
              type: 'string' as const,
              description: '该编号对应的完整记忆正文，原样复制，不包含列表符号和编号前缀，不要改写、概括或省略。',
              required: true as const,
            },
          },
        },
      },
    } as const,
  }
}
export function createMemoryRecallTool(ctx: Context, agent: Agent, team: () => TeamBinding, databasePath?: (sessionId: string) => string, logOptions?: RecallLogOptions) {
  const recall = new MemoryRecall(ctx, databasePath)
  return defineTool({
    ...recallToolDefinition(),
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        text: { type: 'string', required: true }, tokenCount: { type: 'integer', required: true },
        truncated: { type: 'boolean', required: true }, stopReason: { type: 'string', required: true },
        irrelevantRefs: { type: 'array', required: true, items: { type: 'string' } },
        unprocessedRefs: { type: 'array', required: true, items: { type: 'string' } },
      } },
      render: (_args, value) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    async execute({ question, memories }, exec) {
      const startedAt = performance.now()
      const diagnostics: RecallDiagnostics = { stage: 'state' }
      let target: { provider: string; model: string } | undefined
      let extractionCalls = 0
      const logQuestion = question
      const logMemories = memories.map(({ ref, content }) => ({ ref, content }))
      const writeLog = (outcome:
        | { readonly success: true; readonly result: RecallLogResult }
        | { readonly success: false; readonly failure: RecallLogFailure }): void => {
        try {
          const extraction = {
            role: 'commander' as const,
            ...(target === undefined ? {} : { provider: target.provider, model: target.model }),
            calls: extractionCalls,
          }
          const base = {
            sessionId: String(agent.id),
            callId: String(exec.callId),
            ...(exec.rootCallId === undefined ? {} : { rootCallId: String(exec.rootCallId) }),
            question: logQuestion,
            memories: logMemories,
            durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
            extraction,
          }
          const record: RecallLogRecord = outcome.success
            ? { ...base, success: true, result: outcome.result }
            : { ...base, success: false, failure: outcome.failure }
          appendRecallLog(record, logOptions)
        } catch {
          // Local logging is best-effort and must never change the recall outcome.
        }
      }
      try {
        if (exec.agent !== agent) {
          markFailure(diagnostics, 'state', 'agent_mismatch')
          throw new Error(`Session ${agent.id}: recall_memory must be called by its architect`)
        }
        beginStage(diagnostics, 'model')
        let resolvedTarget: { provider: string; model: string }
        try {
          resolvedTarget = await commanderTarget(ctx, agent, team())
          target = resolvedTarget
        } catch (error) {
          markFailure(diagnostics, 'model', 'model_unavailable')
          throw error
        }
        const llm: MemoryRecallLlm = {
          provider: resolvedTarget.provider,
          model: resolvedTarget.model,
          stream: options => {
            extractionCalls += 1
            return ctx.llm.stream(options)
          },
        }
        const result = await recall.recall({ sessionId: agent.id, agent }, { question, memories }, llm, exec.signal, diagnostics)
        const value = {
          text: result.text,
          tokenCount: result.tokenCount,
          truncated: result.truncated,
          stopReason: result.stopReason,
          irrelevantRefs: [...result.irrelevantRefs],
          unprocessedRefs: [...result.unprocessedRefs],
        }
        writeLog({
          success: true,
          result: {
            tokenCount: result.tokenCount,
            truncated: result.truncated,
            stopReason: result.stopReason,
            irrelevantRefs: [...result.irrelevantRefs],
            unprocessedRefs: [...result.unprocessedRefs],
          },
        })
        return value
      } catch (error) {
        const cancelled = exec.signal.aborted || (error instanceof Error && error.name === 'AbortError')
        const failure: RecallLogFailure = cancelled
          ? { stage: 'cancel', code: 'cancelled' }
          : { stage: diagnostics.stage, code: diagnostics.code ?? 'unknown' }
        writeLog({ success: false, failure })
        throw error
      }
    },
  })
}
