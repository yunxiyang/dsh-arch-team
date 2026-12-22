import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { CompactionId, compactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import {
  createAssistantMessage,
  createUserMessage,
  type Message,
} from '@deepseek-ai/dsh-llm'
import {
  SessionSeq,
  deriveEventMessage,
  type SessionEvent,
} from '@deepseek-ai/dsh-session'
import {
  estimateCompactionTokens,
  extractArchitectSource,
  segmentSource,
  selectAutomaticCompactionEnd,
  type SourceEntry,
} from '../src/compaction/source.ts'
import { ArchitectCompactionEngine } from '../src/compaction/engine.ts'
import { summaryPrompt } from '../src/compaction/prompts.ts'
import { ArchitectMemoryStore, type SnapshotRow } from '../src/compaction/store.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function event<T extends SessionEvent['type']>(
  seq: number,
  type: T,
  data: Extract<SessionEvent, { type: T }>['data'],
  extra: Partial<SessionEvent> = {},
): SessionEvent {
  return {
    seq: SessionSeq(seq),
    time: seq + 1,
    type,
    data,
    ...extra,
  } as SessionEvent
}

function estimate(message: Message): number {
  const text = message.content
    .map(block => block.type === 'text' ? block.text : JSON.stringify(block))
    .join('\n')
  return Math.ceil(text.length / 2) + 8
}

function memoryLineTokens(statement: string): number {
  return Math.ceil((statement.length + 11) / 2) + 8
}

function addMemoryFact(
  store: ArchitectMemoryStore,
  snapshot: SnapshotRow,
  attemptKey: string,
  index: number,
  statement: string,
): void {
  const segment = {
    index,
    entries: [],
    startSeq: SessionSeq(index + 1),
    endSeq: SessionSeq(index + 1),
    startTurn: index + 1,
    endTurn: index + 1,
    startStep: 1,
    endStep: 1,
    tokens: 10,
  }
  const summaryRun = store.beginRun({ attemptKey, segment, stage: 'summary' })
  const facts = store.recordSummaryEvents(snapshot, summaryRun, [{
    statement,
    sources: ['E0001'],
  }], new Map([['E0001', {
    seq: SessionSeq(index + 1),
    time: index + 1,
    turn: index + 1,
    step: 1,
    role: 'user',
    sourceKind: 'user',
    text: `source ${index}`,
    tokens: 10,
  }]]))
  store.completeRun(summaryRun, { rawOutput: '{"facts":[]}' })
  const mergeRun = store.beginRun({ attemptKey, segment, stage: 'merge' })
  store.applyMergeResults(snapshot, mergeRun, [{
    newRef: 'N0001',
    action: 'add',
    history: [],
    text: statement,
  }], facts.map(fact => ({ ...fact, ref: 'N0001' })), [])
  store.completeRun(mergeRun, { rawOutput: '{"results":[]}' })
}

