import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xFD2FB528
const MIN_SEGMENT_TOKENS = 48 * 1024
const MAX_SEGMENT_TOKENS = 80 * 1024
const STEP_CUT_TOKENS = 64 * 1024

function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) throw new Error(`torn zstd frame at byte ${offset}`)
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`invalid zstd frame magic at byte ${offset}`)
    }
    offset += 4
    if (offset === buffer.length) throw new Error(`torn zstd frame at byte ${start}`)
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) throw new Error(`reserved zstd header bit at byte ${offset - 1}`)
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : 1 << contentSizeFlag
    offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (offset > buffer.length) throw new Error(`torn zstd header at byte ${start}`)

    for (;;) {
      if (buffer.length - offset < 3) throw new Error(`torn zstd block at byte ${offset}`)
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) throw new Error(`reserved zstd block type at byte ${offset - 3}`)
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) throw new Error(`torn zstd payload at byte ${offset}`)
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) throw new Error(`torn zstd checksum at byte ${offset}`)
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return frames
}

function decodeLog(path) {
  const bytes = readFileSync(path)
  const frames = scanZstdFrames(bytes)
  return frames.map(frame => zstdDecompressSync(bytes.subarray(frame.start, frame.end)).toString('utf8')).join('')
}

function textOfBlocks(blocks, { includeReasoning = false } = {}) {
  const parts = []
  for (const block of blocks ?? []) {
    if (block.type === 'text') {
      if (block.text.trim() !== '') parts.push(block.text.trim())
      continue
    }
    if (block.type === 'reasoning' && includeReasoning) {
      if (block.text.trim() !== '') parts.push(`[推理]\n${block.text.trim()}`)
      continue
    }
    if (block.type === 'tool-call') {
      parts.push(`[调用工具 ${block.name}]\n${block.arguments}`)
      continue
    }
    if (block.type === 'image') {
      parts.push('[图片附件]')
    }
  }
  return parts.join('\n')
}

export function estimateTextTokens(text) {
  return Math.ceil(text.length / 2) + 8
}

export function loadSession(path) {
  const raw = decodeLog(path)
  const rows = raw.split('\n').filter(Boolean).map(line => JSON.parse(line))
  const header = rows.find(row => row.type === 'session')
  if (!header) throw new Error(`${path}: missing session header`)
  const events = rows.filter(row => row.type !== 'session')
  const lastHeader = events.findLast(row => row.type === 'request/header')?.data?.header
  return {
    header: {
      ...header,
      requestConfig: lastHeader?.config,
      request: lastHeader,
    },
    events,
  }
}

export function extractUnits(events) {
  const entries = []
  let currentTurn = 0
  let currentStep = 0
  for (const event of events) {
    const data = event.data ?? {}
    if (event.type === 'turn/start') {
      currentTurn = data.turn
      currentStep = 0
      continue
    }
    if (event.type === 'turn/end') {
      currentTurn = data.turn
      currentStep = 0
      continue
    }
    if (event.type === 'step/start' || event.type === 'step/end') {
      currentTurn = data.turn
      currentStep = data.step
      continue
    }

    let role
    let sourceKind
    let text
    if (event.type === 'user/message') {
      if (data.source?.kind === 'compact-checkpoint') continue
      role = 'user'
      sourceKind = data.source?.kind
      text = textOfBlocks(data.content)
    } else if (event.type === 'assistant/message') {
      role = 'assistant'
      sourceKind = data.message?.source?.kind
      text = textOfBlocks(data.message?.content)
      currentTurn = data.turn ?? currentTurn
      currentStep = data.step ?? currentStep
    } else if (event.type === 'tool/result') {
      role = 'tool'
      sourceKind = data.message?.source?.kind
      text = `[工具结果 ${data.message?.toolCallId ?? ''}]\n${textOfBlocks(data.message?.content)}`
      currentTurn = data.turn ?? currentTurn
      currentStep = data.step ?? currentStep
    } else {
      continue
    }
    if (!text || text.trim() === '') continue
    entries.push({
      seq: event.seq,
      time: event.time,
      turn: currentTurn,
      step: currentStep,
      role,
      sourceKind: sourceKind ?? 'unknown',
      text,
      tokens: estimateTextTokens(text),
    })
  }

  const turns = new Map()
  for (const entry of entries) {
    let turn = turns.get(entry.turn)
    if (!turn) {
      turn = { turn: entry.turn, entries: [], steps: new Map(), tokens: 0 }
      turns.set(entry.turn, turn)
    }
    turn.entries.push(entry)
    turn.tokens += entry.tokens
    let step = turn.steps.get(entry.step)
    if (!step) {
      step = { step: entry.step, entries: [], tokens: 0 }
      turn.steps.set(entry.step, step)
    }
    step.entries.push(entry)
    step.tokens += entry.tokens
  }
  return [...turns.values()].sort((a, b) => a.turn - b.turn).map(turn => ({
    ...turn,
    steps: [...turn.steps.values()].sort((a, b) => a.step - b.step),
  }))
}

