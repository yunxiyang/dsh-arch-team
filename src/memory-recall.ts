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

export const MEMORY_RECALL_MAX_TOKENS = 12 * 1024
export interface MemoryRecallInput { readonly question: string; readonly refs: readonly string[] }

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
function assertFinish(assembler: BlockAssembler): void {
  const finish = assembler.finish
  if (finish.kind === 'error' || finish.kind === 'aborted') throw LlmError.fromFailure(finish.failure)
  if (finish.kind === 'max-tokens') throw new Error('memory extraction output reached max tokens')
}
async function callExtraction(llm: MemoryRecallLlm, agent: Agent, prompt: string, signal: AbortSignal): Promise<string> {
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
  assertFinish(assembler)
  const raw = assembler.blocks().filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text).join('')
  if (raw.trim() === '') throw new Error('memory extraction model returned no text')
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
  async recall(session: { readonly sessionId: string; readonly agent: Agent }, input: MemoryRecallInput, llm: MemoryRecallLlm, signal: AbortSignal): Promise<MemoryRecallResult> {
    if (input.question.trim() === '') throw new Error('memory recall question is empty')
    const uniqueRefs = [...new Set(input.refs.map(ref => ref.trim()).filter(Boolean))]
    if (uniqueRefs.length === 0) throw new Error('memory recall refs are empty')
    const store = this.store(session.sessionId)
    const resolved = store.resolveMemoryRefs(uniqueRefs)
    const requestedRefs = resolved.map(ref => ref.ref)
    const groups = groupedSlices(resolved)
    const segments: MemoryRecallSegment[] = []
    const irrelevantRefs = new Set<string>()
    const processedSlices: Array<{ sliceNumber: number; refs: readonly string[] }> = []
    for (const group of groups) {
      signal.throwIfAborted()
      const sliceNumber = group[0]!.sliceNumber
      const range = store.compactionSegmentForSlice(sliceNumber)
      const sourceText = await this.sliceSource(session.sessionId, range.startSeq, range.endSeq, signal)
      const prompt = memoryExtractionPrompt({
        question: input.question,
        sliceNumber,
        selectedRefs: group.map(ref => ref.ref),
        memoryText: group.map(ref => `- ${ref.ref} ${ref.memory.statement}`).join('\n'),
        sourceText,
      })
      const parsed = parseMemoryExtraction(await callExtraction(llm, session.agent, prompt, signal), sliceNumber, group.map(ref => ref.ref))
      for (const ref of parsed.irrelevantRefs) irrelevantRefs.add(ref)
      for (const candidate of parsed.segments) {
        const segment = {
          ...candidate,
          sliceNumber,
          text: materialExcerpt(sourceText, candidate.fromSeq, candidate.throughSeq),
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
    description: '除非用户指定，否则不要调用。根据用户指定的问题，从架构师压缩记忆编号附近提取与问题相关的原始详情。refs 使用 S1M2 这类编号；程序按片处理，返回保留 seq、type、role 和 source 的结构化原文。',
    parameters: {
      question: { type: 'string' as const, required: true as const },
      refs: { type: 'array' as const, required: true as const, items: { type: 'string' as const } },
    } as const,
  }
}
export function createMemoryRecallTool(ctx: Context, agent: Agent, team: () => TeamBinding, databasePath?: (sessionId: string) => string) {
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
    async execute({ question, refs }, exec) {
      if (exec.agent !== agent) throw new Error(`Session ${agent.id}: recall_memory must be called by its architect`)
      const target = await commanderTarget(ctx, agent, team())
      const result = await recall.recall({ sessionId: agent.id, agent }, { question, refs }, {
        provider: target.provider, model: target.model, stream: options => ctx.llm.stream(options),
      }, exec.signal)
      return { text: result.text, tokenCount: result.tokenCount, truncated: result.truncated, stopReason: result.stopReason, irrelevantRefs: [...result.irrelevantRefs], unprocessedRefs: [...result.unprocessedRefs] }
    },
  })
}