describe('architect source extraction', () => {
  it('prices assistant replay state into architect outbound history', () => {
    const visible = createAssistantMessage({
      content: [{ type: 'text', text: 'visible' }],
      source: { provider: 'mock', model: 'mock' },
    })
    const replayState = {
      response: { id: 'response-1' },
      blocks: [{ type: 'reasoning', thinkingSignature: 'x'.repeat(100_000) }],
    }
    const replayed = createAssistantMessage({
      content: [{ type: 'text', text: 'visible' }],
      source: { provider: 'mock', model: 'mock', replayState },
    })

    expect(estimateCompactionTokens(replayed))
      .toBe(Math.ceil(('visible'.length + JSON.stringify(replayState).length) / 2) + 8)
  })

  it('keeps reasoning-only replay metadata as a compactable source entry', () => {
    const replayState = {
      response: { id: 'response-1' },
      blocks: [{ type: 'reasoning', thinkingSignature: 'x'.repeat(10_000) }],
    }
    const assistant = createAssistantMessage({
      content: [{ type: 'reasoning', text: '' }],
      source: { provider: 'mock', model: 'mock', replayState },
    })
    const events = [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'step/start', { turn: 1, step: 1 }),
      event(2, 'assistant/message', {
        turn: 1,
        step: 1,
        message: assistant,
        stream: [],
      }, { surfaceOp: 'append' }),
      event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]
    const session = {
      id: 'reasoning-only-test',
      seq: events.length,
      eventAt: (seq: SessionSeq) => events[Number(seq)],
      deriveEventMessage: (candidate: SessionEvent) => deriveEventMessage(candidate),
    }

    const entries = extractArchitectSource(session, estimateCompactionTokens, { throughSeq: 3 })
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ seq: SessionSeq(2), role: 'assistant', text: '' })
    expect(entries[0]!.tokens).toBeGreaterThan(0)
  })

  it('reads append-origin log messages and skips checkpoint replacements', () => {
    const user = createUserMessage({
      content: [{ type: 'text', text: '实现架构师压缩' }],
      source: { kind: 'user' },
    })
    const assistant = createAssistantMessage({
      content: [{ type: 'text', text: '开始实现' }],
      source: { provider: 'mock', model: 'mock' },
    })
    const checkpoint = createUserMessage({
      content: [{ type: 'text', text: '旧 checkpoint 正文不应进入源历史' }],
      source: compactCheckpointSource(CompactionId('checkpoint-1')),
    })
    const events = [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', user, { surfaceOp: 'append' }),
      event(2, 'step/start', { turn: 1, step: 1 }),
      event(3, 'assistant/message', {
        turn: 1,
        step: 1,
        message: assistant,
        stream: [],
      }, { surfaceOp: 'append' }),
      event(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
      event(5, 'user/message', checkpoint, {
        surfaceOp: { op: 'replace', startSeq: SessionSeq(1), endSeq: SessionSeq(3) },
        sourceEventSeqs: [SessionSeq(1), SessionSeq(3)],
      }),
    ]
    const session = {
      id: 'source-test',
      seq: events.length,
      eventAt: (seq: SessionSeq) => events[Number(seq)],
      deriveEventMessage: (candidate: SessionEvent) => deriveEventMessage(candidate),
    }

    const entries = extractArchitectSource(session, estimate, { throughSeq: 5 })

    expect(entries.map(entry => [entry.seq, entry.role, entry.text])).toEqual([
      [1, 'user', '实现架构师压缩'],
      [3, 'assistant', '开始实现'],
    ])
    expect(entries.every((entry, index) => index === 0 || entry.seq > entries[index - 1]!.seq)).toBe(true)
  })

  it('continues from the recorded source boundary without repeating covered content', () => {
    const events: SessionEvent[] = Array.from({ length: 30 }, (_, seq) =>
      event(seq, 'session/end-seed', {}))
    events[0] = event(0, 'turn/start', { turn: 1 })
    events[1] = event(1, 'user/message', createUserMessage({
      content: [{ type: 'text', text: 'covered' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    events[11] = event(11, 'turn/start', { turn: 2 })
    events[12] = event(12, 'user/message', createUserMessage({
      content: [{ type: 'text', text: 'new' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const session = {
      id: 'boundary-test',
      seq: 30,
      eventAt: (seq: SessionSeq) => events[Number(seq)],
      deriveEventMessage: (candidate: SessionEvent) => deriveEventMessage(candidate),
    }
    const entries = extractArchitectSource(session, estimate, {
      afterSeq: 10,
      throughSeq: 29,
    })
    expect(entries.map(entry => entry.text)).toEqual(['new'])
  })
})

describe('architect source segmentation', () => {
  function source(turn: number, seq: number, tokens: number): SourceEntry {
    return {
      seq: SessionSeq(seq),
      time: seq,
      turn,
      step: 1,
      role: 'user',
      sourceKind: 'user',
      text: `turn ${turn}`,
      tokens,
    }
  }

  it('flushes complete segments and keeps a small newest tail', () => {
    const { segments, tail } = segmentSource([
      source(1, 1, 50 * 1024),
      source(2, 2, 20 * 1024),
    ])
    expect(segments).toHaveLength(1)
    expect(segments[0]?.startTurn).toBe(1)
    expect(segments[0]?.endTurn).toBe(1)
    expect(tail.map(entry => entry.turn)).toEqual([2])
  })

  it('triggers automatic compaction from replay-heavy assistant history', () => {
    const replayState = {
      response: { id: 'response-1' },
      blocks: [{ type: 'reasoning', thinkingSignature: 'x'.repeat(100_000) }],
    }
    const events: SessionEvent[] = []
    for (let turn = 1; turn <= 6; turn += 1) {
      events.push(
        event(events.length, 'turn/start', { turn }),
        event(events.length, 'user/message', createUserMessage({
          content: [{ type: 'text', text: `turn ${turn}` }],
          source: { kind: 'user' },
        }), { surfaceOp: 'append' }),
        event(events.length, 'step/start', { turn, step: 1 }),
        event(events.length, 'assistant/message', {
          turn,
          step: 1,
          message: createAssistantMessage({
            content: [{ type: 'reasoning', text: '' }],
            source: { provider: 'mock', model: 'mock', replayState },
          }),
          stream: [],
        }, { surfaceOp: 'append' }),
        event(events.length, 'turn/end', { turn, reason: { kind: 'completed' } }),
      )
    }
    const session = {
      id: 'replay-heavy-test',
      seq: events.length,
      eventAt: (seq: SessionSeq) => events[Number(seq)],
      deriveEventMessage: (candidate: SessionEvent) => deriveEventMessage(candidate),
    }

    const entries = extractArchitectSource(session, estimateCompactionTokens, {
      throughSeq: SessionSeq(events.length - 1),
    })
    const { segments } = segmentSource(entries)
    expect(segments).toHaveLength(6)
    expect(selectAutomaticCompactionEnd(segments)).not.toBeNull()
  })

  it('keeps turns contiguous without regrouping equal turn numbers', () => {
    const { segments, tail } = segmentSource([
      source(1, 1, 50 * 1024),
      source(2, 2, 50 * 1024),
      source(1, 3, 50 * 1024),
    ])
    expect(segments.map(segment => [segment.startTurn, segment.endTurn])).toEqual([
      [1, 1],
      [2, 2],
      [1, 1],
    ])
    expect(tail).toEqual([])
  })

  it('requires six complete segments and compacts through the third-to-last', () => {
    const segmented = Array.from({ length: 7 }, (_, index) => segmentSource(
      Array.from({ length: index + 1 }, (_, segment) => (
        source(segment + 1, segment + 1, 50 * 1024)
      )),
    ))

    for (const result of segmented.slice(0, 5)) {
      expect(selectAutomaticCompactionEnd(result.segments)).toBeNull()
    }
    expect(segmented[5]!.segments).toHaveLength(6)
    expect(selectAutomaticCompactionEnd(segmented[5]!.segments))
      .toBe(segmented[5]!.segments[3]!.endSeq)
    expect(segmented[6]!.segments).toHaveLength(7)
    expect(selectAutomaticCompactionEnd(segmented[6]!.segments))
      .toBe(segmented[6]!.segments[4]!.endSeq)
  })

  it('places the final output contract after the source material', () => {
    const segment = {
      index: 0,
      entries: [{ ...source(1, 1, 10), text: '要我现在派下去盘吗？' }],
      startSeq: SessionSeq(1),
      endSeq: SessionSeq(1),
      startTurn: 1,
      endTurn: 1,
      startStep: 1,
      endStep: 1,
      tokens: 10,
    }

    const prompt = summaryPrompt(segment)

    expect(prompt).toContain('<source_material>')
    expect(prompt).toContain('要我现在派下去盘吗？')
    expect(prompt).toContain('</source_material>\n\n材料结束。')
    expect(prompt.indexOf('现在提炼上面 source_material')).toBeGreaterThan(
      prompt.indexOf('要我现在派下去盘吗？'),
    )
  })
})

describe('architect memory store', () => {
  it('preserves the model reply when a stage fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-architect-memory-failure-'))
    roots.push(root)
    const path = join(root, 'memory.sqlite')
    const store = new ArchitectMemoryStore('session-failure', path)
    const segment = {
      index: 0,
      entries: [],
      startSeq: SessionSeq(1),
      endSeq: SessionSeq(2),
      startTurn: 1,
      endTurn: 1,
      startStep: 1,
      endStep: 1,
      tokens: 10,
    }
    const runId = store.beginRun({ attemptKey: 'attempt-failure', segment, stage: 'summary' })
    store.failRun(runId, new Error('compaction response contains no JSON object'), {
      rawOutput: '模型返回了普通文本',
      usage: { inputTokens: 123, outputTokens: 45 },
    })
    store.close()

    const db = new DatabaseSync(path)
    const row = db.prepare(`
      SELECT status, error, raw_output, input_tokens, output_tokens
      FROM compaction_run
      WHERE run_id = ?
    `).get(runId)
    db.close()

    expect(row).toEqual({
      status: 'failed',
      error: 'compaction response contains no JSON object',
      raw_output: '模型返回了普通文本',
      input_tokens: 123,
      output_tokens: 45,
    })
  })

  it('preserves snapshot membership through merge and activation', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-architect-memory-'))
    roots.push(root)
    const store = new ArchitectMemoryStore('session-test', join(root, 'memory.sqlite'))
    const segment = {
      index: 0,
      entries: [],
      startSeq: SessionSeq(1),
      endSeq: SessionSeq(2),
      startTurn: 1,
      endTurn: 1,
      startStep: 1,
      endStep: 1,
      tokens: 10,
    }
    const attemptKey = 'attempt-1'
    const snapshot = store.openAttempt({
      attemptKey,
      sourceStartSeq: 1,
      sourceThroughSeq: 2,
      surfaceStartSeq: 1,
      surfaceEndSeq: 2,
    })
    const summaryRun = store.beginRun({ attemptKey, segment, stage: 'summary' })
    const facts = store.recordSummaryEvents(snapshot, summaryRun, [{
      statement: '用户要求接入架构师压缩',
      sources: ['E0001'],
    }], new Map([['E0001', {
      seq: SessionSeq(1),
      time: 1,
      turn: 1,
      step: 1,
      role: 'user',
      sourceKind: 'user',
      text: '接入架构师压缩',
      tokens: 10,
    }]]))
    store.completeRun(summaryRun, { rawOutput: '{"facts":[]}' })
    const history = store.snapshotHistory(snapshot.snapshotId)
    const mergeRun = store.beginRun({ attemptKey, segment, stage: 'merge' })
    store.applyMergeResults(snapshot, mergeRun, [{
      newRef: 'N0001',
      action: 'add',
      history: [],
      text: '架构师压缩已经进入接入阶段',
    }], facts.map((fact, index) => ({
      ...fact,
      ref: `N${String(index + 1).padStart(4, '0')}`,
    })), history)
    store.completeRun(mergeRun, { rawOutput: '{"results":[]}' })
    const rendered = store.renderSnapshot(snapshot.snapshotId, 128 * 1024)
    store.markPending(snapshot.snapshotId, 'compaction-1')
    store.activate({
      snapshotId: snapshot.snapshotId,
      compactionId: 'compaction-1',
      checkpointSeq: 9,
      sourceThroughSeq: 2,
      sourceThroughTurn: 1,
      sourceThroughStep: 1,
    })

    expect(rendered).toMatchObject({ factCount: 1, text: '- S1M1 架构师压缩已经进入接入阶段\n' })
    expect(store.sessionState()).toMatchObject({
      sourceThroughSeq: 2,
      checkpointCompactionId: 'compaction-1',
      activeSnapshotId: snapshot.snapshotId,
    })
    expect(store.activeSnapshot()).toMatchObject({
      status: 'active',
      factCount: 1,
    })
    store.close()
  })

  it('renders the complete snapshot below half of the model window', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-architect-memory-full-'))
    roots.push(root)
    const store = new ArchitectMemoryStore('session-full', join(root, 'memory.sqlite'))
    const snapshot = store.openAttempt({
      attemptKey: 'attempt-full',
      sourceStartSeq: 1,
      sourceThroughSeq: 4,
      surfaceStartSeq: 1,
      surfaceEndSeq: 4,
    })
    const statements = Array.from({ length: 4 }, (_, index) => (
      `memory ${index} ${'x'.repeat(1000)}`
    ))
    for (const [index, statement] of statements.entries()) {
      addMemoryFact(store, snapshot, 'attempt-full', index, statement)
    }
    const totalTokens = statements.reduce((total, statement) => (
      total + memoryLineTokens(statement)
    ), 0)

    const rendered = store.renderSnapshot(snapshot.snapshotId, totalTokens * 2 + 2)

    expect(rendered).toMatchObject({
      tokenCount: totalTokens,
      factCount: 4,
      text: statements.map((statement, index) => `- S1M${index + 1} ${statement}\n`).join(''),
    })
    expect(store.snapshotHistory(snapshot.snapshotId)).toHaveLength(4)
    store.close()
  })

  it('trims the rendered checkpoint at half the window without deleting memory', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-architect-memory-trim-'))
    roots.push(root)
    const store = new ArchitectMemoryStore('session-trim', join(root, 'memory.sqlite'))
    const snapshot = store.openAttempt({
      attemptKey: 'attempt-trim',
      sourceStartSeq: 1,
      sourceThroughSeq: 4,
      surfaceStartSeq: 1,
      surfaceEndSeq: 4,
    })
    const statements = Array.from({ length: 4 }, (_, index) => (
      `memory ${index} ${'x'.repeat(1000)}`
    ))
    for (const [index, statement] of statements.entries()) {
      addMemoryFact(store, snapshot, 'attempt-trim', index, statement)
    }
    const totalTokens = statements.reduce((total, statement) => (
      total + memoryLineTokens(statement)
    ), 0)

    const rendered = store.renderSnapshot(snapshot.snapshotId, totalTokens * 2)

    expect(rendered).toMatchObject({
      tokenCount: memoryLineTokens(statements[2]!) + memoryLineTokens(statements[3]!),
      factCount: 2,
      text: statements.slice(2).map((statement, index) => `- S1M${index + 3} ${statement}\n`).join(''),
    })
    expect(store.snapshotHistory(snapshot.snapshotId)).toHaveLength(4)
    const db = new DatabaseSync(store.path)
    const count = db.prepare(`
      SELECT COUNT(*) AS count FROM memory_event WHERE session_id = ?
    `).get('session-trim')
    db.close()
    expect(count).toEqual({ count: 4 })
    store.close()
  })

  it('extends the exact staged lineage without losing completed segments', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-architect-memory-adopt-'))
    roots.push(root)
    const store = new ArchitectMemoryStore('session-adopt', join(root, 'memory.sqlite'))
    const segment = {
      index: 0,
      entries: [],
      startSeq: SessionSeq(12),
      endSeq: SessionSeq(1226),
      startTurn: 1,
      endTurn: 42,
      startStep: 1,
      endStep: 1,
      tokens: 49_000,
    }
    const oldAttempt = 'old-attempt'
    const oldSnapshot = store.openAttempt({
      attemptKey: oldAttempt,
      sourceStartSeq: 12,
      sourceThroughSeq: 13034,
      surfaceStartSeq: 10350,
      surfaceEndSeq: 13034,
    })
    const summaryRun = store.beginRun({ attemptKey: oldAttempt, segment, stage: 'summary' })
    const facts = store.recordSummaryEvents(oldSnapshot, summaryRun, [{
      statement: '已有段结果继续有效',
      sources: ['E0001'],
    }], new Map([['E0001', {
      seq: SessionSeq(12),
      time: 12,
      turn: 1,
      step: 1,
      role: 'user',
      sourceKind: 'user',
      text: '已有段结果',
      tokens: 10,
    }]]))
    store.completeRun(summaryRun, { rawOutput: '{"facts":[]}' })
    const mergeRun = store.beginRun({ attemptKey: oldAttempt, segment, stage: 'merge' })
    store.applyMergeResults(oldSnapshot, mergeRun, [{
      newRef: 'N0001',
      action: 'add',
      history: [],
      text: '已有段结果继续有效',
    }], facts.map((fact, index) => ({
      ...fact,
      ref: `N${String(index + 1).padStart(4, '0')}`,
    })), [])
    store.completeRun(mergeRun, { rawOutput: '{"results":[]}' })

    const adopted = store.openAttempt({
      attemptKey: oldAttempt,
      sourceStartSeq: 12,
      sourceThroughSeq: 14285,
      surfaceStartSeq: 10350,
      surfaceEndSeq: 14285,
    })

    expect(adopted.snapshotId).toBe(oldSnapshot.snapshotId)
    expect(adopted.attemptKey).toBe(oldAttempt)
    expect(adopted.sourceThroughSeq).toBe(14285)
    expect(adopted.surfaceEndSeq).toBe(14285)
    expect(store.segmentState(oldAttempt, 0, 'merge')).toMatchObject({
      status: 'completed',
      applied: 1,
    })
    expect(store.snapshotHistory(adopted.snapshotId).map(row => row.statement))
      .toEqual(['已有段结果继续有效'])
    store.close()
  })

  it('does not adopt staged state from a different attempt lineage', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-architect-memory-lineage-'))
    roots.push(root)
    const store = new ArchitectMemoryStore('session-lineage', join(root, 'memory.sqlite'))
    const oldSnapshot = store.openAttempt({
      attemptKey: 'old-segmentation',
      sourceStartSeq: 12,
      sourceThroughSeq: 14285,
      surfaceStartSeq: 10350,
      surfaceEndSeq: 14285,
    })
    const nextSnapshot = store.openAttempt({
      attemptKey: 'new-segmentation',
      sourceStartSeq: 12,
      sourceThroughSeq: 13711,
      surfaceStartSeq: 10350,
      surfaceEndSeq: 13711,
    })

    expect(nextSnapshot.snapshotId).not.toBe(oldSnapshot.snapshotId)
    expect(nextSnapshot.attemptKey).toBe('new-segmentation')
    expect(nextSnapshot.sourceThroughSeq).toBe(13711)
    store.close()
  })

  it('limits dedup history to the configured number of recent windows', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-architect-memory-window-'))
    roots.push(root)
    const store = new ArchitectMemoryStore('session-window', join(root, 'memory.sqlite'))
    const attemptKey = 'window-attempt'
    const snapshot = store.openAttempt({
      attemptKey,
      sourceStartSeq: 1,
      sourceThroughSeq: 40,
      surfaceStartSeq: 1,
      surfaceEndSeq: 40,
    })
    const source = (seq: number) => ({
      seq: SessionSeq(seq),
      time: seq,
      turn: seq,
      step: 1,
      role: 'user' as const,
      sourceKind: 'user',
      text: `source ${seq}`,
      tokens: 10,
    })
    for (let index = 0; index < 4; index += 1) {
      const segment = {
        index,
        entries: [],
        startSeq: SessionSeq(index * 10 + 1),
        endSeq: SessionSeq(index * 10 + 10),
        startTurn: index + 1,
        endTurn: index + 1,
        startStep: 1,
        endStep: 1,
        tokens: 10,
      }
      const summaryRun = store.beginRun({ attemptKey, segment, stage: 'summary' })
      const facts = store.recordSummaryEvents(snapshot, summaryRun, [{
        statement: `window ${index}`,
        sources: ['E0001'],
      }], new Map([['E0001', source(index * 10 + 1)]]))
      store.completeRun(summaryRun, { rawOutput: '{"facts":[]}' })
      const mergeRun = store.beginRun({ attemptKey, segment, stage: 'merge' })
      store.applyMergeResults(snapshot, mergeRun, [{
        newRef: 'N0001',
        action: 'add',
        history: [],
        text: `window ${index}`,
      }], facts.map(fact => ({ ...fact, ref: 'N0001' })), [])
      store.completeRun(mergeRun, { rawOutput: '{"results":[]}' })
    }

    expect(store.snapshotHistoryWindow(snapshot.snapshotId, 3, 3).map(row => row.statement))
      .toEqual(['window 0', 'window 1', 'window 2'])
    expect(store.snapshotHistoryWindow(snapshot.snapshotId, 4, 3).map(row => row.statement))
      .toEqual(['window 1', 'window 2', 'window 3'])
    store.close()
  })
})

