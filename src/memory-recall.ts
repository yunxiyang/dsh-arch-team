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
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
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
export interface MemoryRecallSegment extends MemoryExtractionSegment { readonly sliceNumber: number }
export interface MemoryRecallResult {
  readonly text: string
  readonly tokenCount: number
  readonly truncated: boolean
  readonly stopReason: 'complete' | 'limit'
  readonly irrelevantRefs: readonly string[]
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
  return [...grouped.entries()].sort(([left], [right]) => right - left).map(([, group]) => group)
}
function formatSegments(segments: readonly MemoryRecallSegment[], irrelevantRefs: readonly string[] = []): string {
  const details = segments.map(segment => ['[详情]', segment.text, '', '[对应记忆]', ...segment.refs.map(ref => `- ${ref}`)].join('\n')).join('\n\n')
  if (irrelevantRefs.length === 0) return details
  const unrelated = ['[不太相关记忆]', ...irrelevantRefs.map(ref => `- ${ref}`)].join('\n')
  return details === '' ? unrelated : `${details}\n\n${unrelated}`
}
function sliceSourceText(sliceNumber: number, events: readonly SessionEvent[], sourceSeqs: readonly number[]): string {
  const lines: string[] = []
  const selected = new Set(sourceSeqs)
  const targets = events.filter(event => selected.has(Number(event.seq)));
  const anchors = targets.length > 0 ? targets : events;
  const startSeq = Math.min(...anchors.map(event => Number(event.seq)));
  const endSeq = Math.max(...anchors.map(event => Number(event.seq)));
  const from = Math.max(0, startSeq - 12)
  const through = endSeq + 12
  for (const event of events) {
    if (Number(event.seq) < from || Number(event.seq) > through) continue
    if (!['user/message', 'assistant/message', 'tool/call', 'tool/result'].includes(event.type)) continue
    const data = event.data as Record<string, unknown>
    const message = data.message as { role?: string; content?: unknown[] } | undefined
    const blocks = data.content !== undefined ? [{ type: 'text', text: data.content }] : message?.content
    const text = blocks?.filter((block): block is { type: string; text: string } => {
      if (typeof block !== 'object' || block === null) return false
      const b = block as { type?: unknown; text?: unknown }; return b.type === 'text' && typeof b.text === 'string'
    }).map(b => b.text).join('\n').trim() ?? ''
    if (event.type === 'tool/call') {
      const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments)
      lines.push(`[S${sliceNumber} seq=${event.seq}] 调用工具 ${String(data.name)} ${args}`)
    } else if (text !== '') lines.push(`[S${sliceNumber} seq=${event.seq}] ${text}`)
  }
  return lines.join('\n\n')
}

export class MemoryRecall {
  private readonly stores = new Map<string, ArchitectMemoryStore>()
  constructor(private readonly ctx: Context, private readonly databasePath: (sessionId: string) => string = defaultDatabasePath) {}
  async recall(session: { readonly sessionId: string; readonly agent: Agent }, input: MemoryRecallInput, llm: MemoryRecallLlm, signal: AbortSignal): Promise<MemoryRecallResult> {
    if (input.question.trim() === '') throw new Error('memory recall question is empty')
    const uniqueRefs = [...new Set(input.refs.map(ref => ref.trim()).filter(Boolean))]
    if (uniqueRefs.length === 0) throw new Error('memory recall refs are empty')
    const store = this.store(session.sessionId)
    const resolved = uniqueRefs.map(ref => store.resolveMemoryRef(ref))
    const groups = groupedSlices(resolved)
    const segments: MemoryRecallSegment[] = []
    const irrelevantRefs = new Set<string>()
    const processedSlices: Array<{ sliceNumber: number; refs: readonly string[] }> = []
    for (const group of groups) {
      signal.throwIfAborted()
      const sliceNumber = group[0]!.sliceNumber
      const sourceText = await this.sliceSource(session.sessionId, sliceNumber, group.map(ref => ref.memory.sourceSeq), signal)
      const prompt = memoryExtractionPrompt({
        question: input.question, sliceNumber, selectedRefs: group.map(ref => ref.ref),
        memoryText: store.memorySlice(sliceNumber).text, sourceText,
      })
      const parsed = parseMemoryExtraction(await callExtraction(llm, session.agent, prompt, signal), sliceNumber, group.map(ref => ref.ref))
      for (const ref of parsed.irrelevantRefs) irrelevantRefs.add(ref)
      for (const candidate of parsed.segments) {
        const segment = { ...candidate, sliceNumber }
        const text = formatSegments([...segments, segment], [...irrelevantRefs])
        if (estimateTokens(text) > MEMORY_RECALL_MAX_TOKENS) {
          const prefix = formatSegments([...segments, { ...segment, text: '' }], [...irrelevantRefs])
          const length = MEMORY_RECALL_MAX_TOKENS * 2 - prefix.length
          const clipped = { ...segment, text: segment.text.slice(0, Math.max(0, length)).trimEnd() }
          if (clipped.text !== '' && estimateTokens(formatSegments([...segments, clipped], [...irrelevantRefs])) <= MEMORY_RECALL_MAX_TOKENS) segments.push(clipped)
          const finalText = formatSegments(segments, [...irrelevantRefs])
          return { text: finalText, tokenCount: estimateTokens(finalText), truncated: true, stopReason: 'limit', irrelevantRefs: [...irrelevantRefs],
            omittedAfter: { ref: segment.refs.at(-1) ?? `S${sliceNumber}M1`, sliceNumber }, slices: processedSlices }
        }
        segments.push(segment)
      }
      processedSlices.push({ sliceNumber, refs: group.map(ref => ref.ref) })
    }
    const text = formatSegments(segments, [...irrelevantRefs])
    return { text, tokenCount: estimateTokens(text), truncated: false, stopReason: 'complete', irrelevantRefs: [...irrelevantRefs], slices: processedSlices }
  }
  private store(sessionId: string): ArchitectMemoryStore {
    const existing = this.stores.get(sessionId)
    if (existing !== undefined) return existing
    const opened = new ArchitectMemoryStore(sessionId, this.databasePath(sessionId))
    this.stores.set(sessionId, opened)
    return opened
  }
  private async sliceSource(sessionId: string, sliceNumber: number, selected: readonly number[], signal: AbortSignal): Promise<string> {
    using observation = await this.ctx.sessionQuery.observeSession(SessionId(sessionId), { signal })
    return sliceSourceText(sliceNumber, observation.events, selected)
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
    description: '除非用户指定，否则不要调用。根据用户指定的问题，从架构师压缩记忆编号附近提取与问题相关的原始详情。refs 使用 S1M2 这类编号；程序按片处理，返回连续会话原文。',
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
      } },
      render: (_args, value) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    async execute({ question, refs }, exec) {
      if (exec.agent !== agent) throw new Error(`Session ${agent.id}: recall_memory must be called by its architect`)
      const target = await commanderTarget(ctx, agent, team())
      const result = await recall.recall({ sessionId: agent.id, agent }, { question, refs }, {
        provider: target.provider, model: target.model, stream: options => ctx.llm.stream(options),
      }, exec.signal)
      return { text: result.text, tokenCount: result.tokenCount, truncated: result.truncated, stopReason: result.stopReason, irrelevantRefs: [...result.irrelevantRefs] }
    },
  })
}
