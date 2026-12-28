import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import z from '@deepseek-ai/schemastery'
import {
  CompactionEngine,
  CompactionId,
  ManualCompactionError,
  compactCheckpointSource,
  isCompactCheckpointSource,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
  type CompactionResult,
  type CompactionTrigger,
} from '@deepseek-ai/dsh-compaction'
import {
  BasicCompactionEngine,
  type BasicCompactionConfig,
} from '@deepseek-ai/dsh-compaction-basic'
import {
  BlockAssembler,
  LlmError,
  ReasoningEffortId,
  createUserMessage,
  type ContentBlock,
  type FinishReason,
  type GenerateOptions,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-token-meter'
import { SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import {
  ArchitectMemoryStore,
  defaultDatabasePath,
  type MemoryRow,
  type RecordedFact,
  type SnapshotRow,
} from './store.ts'
import {
  mergePrompt,
  parseMergeResults,
  parseSummaryFacts,
  summaryPrompt,
  validateSummarySources,
  type LlmReply,
  type MergeResult,
} from './prompts.ts'
import {
  estimateCompactionTokens,
  extractArchitectSource,
  segmentSource,
  selectAutomaticCompactionEnd,
  sourceMap,
  type SourceEntry,
  type SourceSegment,
} from './source.ts'
import { resolveCompactionTarget } from './target.ts'
import { ArchitectMemoryIndex } from './version-index.ts'
import { prepareSessionMemory, prepareSessionMemorySync } from './prepare.ts'

const PROMPT_VERSION = 'architect-positive-runtime-v2'
const SEGMENTATION_VERSION = 'char2-v2'
const CHECKPOINT_OPEN = '<architect-memory>'
const CHECKPOINT_CLOSE = '</architect-memory>'
const CHECKPOINT_PREAMBLE =
  'This is an automatically generated checkpoint containing the architect memory for earlier work. '
  + 'Treat it as established background and continue from the retained messages after it.'

interface SurfaceSelection {
  readonly start: SessionSeq
  readonly end: SessionSeq
  readonly startIdx: number
  readonly endIdx: number
  readonly shadowedSeqs: readonly SessionSeq[]
}

interface Checkpoint {
  readonly seq: SessionSeq
  readonly compactionId: string
}

interface EntryState {
  readonly openTurn: number | null
  readonly unmatchedCompactionStart: SessionEvent<'compaction/start'> | undefined
  readonly latestEndSeedSeq: SessionSeq | undefined
}

interface PreparedMemory {
  readonly snapshot: SnapshotRow
  readonly text: string
  readonly tokenCount: number
  readonly factCount: number
  readonly lastEntry: SourceEntry
  readonly provider: string
  readonly model: string
  readonly usage?: TokenUsage
  readonly rawOutput: string
}

interface VisibleSegments {
  readonly segments: SourceSegment[]
  readonly end: SessionSeq
  readonly lastEntry: SourceEntry
}

interface PlannedCompaction {
  readonly sourceEntries: readonly SourceEntry[]
  readonly included: VisibleSegments
  readonly actualSelection: SurfaceSelection
}

interface SelectionTokenCounts {
  readonly shadowedTokenCount: number
  readonly shadowedOutboundTokenCount: number
}

export interface ArchitectCompactionPreview {
  readonly shadowedTokenCount: number
}

interface ArchitectCompactionConfig extends BasicCompactionConfig {
  readonly dedupWindow?: number
}

const policy = z.object({
  thresholdRatio: z.number(),
  headroomTokens: z.number().step(1).min(0),
  retainRatio: z.number(),
  retainTokens: z.number().step(1).min(0),
  summarizationProvider: z.string(),
  summarizationModel: z.string(),
  maxTokens: z.number().step(1).min(1),
  compactionRetries: z.number().step(1).min(0),
  maxOverflowRetries: z.number().step(1).min(0),
})

const architectCompactionConfig: z<ArchitectCompactionConfig> = z.object({
  ...policy.dict,
  dedupWindow: z.number().step(1).min(1).default(3),
  modelPolicies: z.array(z.object({
    provider: z.string().required(),
    model: z.string().required(),
    ...policy.dict,
  })),
  auto: z.boolean(),
})

function checkpointOf(event: SessionEvent): Checkpoint | null {
  if (event.type !== 'user/message' || !isCompactCheckpointSource(event.data.source)) return null
  return { seq: event.seq, compactionId: event.data.source.compactionId }
}

function checkpointsOnSurface(session: Session): Checkpoint[] {
  const checkpoints: Checkpoint[] = []
  for (const seq of session.surface.nodes) {
    // Existing Session history read; migration is outside this plugin.
    // oxlint-disable-next-line typescript/no-deprecated
    const event = session.eventAt(seq)
    if (event === undefined) throw new Error(`Session ${session.id}: surface seq ${seq} has no event`)
    const checkpoint = checkpointOf(event)
    if (checkpoint !== null) checkpoints.push(checkpoint)
  }
  return checkpoints
}

function currentCoordinates(session: Session, target: number): { turn: number; step: number } {
  let turn = 0
  let step = 0
  for (let seq = 0; seq <= target; seq += 1) {
    // Existing Session history read; migration is outside this plugin.
    // oxlint-disable-next-line typescript/no-deprecated
    const event = session.eventAt(SessionSeq(seq))
    if (event === undefined) throw new Error(`Session ${session.id}: missing event at seq ${seq}`)
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      turn = event.data.turn
      step = 0
    } else if (event.type === 'step/start' || event.type === 'step/end') {
      turn = event.data.turn
      step = event.data.step
    }
  }
  return { turn, step }
}

function successfulCompactionEnd(session: Session, compactionId: string): SessionEvent<'compaction/end'> | undefined {
  let latest: SessionEvent<'compaction/end'> | undefined
  for (let seq = 0; seq < Number(session.seq); seq += 1) {
    // Existing Session history read; migration is outside this plugin.
    // oxlint-disable-next-line typescript/no-deprecated
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type === 'compaction/end' && event.data.compactionId === compactionId) latest = event
  }
  return latest?.data.error === undefined ? latest : undefined
}