describe('architect compaction preview', () => {
  function previewFixture(textLength: number) {
    const root = mkdtempSync(join(tmpdir(), 'dsh-architect-preview-'))
    roots.push(root)
    const store = new ArchitectMemoryStore('session-preview', join(root, 'memory.sqlite'))
    const user = createUserMessage({
      content: [{ type: 'text', text: 'x'.repeat(textLength) }],
      source: { kind: 'user' },
    })
    const assistant = createAssistantMessage({
      content: [{ type: 'text', text: 'done' }],
      source: { provider: 'mock', model: 'mock' },
    })
    const events = [
      event(0, 'user/message', user, { surfaceOp: 'append' }),
      event(1, 'assistant/message', {
        turn: 1,
        step: 1,
        message: assistant,
        stream: [],
      }, { surfaceOp: 'append' }),
    ]
    const session = {
      id: 'session-preview',
      seq: events.length,
      eventAt: (seq: SessionSeq) => events[Number(seq)],
      deriveEventMessage,
      surface: {
        nodes: [SessionSeq(0), SessionSeq(1)],
        replaceGeneration: 0,
      },
    }
    const measurement = {
      nodes: [
        { seq: SessionSeq(0), tokens: 41_000, heuristicTokens: 42_000 },
        { seq: SessionSeq(1), tokens: 100, heuristicTokens: 100 },
      ],
    }
    const engine = Object.assign(Object.create(ArchitectCompactionEngine.prototype), {
      ctx: { tokenMeter: { measure: () => measurement } },
      store: () => store,
    }) as ArchitectCompactionEngine
    return { engine, session, store }
  }

  it('reports the shadowed outbound size for a complete manual segment', () => {
    const f = previewFixture(100_000)

    expect(f.engine.previewCompactNow({ session: f.session } as never))
      .toEqual({ shadowedTokenCount: Math.ceil(100_000 / 2) + 8 })
    f.store.close()
  })

  it('returns null when the tail has not formed a complete segment', () => {
    const f = previewFixture(10_000)

    expect(f.engine.previewCompactNow({ session: f.session } as never)).toBeNull()
    f.store.close()
  })
})
