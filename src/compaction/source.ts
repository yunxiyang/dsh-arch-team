import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import {
  SessionSeq,
  isAppendSurfaceEvent,
  type SessionEvent,
} from '@deepseek-ai/dsh-session'

export const MIN_SEGMENT_TOKENS = 48 * 1024
export const MAX_SEGMENT_TOKENS = 80 * 1024
export const STEP_CUT_TOKENS = 64 * 1024

const replayStateCharacterCache = new WeakMap<object, number>()

function replayStateCharacters(message: Message): number {
  if (message.role !== 'assistant' || message.source.kind !== 'model') return 0
  const replayState = message.source.replayState
  if (replayState === undefined) return 0
  if (typeof replayState === 'object' && replayState !== null) {
    const cached = replayStateCharacterCache.get(replayState)
    if (cached !== undefined) return cached
  }
  const serialized = JSON.stringify(replayState)
  if (serialized === undefined) {
    throw new Error(`assistant message ${message.id}: replay state is not JSON-serializable`)
  }
  if (typeof replayState === 'object' && replayState !== null) {
    replayStateCharacterCache.set(replayState, serialized.length)
  }
  return serialized.length
}

export function estimateReplayStateTokens(message: Message): number {
  const characters = replayStateCharacters(message)
  return characters === 0 ? 0 : Math.ceil(characters / 2) + 8
}

export function estimateCompactionTokens(message: Message): number {
  let characters = replayStateCharacters(message)
  for (const block of message.content) {
    switch (block.type) {
      case 'text':
      case 'reasoning':
        characters += block.text.length
        break
      case 'tool-call':
        characters += block.name.length + block.arguments.length
        break
      default:
        characters += JSON.stringify(block).length
        break
    }
  }
  return Math.ceil(characters / 2) + 8
}

export interface SourceEntry {
  readonly seq: SessionSeq
  readonly time: number
  readonly turn: number
  readonly step: number
  readonly role: Message['role']
  readonly sourceKind: string
  readonly text: string
  readonly tokens: number
}

export interface SourceSegment {
  readonly index: number
  readonly entries: readonly SourceEntry[]
  readonly startSeq: SessionSeq
  readonly endSeq: SessionSeq
  readonly startTurn: number
  readonly endTurn: number
  readonly startStep: number
  readonly endStep: number
  readonly tokens: number
}

interface SourceSession {
  readonly id: string
  readonly seq: number
  eventAt(seq: SessionSeq): SessionEvent | undefined
  deriveEventMessage(event: SessionEvent): Message | null
}

interface TurnPart {
  readonly turn: number
  readonly entries: SourceEntry[]
  tokens: number
}

interface StepPart {
  readonly step: number
  readonly entries: SourceEntry[]
  tokens: number
}

function contentText(block: ContentBlock): string {
  switch (block.type) {
    case 'text':
    case 'reasoning':
      return block.text.trim()
    case 'tool-call':
      return `[调用工具 ${block.name}]\n${block.arguments}`
    case 'image':
      return `[图片附件] ${JSON.stringify(block.attachment)}`
    case 'file':
      return `[文件附件] ${JSON.stringify(block.attachment)}`
    case 'tool-addition':
      return `[增加工具 ${block.toolName}]`
    case 'tool-removal':
      return `[移除工具 ${block.toolName}]`
    default:
      return ''
  }
}

function messageText(message: Message): string {
  return message.content
    .map(contentText)
    .filter(text => text !== '')
    .join('\n')
}

function trackedCoordinates(event: SessionEvent, current: { turn: number; step: number }): { turn: number; step: number } {
  switch (event.type) {
    case 'turn/start':
    case 'turn/end':
      return { turn: event.data.turn, step: 0 }
    case 'step/start':
    case 'step/end':
      return { turn: event.data.turn, step: event.data.step }
    case 'system/message':
    case 'developer/message':
    case 'assistant/message':
    case 'tool/result':
      return {
        turn: event.data.turn ?? current.turn,
        step: event.data.step ?? current.step,
      }
    default:
      return current
  }
}

function isSourceEvent(event: SessionEvent): event is SessionEvent<'user/message' | 'developer/message' | 'assistant/message' | 'tool/result'> {
  return isAppendSurfaceEvent(event)
    && (event.type === 'user/message'
      || event.type === 'developer/message'
      || event.type === 'assistant/message'
      || event.type === 'tool/result')
}

function isPriorCheckpoint(event: SessionEvent): boolean {
  return event.type === 'user/message' && isCompactCheckpointSource(event.data.source)
}