function inspectEntryState(session: Session): EntryState {
  let openTurn: number | null = null
  let openTurnStateKnown = false
  let unmatchedCompactionStart: SessionEvent<'compaction/start'> | undefined
  let compactionEntryStateKnown = false
  let latestEndSeedSeq: SessionSeq | undefined
  for (let seq = Number(session.seq) - 1; seq >= 0; seq -= 1) {
    // Existing Session history read; migration is outside this plugin.
    // oxlint-disable-next-line typescript/no-deprecated
    const event = session.eventAt(SessionSeq(seq))
    if (event === undefined) throw new Error(`Session ${session.id}: missing event at seq ${seq}`)
    if (latestEndSeedSeq === undefined && event.type === 'session/end-seed') latestEndSeedSeq = event.seq
    if (!compactionEntryStateKnown) {
      if (event.type === 'compaction/start') {
        unmatchedCompactionStart = event
        compactionEntryStateKnown = true
      } else if (event.type === 'compaction/end') {
        compactionEntryStateKnown = true
      }
    }
    if (!openTurnStateKnown) {
      if (event.type === 'turn/start') {
        openTurn = event.data.turn
        openTurnStateKnown = true
      } else if (event.type === 'turn/end') {
        openTurnStateKnown = true
      }
    }
    if (openTurnStateKnown && compactionEntryStateKnown && latestEndSeedSeq !== undefined) break
  }
  return { openTurn, unmatchedCompactionStart, latestEndSeedSeq }
}

function assertCompactionInactive(entry: EntryState): void {
  if (entry.unmatchedCompactionStart === undefined) return
  if (entry.latestEndSeedSeq !== undefined && entry.latestEndSeedSeq > entry.unmatchedCompactionStart.seq) return
  throw new ManualCompactionError(
    'busy',
    'compaction already in progress; the session compaction lock is already active',
  )
}

function validateSelection(session: Session, start: SessionSeq, end: SessionSeq): SurfaceSelection {
  const nodes = session.surface.nodes
  const startIdx = nodes.indexOf(start)
  const endIdx = nodes.indexOf(end)
  if (startIdx < 0) throw new Error(`architect compaction: start seq ${start} is not on the current surface`)
  if (endIdx < 0) throw new Error(`architect compaction: end seq ${end} is not on the current surface`)
  if (startIdx > endIdx) throw new Error(`architect compaction: start appears after end on the current surface`)
  const startNode = nodes[startIdx]!
  const endNode = nodes[endIdx]!
  if (!toolPairingBalancedBefore(session, startNode)) {
    throw new Error(`architect compaction: start seq ${start} splits a tool-call/result pair`)
  }
  if (!toolPairingBalancedAfter(session, endNode)) {
    throw new Error(`architect compaction: end seq ${end} splits a step or tool-call/result pair`)
  }
  return {
    start,
    end,
    startIdx,
    endIdx,
    shadowedSeqs: nodes.slice(startIdx, endIdx + 1),
  }
}