function segmentOfTurns(index, turns) {
  const entries = turns.flatMap(turn => turn.entries)
  return {
    index,
    turns: turns.map(turn => turn.turn),
    entries,
    tokens: entries.reduce((sum, entry) => sum + entry.tokens, 0),
    startSeq: entries[0]?.seq,
    endSeq: entries.at(-1)?.seq,
    startTime: entries[0]?.time,
    endTime: entries.at(-1)?.time,
  }
}

function splitOversizedTurn(turn) {
  const chunks = []
  let pending = []
  let pendingTokens = 0
  for (const step of turn.steps) {
    pending.push(step)
    pendingTokens += step.tokens
    if (pendingTokens > STEP_CUT_TOKENS) {
      chunks.push(pending)
      pending = []
      pendingTokens = 0
    }
  }
  if (pending.length > 0) chunks.push(pending)
  return chunks.map(steps => ({
    turn: turn.turn,
    entries: steps.flatMap(step => step.entries),
    steps,
    tokens: steps.reduce((sum, step) => sum + step.tokens, 0),
  }))
}

export function segmentTurns(turns) {
  const segments = []
  const tail = []
  let pending = []
  let pendingTokens = 0
  const flush = () => {
    if (pending.length === 0) return
    segments.push(segmentOfTurns(segments.length, pending))
    pending = []
    pendingTokens = 0
  }

  for (const turn of turns) {
    if (pendingTokens > 0 && pendingTokens + turn.tokens > MAX_SEGMENT_TOKENS) flush()
    if (turn.tokens > MAX_SEGMENT_TOKENS) {
      flush()
      for (const part of splitOversizedTurn(turn)) {
        if (pendingTokens > 0 && pendingTokens + part.tokens > MAX_SEGMENT_TOKENS) flush()
        pending.push(part)
        pendingTokens += part.tokens
        if (pendingTokens >= MIN_SEGMENT_TOKENS) flush()
      }
      continue
    }
    pending.push(turn)
    pendingTokens += turn.tokens
    if (pendingTokens >= MIN_SEGMENT_TOKENS) flush()
  }

  if (pendingTokens > 0) {
    if (pendingTokens >= MIN_SEGMENT_TOKENS) flush()
    else tail.push(...pending)
  }
  return { segments, tail }
}

export function renderTranscript(segment) {
  return segment.entries.map((entry, index) => {
    const ref = `E${String(index + 1).padStart(4, '0')}`
    return [
      `[${ref}] time=${new Date(entry.time).toISOString()} turn=${entry.turn} step=${entry.step} role=${entry.role} source=${entry.sourceKind} seq=${entry.seq}`,
      entry.text,
    ].join('\n')
  }).join('\n\n')
}

export function sourceMap(segment) {
  return new Map(segment.entries.map((entry, index) => [
    `E${String(index + 1).padStart(4, '0')}`,
    entry,
  ]))
}

export const segmentationConfig = {
  minTokens: MIN_SEGMENT_TOKENS,
  maxTokens: MAX_SEGMENT_TOKENS,
  stepCutTokens: STEP_CUT_TOKENS,
}