export function extractArchitectSource(
  session: SourceSession,
  estimateMessage: (message: Message) => number,
  options: { afterSeq?: number; throughSeq: number },
): SourceEntry[] {
  const entries: SourceEntry[] = []
  let coordinates = { turn: 0, step: 0 }
  const throughSeq = Math.min(options.throughSeq, Number(session.seq) - 1)

  for (let rawSeq = 0; rawSeq <= throughSeq; rawSeq += 1) {
    const seq = SessionSeq(rawSeq)
    // Existing Session history read; migration is outside this plugin.
    // oxlint-disable-next-line typescript/no-deprecated
    const event = session.eventAt(seq)
    if (event === undefined) throw new Error(`Session ${session.id}: missing event at seq ${rawSeq}`)
    coordinates = trackedCoordinates(event, coordinates)
    if (!isSourceEvent(event) || isPriorCheckpoint(event)) continue
    if (options.afterSeq !== undefined && rawSeq <= options.afterSeq) continue

    const message = session.deriveEventMessage(event)
    if (message === null) continue
    const text = messageText(message)
    const tokens = estimateMessage(message)
    if (text === '' && tokens <= 8) continue
    if (!Number.isFinite(tokens) || tokens <= 0) {
      throw new Error(`Session ${session.id}: event ${rawSeq} has invalid token price ${tokens}`)
    }
    entries.push({
      seq,
      time: event.time,
      turn: coordinates.turn,
      step: coordinates.step,
      role: message.role,
      sourceKind: message.source.kind,
      text,
      tokens,
    })
  }
  return entries
}

function contiguousTurns(entries: readonly SourceEntry[]): TurnPart[] {
  const turns: TurnPart[] = []
  for (const entry of entries) {
    const tail = turns.at(-1)
    if (tail?.turn === entry.turn) {
      tail.entries.push(entry)
      continue
    }
    turns.push({ turn: entry.turn, entries: [entry], tokens: 0 })
  }
  for (const turn of turns) {
    turn.tokens = turn.entries.reduce((total, entry) => total + entry.tokens, 0)
  }
  return turns
}

function contiguousSteps(turn: TurnPart): StepPart[] {
  const steps: StepPart[] = []
  for (const entry of turn.entries) {
    const tail = steps.at(-1)
    if (tail?.step === entry.step) {
      tail.entries.push(entry)
      continue
    }
    steps.push({ step: entry.step, entries: [entry], tokens: 0 })
  }
  for (const step of steps) {
    step.tokens = step.entries.reduce((total, entry) => total + entry.tokens, 0)
  }
  return steps
}

function oversizedTurnParts(turn: TurnPart): TurnPart[] {
  const parts: TurnPart[] = []
  let pending: StepPart[] = []
  let pendingTokens = 0
  for (const step of contiguousSteps(turn)) {
    pending.push(step)
    pendingTokens += step.tokens
    if (pendingTokens > STEP_CUT_TOKENS) {
      parts.push({
        turn: turn.turn,
        entries: pending.flatMap(part => part.entries),
        tokens: pendingTokens,
      })
      pending = []
      pendingTokens = 0
    }
  }
  if (pending.length > 0) {
    parts.push({
      turn: turn.turn,
      entries: pending.flatMap(part => part.entries),
      tokens: pendingTokens,
    })
  }
  return parts
}

export function segmentSource(entries: readonly SourceEntry[]): { segments: SourceSegment[]; tail: SourceEntry[] } {
  const segments: SourceSegment[] = []
  let pending: SourceEntry[] = []
  let pendingTokens = 0

  const flush = (): void => {
    if (pending.length === 0) return
    const first = pending[0]!
    const last = pending.at(-1)!
    segments.push({
      index: segments.length,
      entries: pending,
      startSeq: first.seq,
      endSeq: last.seq,
      startTurn: first.turn,
      endTurn: last.turn,
      startStep: first.step,
      endStep: last.step,
      tokens: pendingTokens,
    })
    pending = []
    pendingTokens = 0
  }

  for (const turn of contiguousTurns(entries)) {
    if (pendingTokens > 0 && pendingTokens + turn.tokens > MAX_SEGMENT_TOKENS) flush()
    if (turn.tokens > MAX_SEGMENT_TOKENS) {
      flush()
      for (const part of oversizedTurnParts(turn)) {
        if (pendingTokens > 0 && pendingTokens + part.tokens > MAX_SEGMENT_TOKENS) flush()
        pending.push(...part.entries)
        pendingTokens += part.tokens
        if (pendingTokens >= MIN_SEGMENT_TOKENS) flush()
      }
      continue
    }
    pending.push(...turn.entries)
    pendingTokens += turn.tokens
    if (pendingTokens >= MIN_SEGMENT_TOKENS) flush()
  }

  const tail = pendingTokens >= MIN_SEGMENT_TOKENS ? [] : pending
  if (pendingTokens >= MIN_SEGMENT_TOKENS) flush()
  return { segments, tail }
}

export function selectAutomaticCompactionEnd(segments: readonly SourceSegment[]): SessionSeq | null {
  if (segments.length < 6) return null
  return segments[segments.length - 3]!.endSeq
}

export function renderSourceSegment(segment: SourceSegment): string {
  return segment.entries.map((entry, index) => {
    const ref = `E${String(index + 1).padStart(4, '0')}`
    return [
      `[${ref}] time=${new Date(entry.time).toISOString()} turn=${entry.turn} step=${entry.step} role=${entry.role} source=${entry.sourceKind} seq=${entry.seq}`,
      entry.text,
    ].join('\n')
  }).join('\n\n')
}

export function sourceMap(segment: SourceSegment): Map<string, SourceEntry> {
  return new Map(segment.entries.map((entry, index) => [
    `E${String(index + 1).padStart(4, '0')}`,
    entry,
  ]))
}