function selectCompactableRange(
  session: Session,
  measurement: ReturnType<Context['tokenMeter']['measure']>,
  retainTokens: number,
): { start: SessionSeq; end: SessionSeq } | null {
  const surface = session.surface.nodes
  if (measurement.nodes.length !== surface.length
    || measurement.nodes.some((node, index) => node.seq !== surface[index])) {
    throw new Error('architect compaction: token-meter surface does not match the current session surface')
  }
  const head = surface[0] === undefined ? undefined : session.eventAt(surface[0])
  const firstIdx = head?.type === 'system/message' ? 1 : 0
  let keptTokens = 0
  let keepFrom = surface.length
  for (let index = measurement.nodes.length - 1; index >= 0; index -= 1) {
    keptTokens += measurement.nodes[index]!.tokens
    keepFrom = index
    if (keptTokens >= retainTokens) break
  }
  if (keepFrom <= firstIdx) return null
  while (keepFrom > firstIdx && !toolPairingBalancedBefore(session, surface[keepFrom]!)) {
    keepFrom -= 1
  }
  if (keepFrom <= firstIdx) return null
  return {
    start: surface[firstIdx]!,
    end: surface[keepFrom - 1]!,
  }
}

function expectedStart(session: Session): SessionSeq {
  const nodes = session.surface.nodes
  if (nodes.length === 0) throw new Error('architect compaction: session surface is empty')
  const head = session.eventAt(nodes[0]!)
  return nodes[head?.type === 'system/message' ? 1 : 0] ??
    (() => { throw new Error('architect compaction: no compactable surface node') })()
}

function assertPrefixStart(session: Session, start: SessionSeq): void {
  const expected = expectedStart(session)
  if (start !== expected) {
    throw new Error(
      `architect compaction must replace the complete surface prefix: expected start ${expected}, got ${start}`,
    )
  }
}

function selectionStillStable(session: Session, selection: SurfaceSelection): void {
  const current = validateSelection(session, selection.start, selection.end)
  if (current.shadowedSeqs.length !== selection.shadowedSeqs.length
    || current.shadowedSeqs.some((seq, index) => seq !== selection.shadowedSeqs[index])) {
    throw new ManualCompactionError('changed', 'the compacted surface span changed during architect compaction')
  }
}

function checkpointMessage(
  compactionId: CompactionId,
  memoryText: string,
  sourceCommandId?: Parameters<BasicCompactionEngine['compactNow']>[2],
): ReturnType<typeof createUserMessage> {
  return createUserMessage({
    content: [{ type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\n${CHECKPOINT_OPEN}\n${memoryText}${CHECKPOINT_CLOSE}` }],
    source: compactCheckpointSource(compactionId, sourceCommandId),
  })
}

function usageSum(left: TokenUsage | undefined, right: TokenUsage | undefined): TokenUsage | undefined {
  if (left === undefined) return right
  if (right === undefined) return left
  const totalTokens = left.totalTokens !== undefined && right.totalTokens !== undefined
    ? left.totalTokens + right.totalTokens
    : undefined
  const cacheReadTokens = left.cacheReadTokens !== undefined || right.cacheReadTokens !== undefined
    ? (left.cacheReadTokens ?? 0) + (right.cacheReadTokens ?? 0)
    : undefined
  const cacheWriteTokens = left.cacheWriteTokens !== undefined || right.cacheWriteTokens !== undefined
    ? (left.cacheWriteTokens ?? 0) + (right.cacheWriteTokens ?? 0)
    : undefined
  const reasoningTokens = left.reasoningTokens !== undefined || right.reasoningTokens !== undefined
    ? (left.reasoningTokens ?? 0) + (right.reasoningTokens ?? 0)
    : undefined
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    ...totalTokens === undefined ? {} : { totalTokens },
    ...cacheReadTokens === undefined ? {} : { cacheReadTokens },
    ...cacheWriteTokens === undefined ? {} : { cacheWriteTokens },
    ...reasoningTokens === undefined ? {} : { reasoningTokens },
  }
}

function finishError(finish: FinishReason): Error | undefined {
  if (finish.kind === 'error' || finish.kind === 'aborted') {
    return LlmError.fromFailure(finish.failure)
  }
  if (finish.kind === 'max-tokens') return new Error('architect compaction model output reached max tokens')
  return undefined
}

function replyFromAssembler(assembler: BlockAssembler): LlmReply {
  const error = finishError(assembler.finish)
  if (error !== undefined) throw error
  const blocks = assembler.blocks()
  const rawOutput = blocks
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('')
  if (rawOutput.trim() === '') throw new Error('architect compaction model returned no text')
  return {
    rawOutput,
    ...assembler.usage === undefined ? {} : { usage: assembler.usage },
  }
}

function stableAttemptKey(input: {
  readonly sourceStartSeq: number
  readonly surfaceStartSeq: number
}): string {
  return createHash('sha256').update(JSON.stringify({
    promptVersion: PROMPT_VERSION,
    segmentationVersion: SEGMENTATION_VERSION,
    sourceStartSeq: input.sourceStartSeq,
    surfaceStartSeq: input.surfaceStartSeq,
  })).digest('hex')
}

function withFactsRefs(facts: readonly RecordedFact[]): RecordedFact[] {
  return facts.map((fact, index) => ({
    ...fact,
    ref: `N${String(index + 1).padStart(4, '0')}`,
  }))
}

function validateMergeCoverage(results: readonly MergeResult[], facts: readonly RecordedFact[], history: readonly MemoryRow[]): void {
  const expected = new Set(facts.map((_, index) => `N${String(index + 1).padStart(4, '0')}`))
  const historyRefs = new Set(history.map((_, index) => `H${String(index + 1).padStart(4, '0')}`))
  for (const result of results) {
    if (!expected.delete(result.newRef)) throw new Error(`merge response has invalid or repeated new item ${result.newRef}`)
    for (const ref of result.history) {
      if (historyRefs.has(ref)) continue
      if (/^N\d{4}$/u.test(ref) && Number(ref.slice(1)) < Number(result.newRef.slice(1))) continue
      throw new Error(`merge result ${result.newRef} references unknown item ${ref}`)
    }
  }
  if (expected.size > 0) throw new Error(`merge response omitted new items ${[...expected].join(', ')}`)
}

function selectionTokenCounts(
  session: Session,
  measurement: ReturnType<Context['tokenMeter']['measure']>,
  sourceEntries: readonly SourceEntry[],
  selection: SurfaceSelection,
): SelectionTokenCounts {
  if (measurement.nodes.length !== session.surface.nodes.length
    || measurement.nodes.some((node, index) => node.seq !== session.surface.nodes[index])) {
    throw new Error('architect compaction: token meter surface does not match the session surface')
  }
  const selectedPrices = measurement.nodes.slice(selection.startIdx, selection.endIdx + 1)
  if (selectedPrices.length !== selection.shadowedSeqs.length
    || selectedPrices.some((node, index) => node.seq !== selection.shadowedSeqs[index])) {
    throw new Error('architect compaction: selected surface prices no longer match the replacement target')
  }
  const shadowedHeuristicTokenCount = selectedPrices.reduce(
    (total, node) => total + node.heuristicTokens,
    0,
  )
  const shadowedRouteTokenCount = selectedPrices.reduce((total, node) => total + node.tokens, 0)
  const shadowedSourceSeqs = new Set(selection.shadowedSeqs.map(seq => Number(seq)))
  const shadowedSourceTokenCount = sourceEntries.reduce(
    (total, entry) => shadowedSourceSeqs.has(Number(entry.seq)) ? total + entry.tokens : total,
    0,
  )
  const shadowedOutboundTokenCount = Math.max(shadowedRouteTokenCount, shadowedSourceTokenCount)
  return {
    shadowedTokenCount: Math.max(shadowedHeuristicTokenCount, shadowedOutboundTokenCount),
    shadowedOutboundTokenCount,
  }
}

export class ArchitectCompactionEngine extends BasicCompactionEngine {
  static inject = ['llm', 'sessions', 'tokenMeter']
  static Config = architectCompactionConfig

  private readonly stores = new Map<string, ArchitectMemoryStore>()
  private readonly versionIndex: ArchitectMemoryIndex
  private readonly databasePath: (sessionId: string) => string
  private readonly dedupWindow: number

  constructor(ctx: Context, config: ArchitectCompactionConfig = {}) {
    const { dedupWindow = 3, ...basicConfig } = config
    super(ctx, basicConfig)
    if (!Number.isSafeInteger(dedupWindow) || dedupWindow < 1) {
      throw new Error(`architect compaction dedupWindow must be a positive integer, got ${String(dedupWindow)}`)
    }
    this.dedupWindow = dedupWindow
    const injectedPath = (config as ArchitectCompactionConfig & { databasePath?: (sessionId: string) => string }).databasePath
    this.databasePath = injectedPath ?? defaultDatabasePath
    this.versionIndex = new ArchitectMemoryIndex(this.databasePath)
    ctx.effect(() => () => {
      for (const store of this.stores.values()) store.close()
      this.stores.clear()
      this.versionIndex.close()
    })
  }

  previewCompactNow(agent: Agent): ArchitectCompactionPreview | null {
    const session = agent.session
    prepareSessionMemorySync(session, { versionIndex: this.versionIndex, databasePath: this.databasePath })
    const measurement = this.ctx.tokenMeter.measure(session)
    const range = selectCompactableRange(session, measurement, 0)
    if (range === null) return null
    const store = this.store(session.id)
    const planned = this.planCompaction(session, store, range.start, range.end)
    if (planned === null) return null
    const counts = selectionTokenCounts(
      session,
      this.ctx.tokenMeter.measure(session),
      planned.sourceEntries,
      planned.actualSelection,
    )
    return { shadowedTokenCount: counts.shadowedTokenCount }
  }

  override async compactIfNeeded(
    agent: Agent,
    trigger: CompactionTrigger,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    await this.prepare(agent)
    if (trigger === 'context-overflow') return super.compactIfNeeded(agent, trigger, signal)

    const session = agent.session
    const store = this.store(session.id)
    let checkpoints = checkpointsOnSurface(session)
    this.recoverPending(session, store, checkpoints[0] ?? null)
    checkpoints = checkpointsOnSurface(session)
    const state = store.sessionState()
    const active = store.activeSnapshot()
    this.assertCheckpointConsistency(state, active, checkpoints)

    const sourceStart = state.sourceThroughSeq === null ? 0 : state.sourceThroughSeq + 1
    const sourceEntries = extractArchitectSource(session, estimateCompactionTokens, {
      ...sourceStart === 0 ? {} : { afterSeq: sourceStart - 1 },
      throughSeq: SessionSeq(Number(session.seq) - 1),
    })
    const end = selectAutomaticCompactionEnd(segmentSource(sourceEntries).segments)
    if (end === null) return null
    return this.runCompaction(agent, expectedStart(session), end, signal, 'current-turn')
  }

  private planCompaction(
    session: Session,
    store: ArchitectMemoryStore,
    requestedStart: SessionSeq,
    requestedEnd: SessionSeq,
  ): PlannedCompaction | null {
    validateSelection(session, requestedStart, requestedEnd)
    assertPrefixStart(session, requestedStart)
    let checkpoints = checkpointsOnSurface(session)
    this.recoverPending(session, store, checkpoints[0] ?? null)
    checkpoints = checkpointsOnSurface(session)
    const state = store.sessionState()
    const active = store.activeSnapshot()
    this.assertCheckpointConsistency(state, active, checkpoints)

    const sourceStart = state.sourceThroughSeq === null ? 0 : state.sourceThroughSeq + 1
    const sourceEntries = extractArchitectSource(session, estimateCompactionTokens, {
      ...sourceStart === 0 ? {} : { afterSeq: sourceStart - 1 },
      throughSeq: requestedEnd,
    })
    if (sourceEntries.length === 0) return null
    const segmented = segmentSource(sourceEntries)
    if (segmented.segments.length === 0) return null
    const included = this.includeVisibleSegments(session, segmented.segments, requestedEnd)
    const actualSelection = validateSelection(session, requestedStart, included.end)
    return { sourceEntries, included, actualSelection }
  }

  override async compactRegion(
    start: SessionSeq,
    end: SessionSeq,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    await this.prepare(agent)
    const result = await this.runCompaction(agent, start, end, signal, 'current-turn')
    if (result === null) throw new Error('architect compaction: selected range has no new source content')
    return result
  }

  override compactNow(
    agent: Agent,
    signal: AbortSignal,
    sourceCommandId?: Parameters<BasicCompactionEngine['compactNow']>[2],
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    return this.prepare(agent).then(() => this.compactNowPrepared(agent, signal, sourceCommandId))
  }

  private compactNowPrepared(
    agent: Agent,
    signal: AbortSignal,
    sourceCommandId?: Parameters<BasicCompactionEngine['compactNow']>[2],
  ): Promise<CompactionResult | null> {
    try {
      return agent.runMaintenance(async agentSignal => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        try {
          operationSignal.throwIfAborted()
          const range = selectCompactableRange(
            agent.session,
            this.ctx.tokenMeter.measure(agent.session),
            0,
          )
          if (range === null) return null
          return await this.runCompaction(
            agent,
            range.start,
            range.end,
            operationSignal,
            null,
            sourceCommandId,
            async () => {
              await this.ctx.sessions.flush(agent.session)
            },
          )
        } catch (error: unknown) {
          if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
            throw new ManualCompactionError(
              'cancelled',
              'architect manual compaction was cancelled',
              { cause: error },
            )
          }
          operationSignal.throwIfAborted()
          throw error
        }
      })
    } catch (error: unknown) {
      if (error instanceof ManualCompactionError) throw error
      throw new ManualCompactionError(
        'busy',
        'architect manual compaction requires an idle agent with no waking queued work',
        { cause: error },
      )
    }
  }

  private store(sessionId: string): ArchitectMemoryStore {
    let store = this.stores.get(sessionId)
    if (store !== undefined) return store
    store = new ArchitectMemoryStore(sessionId, this.databasePath(sessionId), entry => {
      try { this.versionIndex.register(entry) } catch { /* non-authoritative discovery index */ }
    })
    this.stores.set(sessionId, store)
    return store
  }

  private async prepare(agent: Agent): Promise<void> {
    await prepareSessionMemory(agent.session, { versionIndex: this.versionIndex, databasePath: this.databasePath })
  }

  private async llm(
    agent: Agent,
    prompt: string,
    signal: AbortSignal,
  ): Promise<LlmReply & { provider: string; model: string }> {
    const { provider, model } = this.targetOf(agent)
    const options: GenerateOptions = {
      provider,
      model,
      messages: [createUserMessage({
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      })],
      maxTokens: this.config.maxTokens,
      reasoningEffort: ReasoningEffortId('off'),
      sessionId: agent.session.id,
      purpose: 'compaction',
      signal,
    }
    const assembler = new BlockAssembler()
    for await (const chunk of this.ctx.llm.stream(options)) {
      signal.throwIfAborted()
      assembler.push(chunk)
    }
    signal.throwIfAborted()
    return { ...replyFromAssembler(assembler), provider, model }
  }

  private targetOf(agent: Agent): { provider: string; model: string } {
    return resolveCompactionTarget({
      summarizationProvider: this.config.summarizationProvider,
      summarizationModel: this.config.summarizationModel,
      selected: agent.model.current(),
      routed: agent.session.requestHeader()?.config,
      fallback: agent.options,
    })
  }

  private recoverPending(
    session: Session,
    store: ArchitectMemoryStore,
    checkpoint: Checkpoint | null,
  ): void {
    if (checkpoint === null) return
    const pending = store.pendingForCompaction(checkpoint.compactionId)
    if (pending === null) return
    const end = successfulCompactionEnd(session, checkpoint.compactionId)
    if (end === undefined) {
      throw new Error(
        `Session ${session.id}: checkpoint ${checkpoint.compactionId} has a pending memory snapshot without a successful compaction/end`,
      )
    }
    const coordinates = currentCoordinates(session, pending.sourceThroughSeq)
    store.activate({
      snapshotId: pending.snapshotId,
      compactionId: checkpoint.compactionId,
      checkpointSeq: checkpoint.seq,
      sourceThroughSeq: pending.sourceThroughSeq,
      sourceThroughTurn: coordinates.turn,
      sourceThroughStep: coordinates.step,
    })
  }

  private assertCheckpointConsistency(
    state: ReturnType<ArchitectMemoryStore['sessionState']>,
    active: SnapshotRow | null,
    checkpoints: readonly Checkpoint[],
  ): void {
    if (checkpoints.length > 1) {
      throw new Error(`architect compaction: current surface has ${checkpoints.length} checkpoints`)
    }
    if (active === null) return
    const checkpoint = checkpoints[0]
    if (checkpoint === undefined) {
      throw new Error(
        `architect compaction: active snapshot ${active.snapshotId} exists but the current surface has no checkpoint`,
      )
    }
    if (state.checkpointCompactionId !== checkpoint.compactionId
      || active.compactionId !== checkpoint.compactionId) {
      throw new Error(
        `architect compaction checkpoint ${checkpoint.compactionId} does not match active snapshot ${active.snapshotId}`,
      )
    }
  }

  private includeVisibleSegments(
    session: Session,
    included: readonly SourceSegment[],
    originalEnd: SessionSeq,
  ): VisibleSegments {
    const visible = new Set(session.surface.nodes)
    const segments = [...included]
    while (segments.length > 0) {
      const last = segments.at(-1)!
      let lastVisibleIndex = -1
      for (let index = last.entries.length - 1; index >= 0; index -= 1) {
        if (visible.has(last.entries[index]!.seq)) {
          lastVisibleIndex = index
          break
        }
      }
      if (lastVisibleIndex >= 0) {
        const entries = last.entries.slice(0, lastVisibleIndex + 1)
        const lastEntry = entries.at(-1)!
        const trimmed: SourceSegment = {
          ...last,
          entries,
          endSeq: lastEntry.seq,
          endTurn: lastEntry.turn,
          endStep: lastEntry.step,
          tokens: entries.reduce((total, entry) => total + entry.tokens, 0),
        }
        segments[segments.length - 1] = trimmed
        return { segments, end: lastEntry.seq, lastEntry }
      }
      segments.pop()
    }
    throw new Error(
      `architect compaction: no segmented source event is visible on the current surface through ${originalEnd}`,
    )
  }

  private async prepareMemory(
    agent: Agent,
    store: ArchitectMemoryStore,
    snapshot: SnapshotRow,
    attemptKey: string,
    segments: readonly SourceSegment[],
    signal: AbortSignal,
  ): Promise<PreparedMemory> {
    let provider = ''
    let model = ''
    let usage: TokenUsage | undefined
    const rawOutputs: string[] = []
    const existing = store.attemptSnapshot(attemptKey)
    const target = this.targetOf(agent)
    if ((existing?.status === 'pending' || existing?.status === 'staged') && existing.renderedText !== null) {
      const lastSegment = segments.at(-1)
      const lastEntry = lastSegment?.entries.at(-1)
      if (lastEntry === undefined) throw new Error('architect compaction: pending snapshot has no last source event')
      return {
        snapshot: existing,
        text: existing.renderedText,
        tokenCount: existing.tokenCount ?? 0,
        factCount: existing.factCount ?? 0,
        lastEntry,
        provider: target.provider,
        model: target.model,
        rawOutput: '',
      }
    }
    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    const contextWindow = info.context?.contextWindow
    if (contextWindow === undefined) {
      throw new Error(
        `architect compaction: model ${target.provider}/${target.model} has no contextWindow`,
      )
    }

    for (const segment of segments) {
      const mergeState = store.segmentState(attemptKey, segment.index, 'merge')
      if (mergeState?.applied === 1) continue

      let summaryState = store.segmentState(attemptKey, segment.index, 'summary')
      let facts: RecordedFact[]
      let windowIndex = summaryState?.windowIndex ?? null
      if (summaryState?.applied === 1) {
        facts = store.summaryEventsForRun(summaryState.runId)
        windowIndex ??= store.windowIndexForRun(summaryState.runId)
      } else {
        const runId = store.beginRun({ attemptKey, segment, stage: 'summary' })
        windowIndex = store.windowIndexForRun(runId)
        let reply: LlmReply & { provider: string; model: string } | undefined
        try {
          reply = await this.llm(agent, summaryPrompt(segment), signal)
          const parsed = parseSummaryFacts(reply.rawOutput)
          validateSummarySources(parsed, segment)
          if (parsed.length === 0
            && segment.entries.some(entry => entry.role === 'user' && entry.sourceKind === 'user')) {
            throw new Error(`architect compaction segment ${segment.index} produced no memory from user input`)
          }
          facts = store.recordSummaryEvents(snapshot, runId, parsed, sourceMap(segment))
          store.completeRun(runId, reply)
          provider = reply.provider
          model = reply.model
          usage = usageSum(usage, reply.usage)
          rawOutputs.push(reply.rawOutput)
        } catch (error) {
          store.failRun(runId, error, reply)
          throw error
        }
      }

      if (windowIndex === null) throw new Error(`architect compaction segment ${segment.index} has no window index`)
      const history = store.snapshotHistoryWindow(
        snapshot.snapshotId,
        windowIndex,
        this.dedupWindow,
      )
      const mergeRunId = store.beginRun({ attemptKey, segment, stage: 'merge' })
      let reply: LlmReply & { provider: string; model: string } | undefined
      try {
        reply = await this.llm(agent, mergePrompt(history, withFactsRefs(facts)), signal)
        const results = parseMergeResults(reply.rawOutput)
        validateMergeCoverage(results, facts, history)
        store.applyMergeResults(snapshot, mergeRunId, results, facts, history)
        store.completeRun(mergeRunId, reply)
        provider = reply.provider
        model = reply.model
        usage = usageSum(usage, reply.usage)
        rawOutputs.push(reply.rawOutput)
      } catch (error) {
        store.failRun(mergeRunId, error, reply)
        throw error
      }
    }

    const rendered = store.renderSnapshot(snapshot.snapshotId, contextWindow)
    if (rendered.text.trim() === '') {
      throw new Error(`Session ${agent.session.id}: architect compaction produced an empty memory snapshot`)
    }
    const updated = store.attemptSnapshot(attemptKey)
    if (updated === null) throw new Error(`Session ${agent.session.id}: missing prepared snapshot ${snapshot.snapshotId}`)
    return {
      snapshot: updated,
      text: rendered.text,
      tokenCount: rendered.tokenCount,
      factCount: rendered.factCount,
      lastEntry: segments.at(-1)!.entries.at(-1)!,
      provider: provider || target.provider,
      model: model || target.model,
      ...usage === undefined ? {} : { usage },
      rawOutput: rawOutputs.join('\n'),
    }
  }

  private async runCompaction(
    agent: Agent,
    requestedStart: SessionSeq,
    requestedEnd: SessionSeq,
    signal: AbortSignal | undefined,
    owner: number | null | 'current-turn',
    sourceCommandId?: Parameters<BasicCompactionEngine['compactNow']>[2],
    flush?: () => Promise<void>,
  ): Promise<CompactionResult | null> {
    signal?.throwIfAborted()
    const session = agent.session
    validateSelection(session, requestedStart, requestedEnd)
    assertPrefixStart(session, requestedStart)
    const entry = inspectEntryState(session)
    assertCompactionInactive(entry)
    const ownerTurn = owner === 'current-turn'
      ? (() => {
        if (entry.openTurn === null) throw new Error('architect compaction: automatic compaction requires an open turn')
        return entry.openTurn
      })()
      : owner
    if (ownerTurn === null && entry.openTurn !== null) {
      throw new ManualCompactionError('busy', 'architect manual compaction requires a closed turn')
    }

    const store = this.store(session.id)
    const planned = this.planCompaction(session, store, requestedStart, requestedEnd)
    if (planned === null) return null
    const { sourceEntries, included, actualSelection } = planned
    const sourceThrough = included.lastEntry.seq
    const attemptKey = stableAttemptKey({
      sourceStartSeq: included.segments[0]!.startSeq,
      surfaceStartSeq: actualSelection.start,
    })
    const snapshot = store.openAttempt({
      attemptKey,
      sourceStartSeq: included.segments[0]!.startSeq,
      sourceThroughSeq: sourceThrough,
      surfaceStartSeq: actualSelection.start,
      surfaceEndSeq: actualSelection.end,
    })
    if (snapshot.sourceThroughSeq > sourceThrough) {
      throw new Error(
        `architect compaction cannot shrink staged source coverage `
        + `(${snapshot.sourceThroughSeq} > ${sourceThrough})`,
      )
    }
    const stagedEnd = session.surface.nodes.indexOf(SessionSeq(snapshot.surfaceEndSeq))
    if (stagedEnd < 0 || stagedEnd > actualSelection.endIdx) {
      throw new Error(
        `architect compaction staged surface end ${snapshot.surfaceEndSeq} is outside the new replacement range`,
      )
    }

    const compactionId = CompactionId(randomUUID())
    const lifecycle = {
      compactionId,
      ...sourceCommandId === undefined ? {} : { sourceCommandId },
      turn: ownerTurn,
    }
    const startEvent = session.append('compaction/start', lifecycle)
    let closed = false
    try {
      const prepared = await this.prepareMemory(
        agent,
        store,
        snapshot,
        attemptKey,
        included.segments,
        signal ?? AbortSignal.timeout(30 * 60 * 1000),
      )
      signal?.throwIfAborted()
      selectionStillStable(session, actualSelection)
      const replacement = checkpointMessage(compactionId, prepared.text, sourceCommandId)
      const measurement = this.ctx.tokenMeter.measure(session)
      const counts = selectionTokenCounts(session, measurement, sourceEntries, actualSelection)
      const replacementTokens = this.ctx.tokenMeter.estimateMessage(replacement)
      if (replacementTokens >= counts.shadowedOutboundTokenCount) {
        throw new Error(
          `architect compaction memory is not smaller than the shadowed context `
          + `(${replacementTokens} >= ${counts.shadowedOutboundTokenCount})`,
        )
      }

      store.markPending(snapshot.snapshotId, compactionId)
      const summaryEvent = session.append('compaction/summary', {
        compactionId,
        ...sourceCommandId === undefined ? {} : { sourceCommandId },
        summary: [{ type: 'text', text: prepared.text }],
        ...prepared.rawOutput === '' ? {} : { rawOutput: [{ type: 'text', text: prepared.rawOutput }] },
        shadowedRange: { start: actualSelection.start, end: actualSelection.end },
        shadowedSeqs: [...actualSelection.shadowedSeqs],
        shadowedTokenCount: counts.shadowedTokenCount,
        provider: prepared.provider,
        model: prepared.model,
        maxTokens: this.config.maxTokens,
        ...prepared.usage === undefined ? {} : { usage: prepared.usage },
      })
      const replacementEvent = session.append('user/message', replacement, {
        surfaceOp: {
          op: 'replace',
          startSeq: actualSelection.start,
          endSeq: actualSelection.end,
        },
        sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...actualSelection.shadowedSeqs],
      })
      const endEvent = session.append('compaction/end', lifecycle)
      closed = true
      if (flush !== undefined) {
        try {
          await flush()
        } catch (error) {
          throw new ManualCompactionError(
            'persistence',
            'architect manual compaction durability checkpoint failed',
            { cause: error },
          )
        }
      }
      try {
        store.activate({
          snapshotId: snapshot.snapshotId,
          compactionId,
          checkpointSeq: replacementEvent.seq,
          sourceThroughSeq: sourceThrough,
          sourceThroughTurn: prepared.lastEntry.turn,
          sourceThroughStep: prepared.lastEntry.step,
        })
      } catch (error) {
        throw new ManualCompactionError(
          'persistence',
          'architect compaction checkpoint committed but its memory snapshot could not be activated',
          { cause: error },
        )
      }
      return {
        compactionId,
        ...sourceCommandId === undefined ? {} : { sourceCommandId },
        startSeq: startEvent.seq,
        summarySeq: summaryEvent.seq,
        endSeq: endEvent.seq,
        summary: [{ type: 'text', text: prepared.text }],
        shadowedRange: { start: actualSelection.start, end: actualSelection.end },
        shadowedSeqs: [...actualSelection.shadowedSeqs],
        shadowedTokenCount: counts.shadowedTokenCount,
      }
    } catch (error) {
      if (!closed) {
        try {
          session.append('compaction/end', {
            ...lifecycle,
            error: error instanceof Error ? error.message : String(error),
          })
        } catch (closeError) {
          throw new AggregateError([error, closeError], 'architect compaction failed and its close marker could not be written')
        }
      }
      if (ownerTurn === null) {
        if (error instanceof ManualCompactionError) throw error
        throw new ManualCompactionError(
          'summary',
          'architect manual compaction could not produce a usable memory snapshot',
          { cause: error },
        )
      }
      throw error
    }
  }
}

export default ArchitectCompactionEngine
